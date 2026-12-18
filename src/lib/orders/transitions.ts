import type { OrderStatus, Prisma } from "@prisma/client";
import { prisma } from "../db";
import { audit, type ActionContext } from "../audit";
import { OutOfStockError, TransitionError } from "../errors";
import { releaseStock, reserveStock } from "./stock";
import { generatePin, isPinDelivery } from "./handover-pin";
import { sendCancelledNotification, sendPaidNotifications } from "./notifications";

export { TransitionError };

/** Povolené ruční přechody v administraci */
export const ADMIN_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ["PAID", "CANCELLED"],
  PAID: ["SHIPPED", "COMPLETED", "CANCELLED"],
  SHIPPED: ["COMPLETED"],
  COMPLETED: [],
  // Zrušenou (např. po vypršení rezervace) lze označit jako zaplacenou, když platba převodem dorazí pozdě.
  CANCELLED: ["PAID"],
};

/** Zamkne řádek objednávky do konce transakce, aby se souběžné změny nepřebíjely. */
async function lockOrder(tx: Prisma.TransactionClient, orderId: number) {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
  if (!order) throw new TransitionError("Objednávka neexistuje.");
  return order;
}

function stockItems(order: { items: { productId: number; quantity: number; name: string }[] }) {
  return order.items.map((i) => ({ productId: i.productId, quantity: i.quantity, name: i.name }));
}

export type MarkPaidResult = { changed: boolean; oversold: boolean };

/**
 * Označí objednávku jako zaplacenou. Idempotentní: opakované volání (např. opakovaná notifikace GoPay)
 * nic nezmění a e-maily se neodešlou znovu.
 *
 * - Sklad: box je zarezervovaný od vytvoření objednávky. Pokud rezervace mezitím vypršela,
 *   zkusí se box odečíst znovu. U ruční změny v administraci se při nedostatku boxů platba neoznačí.
 *   U platby z GoPay (peníze už jsou přijaty) se objednávka označí jako zaplacená i tak
 *   a provozovatel dostane upozornění na přeprodej.
 */
export async function markPaid(
  orderId: number,
  ctx: ActionContext,
  opts: { paidCzk?: number } = {},
): Promise<MarkPaidResult> {
  const run = (allowOversell: boolean) =>
    prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (order.status === "PAID" || order.status === "SHIPPED" || order.status === "COMPLETED") {
        return { changed: false, oversold: false };
      }
      if (order.status === "CANCELLED" && ctx.source !== "admin" && ctx.source !== "gopay") {
        throw new TransitionError("Zrušenou objednávku nelze označit jako zaplacenou.");
      }

      let stockReserved = order.stockReserved;
      let oversold = false;
      if (!stockReserved) {
        if (allowOversell) {
          oversold = true;
        } else {
          stockReserved = await reserveStock(tx, stockItems(order));
        }
      }

      await tx.order.update({
        where: { id: order.id },
        data: {
          status: "PAID",
          paidAt: new Date(),
          // zaplacená částka: u GoPay skutečná výše platby, jinak celá cena (rozdíl po úpravě objednávky řeší doplatek / vratka)
          paidCzk: opts.paidCzk ?? order.totalCzk,
          stockReserved,
          reservedUntil: null,
          cancelledAt: null,
          stateChangedAt: new Date(),
          // zaplaceno → ověřování platby převodem končí
          verifyState: null,
        },
      });
      await audit(
        {
          action: "status_change",
          orderId: order.id,
          fromStatus: order.status,
          toStatus: "PAID",
          detail: oversold ? "Zaplaceno, ale box už nebyl skladem (přeprodej)" : null,
        },
        ctx,
        tx,
      );
      return { changed: true, oversold };
    });

  let result: MarkPaidResult;
  try {
    result = await run(false);
  } catch (err) {
    if (err instanceof OutOfStockError) {
      if (ctx.source !== "gopay") {
        throw new TransitionError(`${err.productName}: není skladem, objednávku nelze označit jako zaplacenou.`);
      }
      result = await run(true);
    } else {
      throw err;
    }
  }

  if (result.changed) {
    await sendPaidNotifications(orderId, { oversold: result.oversold }).catch((err) =>
      console.error("[mail] paid notifications failed", err),
    );
  }
  return result;
}

/**
 * Odeslání (doručení dopravcem) nebo připravení k osobnímu převzetí.
 * Zákazníkovi odejde e-mail s dopravcem a číslem zásilky, resp. s informací o převzetí.
 */
