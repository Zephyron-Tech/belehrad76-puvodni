import { z } from "zod";
import { prisma } from "../db";
import { audit, type ActionContext } from "../audit";
import { TransitionError, OutOfStockError } from "../errors";
import { DELIVERY_LABEL } from "../labels";
import { releaseStock, reserveStock } from "./stock";
import { orderBalanceCzk } from "./payments";

/** Co se v administraci smí upravit: neodeslaná objednávka, u které ještě nevznikla zásilka. */
const EDITABLE_STATUS = ["PENDING", "PAID"] as const;
const EDITABLE_PACK = ["NEW", "CHECKED"] as const;

export const editOrderSchema = z
  .object({
    customer: z.object({
      firstName: z.string().trim().min(1, "Vyplňte jméno.").max(80),
      lastName: z.string().trim().min(1, "Vyplňte příjmení.").max(80),
      email: z.string().trim().toLowerCase().email("Zadejte platný e-mail.").max(160),
      phone: z.string().trim().regex(/^\+?[0-9 ]{9,20}$/, "Zadejte platné telefonní číslo."),
    }),
    deliveryMethod: z.enum(["SHIPPING", "PACKETA", "PICKUP"]),
    address: z.object({ street: z.string().trim().max(120).optional(), city: z.string().trim().max(80).optional(), zip: z.string().trim().max(10).optional() }).optional(),
    packetaPoint: z
      .object({
        id: z.string().trim().regex(/^\d{1,12}$/, "Neplatné ID výdejního místa."),
        name: z.string().trim().min(1, "Vyplňte název výdejního místa.").max(200),
        address: z.string().trim().max(300).default(""),
      })
      .optional(),
    /** Cena dopravy v Kč (0 = doprava zdarma / zrušená) */
    shippingCzk: z.number().int("Cena dopravy: celé číslo.").min(0, "Cena dopravy nesmí být záporná.").max(20000),
    items: z
      .array(
        z.object({
          /** existující řádek objednávky */
          id: z.number().int().positive().optional(),
          /** nově přidaný produkt */
          productId: z.number().int().positive().optional(),
          quantity: z.number().int().min(0).max(1000),
          unitPriceCzk: z.number().int().min(0).max(1_000_000).optional(),
        }),
      )
      .max(60),
  })
  .superRefine((d, ctx) => {
    if (d.deliveryMethod === "SHIPPING") {
      const a = d.address ?? {};
      if (!a.street) ctx.addIssue({ code: "custom", path: ["address", "street"], message: "Vyplňte ulici a číslo." });
      if (!a.city) ctx.addIssue({ code: "custom", path: ["address", "city"], message: "Vyplňte město." });
      if (!a.zip || !/^\d{3}\s?\d{2}$/.test(a.zip)) ctx.addIssue({ code: "custom", path: ["address", "zip"], message: "Zadejte PSČ ve tvaru 123 45." });
    }
    if (d.deliveryMethod === "PACKETA" && !d.packetaPoint) {
      ctx.addIssue({ code: "custom", path: ["packetaPoint"], message: "Vyplňte výdejní místo Zásilkovny." });
    }
  });

export type EditOrderInput = z.input<typeof editOrderSchema>;

/** Proč objednávku nejde upravit (null = jde). */
export function editBlockedReason(o: {
  status: string;
  packStatus: string;
  anonymizedAt: Date | null;
  packetaPacketIds: string[];
  packetaRequestedAt: Date | null;
}): string | null {
  if (o.anonymizedAt) return "Objednávka je anonymizovaná.";
  if (!(EDITABLE_STATUS as readonly string[]).includes(o.status)) return "Upravit lze jen nezaplacenou nebo zaplacenou (neodeslanou) objednávku.";
  if (!(EDITABLE_PACK as readonly string[]).includes(o.packStatus) || o.packetaPacketIds.length > 0 || o.packetaRequestedAt) {
    return "Zásilka už je založená nebo se zakládá. Objednávku nejde upravit.";
  }
  return null;
}

export type EditResult = { changed: boolean; summary: string[]; balance: number | null };

/**
 * Úprava objednávky v administraci (kontakt, doručení, cena dopravy, položky a množství).
 * Probíhá v jedné transakci pod zámkem řádku. Sklad omezených položek (boxy) se upraví o rozdíl.
 * Změna zboží nebo doručení vrátí balení na „čeká na kontrolu“. Cena se přepočítá; rozdíl proti zaplacené
 * částce vychází jako doplatek / vratka (viz orderBalanceCzk). Audit nikdy neobsahuje osobní údaje.
 */