export async function markShipped(
  orderId: number,
  shipment: { carrier?: string | null; trackingNumber?: string | null },
  ctx: ActionContext,
) {
  let carrier = shipment.carrier?.trim() || null;
  const trackingNumber = shipment.trackingNumber?.trim() || null;

  const changed = await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status === "SHIPPED") return false;
    if (order.packStatus === "CREATING" || order.packStatus === "UNCERTAIN") {
      throw new TransitionError("Zásilka se zakládá nebo u ní nevíme, zda vznikla. Nejdřív to vyřešte na stránce Expedice.");
    }
    if (order.status !== "PAID") throw new TransitionError("Odeslat lze jen zaplacenou objednávku.");
    if (order.deliveryMethod === "SHIPPING" && !carrier) throw new TransitionError("Vyplňte dopravce.");
    if (order.deliveryMethod === "PACKETA") {
      // Bez založené zásilky by objednávka vypadala jako odeslaná, ale v Zásilkovně by nebyl štítek
      if (order.packetaBarcodes.length === 0) {
        throw new TransitionError("U objednávky není založená zásilka v Zásilkovně (chybí štítek). Založte ji na stránce Expedice.");
      }
      carrier ??= "Zásilkovna";
    }

    // Zásilka na FAČR / Zásilkovnu jde automaticky kurýrovi s „autoFacr“ (Natálie), pokud takový je
    const facrCourier =
      (order.deliveryMethod === "PICKUP" || order.deliveryMethod === "PACKETA") && !order.courierId
        ? await tx.adminUser.findFirst({ where: { role: "COURIER", active: true, autoFacr: true }, select: { id: true } })
        : null;

    await tx.order.update({
      where: { id: order.id },
      data: {
        ...(facrCourier ? { courierId: facrCourier.id, courierAssignedAt: new Date() } : {}),
        status: "SHIPPED",
        shippedAt: new Date(),
        carrier,
        trackingNumber,
        packStatus: "HANDED_OVER",
        stateChangedAt: new Date(),
        // PIN pro převzetí (FAČR / vlastní kurýr) – odejde zákazníkovi v e-mailu; starší objednávka ho doplní administrace
        ...(isPinDelivery(order.deliveryMethod) && !order.handoverPin ? { handoverPin: generatePin() } : {}),
      },
    });
    await audit({ action: "status_change", orderId: order.id, fromStatus: order.status, toStatus: "SHIPPED" }, ctx, tx);
    return true;
  });

  // Zákazník dostane e-mail (PIN / „na cestě“) až ve chvíli, kdy kurýr zásilku fyzicky vyzvedne v palírně
  // (courier.ts → pickUpParcel). Automatické přiřazení Natálii je jen předvyplnění.
  void changed;
}

export async function markCompleted(orderId: number, ctx: ActionContext) {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status === "COMPLETED") return;
    if (order.status !== "SHIPPED" && order.status !== "PAID") {
      throw new TransitionError("Dokončit lze jen zaplacenou nebo odeslanou objednávku.");
    }
    await tx.order.update({
      where: { id: order.id },
      data: { status: "COMPLETED", completedAt: new Date(), stateChangedAt: new Date() },
    });
    await audit({ action: "status_change", orderId: order.id, fromStatus: order.status, toStatus: "COMPLETED" }, ctx, tx);
  });
}

/**
 * Zrušení objednávky. Rezervované boxy se vrátí na sklad.
 * Vrácení peněz u zaplacené objednávky se řeší ručně (GoPay / převodem).
 */
export async function cancelOrder(
  orderId: number,
  ctx: ActionContext,
  reason?: string,
  opts: { notifyCustomer?: boolean } = {},
) {
  const result = await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status === "CANCELLED") return null;
    if (order.status !== "PENDING" && order.status !== "PAID") {
      throw new TransitionError("Zrušit lze jen nezaplacenou nebo zaplacenou (neodeslanou) objednávku.");
    }
    if (order.packStatus === "CREATING" || order.packStatus === "UNCERTAIN" || order.packetaPacketIds.length > 0) {
      throw new TransitionError("U objednávky je založená (nebo se zakládá) zásilka v Zásilkovně. Nejdřív ji zrušte v klientské sekci Zásilkovny a vyřešte to s vývojářem.");
    }
    if (order.stockReserved) await releaseStock(tx, stockItems(order));
    await tx.order.update({
      where: { id: order.id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        stockReserved: false,
        reservedUntil: null,
        stateChangedAt: new Date(),
        verifyState: null,
        verifyToken: null, // ověřovací odkazy už neplatí
      },
    });
    await audit(
      { action: "status_change", orderId: order.id, fromStatus: order.status, toStatus: "CANCELLED", detail: reason ?? null },
      ctx,
      tx,
    );
    return { wasPaid: order.status === "PAID" };
  });

  if (result && opts.notifyCustomer) {
    await sendCancelledNotification(orderId, { wasPaid: result.wasPaid }).catch((err) =>
      console.error("[mail] cancelled notification failed", err),
    );
  }
}

export async function changeStatus(
  orderId: number,
  to: OrderStatus,
  ctx: ActionContext,
  shipment?: { carrier?: string | null; trackingNumber?: string | null },
  opts: { notifyCustomer?: boolean } = {},
) {
  switch (to) {
    case "PAID":
      return markPaid(orderId, ctx);
    case "SHIPPED":
      return markShipped(orderId, shipment ?? {}, ctx);
    case "COMPLETED":
      return markCompleted(orderId, ctx);
    case "CANCELLED":
      return cancelOrder(orderId, ctx, "Zrušeno v administraci", { notifyCustomer: opts.notifyCustomer });
    default:
      throw new TransitionError("Tento přechod není povolen.");
  }
}