export async function editOrder(orderId: number, raw: unknown, ctx: ActionContext): Promise<EditResult> {
  const parsed = editOrderSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TransitionError(parsed.error.issues.map((i) => i.message).join(" "));
  }
  const input = parsed.data;

  const result = await (async () => {
    try {
      return await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
        const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
        if (!order) throw new TransitionError("Objednávka neexistuje.");
        const blocked = editBlockedReason(order);
        if (blocked) throw new TransitionError(blocked);

        const summary: string[] = [];

        // ---- položky ----
        const existing = new Map(order.items.map((i) => [i.id, i]));
        const seenExisting = new Set<number>();
        const addedIds = input.items.filter((l) => !l.id && l.productId).map((l) => l.productId as number);
        if (new Set(addedIds).size !== addedIds.length) throw new TransitionError("Stejný produkt je přidán dvakrát.");
        const products = await tx.product.findMany({
          where: { id: { in: [...order.items.map((i) => i.productId), ...addedIds] } },
        });
        const productById = new Map(products.map((p) => [p.id, p]));

        type Final = { id?: number; productId: number; name: string; type: (typeof products)[number]["type"]; unitPriceCzk: number; quantity: number; madeToOrder: boolean };
        const final: Final[] = [];
        for (const line of input.items) {
          if (line.id) {
            const old = existing.get(line.id);
            if (!old) throw new TransitionError("Řádek objednávky neexistuje (obnovte stránku).");
            if (seenExisting.has(line.id)) throw new TransitionError("Řádek je uveden dvakrát.");
            seenExisting.add(line.id);
            const price = line.unitPriceCzk ?? old.unitPriceCzk;
            if (line.quantity !== old.quantity || price !== old.unitPriceCzk) {
              summary.push(
                line.quantity === 0
                  ? `${old.name}: odebráno`
                  : `${old.name}: ${old.quantity}× → ${line.quantity}×${price !== old.unitPriceCzk ? `, cena ${old.unitPriceCzk} → ${price} Kč` : ""}`,
              );
            }
            if (line.quantity > 0) final.push({ id: old.id, productId: old.productId, name: old.name, type: old.type, unitPriceCzk: price, quantity: line.quantity, madeToOrder: old.madeToOrder });
          } else if (line.productId) {
            if (line.quantity === 0) continue;
            if (order.items.some((i) => i.productId === line.productId)) {
              throw new TransitionError("Tento produkt už v objednávce je – změňte množství jeho řádku.");
            }
            const p = productById.get(line.productId);
            if (!p || !p.active) throw new TransitionError("Přidaný produkt neexistuje nebo není v nabídce.");
            const price = line.unitPriceCzk ?? p.priceCzk;
            summary.push(`${p.name}: přidáno ${line.quantity}×`);
            final.push({ productId: p.id, name: p.name, type: p.type, unitPriceCzk: price, quantity: line.quantity, madeToOrder: p.madeToOrder });
          }
        }
        // řádek, který v odeslaném formuláři chybí, se nemaže potichu
        for (const old of order.items) if (!seenExisting.has(old.id)) throw new TransitionError("Formulář neobsahuje všechny položky objednávky (obnovte stránku).");
        if (final.length === 0) throw new TransitionError("Objednávka musí obsahovat aspoň jednu položku. Pro zrušení použijte „Zrušit objednávku“.");

        // ---- sklad (jen omezené položky = boxy) ----
        const oldQty = new Map<number, number>();
        for (const i of order.items) oldQty.set(i.productId, (oldQty.get(i.productId) ?? 0) + i.quantity);
        const newQty = new Map<number, number>();
        for (const f of final) newQty.set(f.productId, f.quantity);
        const deltas: { productId: number; delta: number; name: string }[] = [];
        for (const pid of new Set([...oldQty.keys(), ...newQty.keys()])) {
          const d = (newQty.get(pid) ?? 0) - (oldQty.get(pid) ?? 0);
          if (d !== 0) deltas.push({ productId: pid, delta: d, name: productById.get(pid)?.name ?? "" });
        }
        const limited = (pid: number) => productById.get(pid)?.stock !== null && productById.get(pid)?.stock !== undefined;
        const orderHasLimited = order.items.some((i) => limited(i.productId));
        let stockReserved = order.stockReserved;
        const increases = deltas.filter((d) => d.delta > 0 && limited(d.productId));
        if (increases.length > 0) {
          if (!order.stockReserved && orderHasLimited) {
            throw new TransitionError("U objednávky není rezervovaný sklad (přeprodej), počet boxů proto nejde zvýšit.");
          }
          await reserveStock(tx, increases.map((d) => ({ productId: d.productId, quantity: d.delta, name: d.name })));
          stockReserved = true;
        }
        const decreases = deltas.filter((d) => d.delta < 0 && limited(d.productId));
        if (decreases.length > 0 && order.stockReserved) {
          await releaseStock(tx, decreases.map((d) => ({ productId: d.productId, quantity: -d.delta, name: d.name })));
        }

        // ---- doručení ----
        const isShipping = input.deliveryMethod === "SHIPPING";
        const isPacketa = input.deliveryMethod === "PACKETA";
        const deliveryChanged = input.deliveryMethod !== order.deliveryMethod;
        if (deliveryChanged) summary.push(`Doprava: ${DELIVERY_LABEL[order.deliveryMethod]} → ${DELIVERY_LABEL[input.deliveryMethod]}`);
        if (input.shippingCzk !== order.shippingCzk) summary.push(`Cena dopravy: ${order.shippingCzk} → ${input.shippingCzk} Kč`);
        const zip = input.address?.zip?.replace(/\s/g, "") ?? null;
        const addressChanged =
          (isShipping && (input.address?.street !== (order.street ?? undefined) || input.address?.city !== (order.city ?? undefined) || zip !== order.zip)) ||
          (isPacketa && input.packetaPoint?.id !== order.packetaPointId);
        if (addressChanged && !deliveryChanged) summary.push(isPacketa ? "Změněno výdejní místo" : "Změněna doručovací adresa");
        const phone = input.customer.phone.replace(/\s+/g, " ");
        if (
          input.customer.firstName !== order.firstName ||
          input.customer.lastName !== order.lastName ||
          input.customer.email !== order.email ||
          phone !== order.phone
        ) {
          summary.push("Změněn kontakt zákazníka");
        }

        const itemsTotalCzk = final.reduce((s, f) => s + f.unitPriceCzk * f.quantity, 0);
        const totalCzk = itemsTotalCzk + input.shippingCzk;
        if (totalCzk !== order.totalCzk) summary.push(`Celkem: ${order.totalCzk} → ${totalCzk} Kč`);

        if (summary.length === 0) return { changed: false, summary, balance: orderBalanceCzk(order) };

        // ---- zápis ----
        for (const old of order.items) if (!final.some((f) => f.id === old.id)) await tx.orderItem.delete({ where: { id: old.id } });
        for (const f of final) {
          if (f.id) await tx.orderItem.update({ where: { id: f.id }, data: { quantity: f.quantity, unitPriceCzk: f.unitPriceCzk } });
          else {
            await tx.orderItem.create({
              data: { orderId, productId: f.productId, name: f.name, type: f.type, unitPriceCzk: f.unitPriceCzk, quantity: f.quantity, madeToOrder: f.madeToOrder },
            });
          }
        }
        const goodsOrDeliveryChanged = deltas.length > 0 || deliveryChanged;
        const stillHasBox = final.some((f) => f.type === "BOX");
        const updated = await tx.order.update({
          where: { id: orderId },
          data: {
            itemsTotalCzk,
            shippingCzk: input.shippingCzk,
            totalCzk,
            deliveryMethod: input.deliveryMethod,
            firstName: input.customer.firstName,
            lastName: input.customer.lastName,
            email: input.customer.email,
            phone,
            street: isShipping ? input.address?.street : null,
            city: isShipping ? input.address?.city : null,
            zip: isShipping ? zip : null,
            packetaPointId: isPacketa ? input.packetaPoint?.id : null,
            packetaPointName: isPacketa ? input.packetaPoint?.name : null,
            packetaPointAddress: isPacketa ? input.packetaPoint?.address || null : null,
            eveningInterest: order.eveningInterest && stillHasBox,
            stockReserved,
            editedAt: new Date(),
            // jiné zboží nebo doprava = nové zkontrolování obsahu; kurýr se přiřadí znovu při odeslání
            ...(goodsOrDeliveryChanged ? { packStatus: "NEW" as const, packCheckedAt: null, packLabelAt: null } : {}),
            ...(deliveryChanged ? { courierId: null, courierAssignedAt: null } : {}),
          },
        });
        await audit({ action: "order_edited", orderId, detail: summary.join("; ").slice(0, 900) }, ctx, tx);
        return { changed: true, summary, balance: orderBalanceCzk(updated) };
      });
    } catch (err) {
      if (err instanceof OutOfStockError) throw new TransitionError(`${err.productName}: není skladem v požadovaném počtu.`);
      throw err;
    }
  })();
  return result;
}
