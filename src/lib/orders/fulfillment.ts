/**
 * Expedice: průchod objednávky od zaplacení po předání dopravci (stránka /admin/expedice).
 *
 *   NEW → CHECKED → (CREATING) → CREATED → LABEL_PRINTED → HANDED_OVER
 *                        ↘ UNCERTAIN (nejasný výsledek, vyřeší člověk)
 *
 * Každý přechod je atomický (updateMany s podmínkou na aktuální stav), takže dvojklik ani dvě okna nic neudělají dvakrát.
 * Zásilka v Zásilkovně se zakládá výhradně přes createPacketsForOrder (viz packeta.ts), která drží stav CREATING.
 */
import type { Order, PackStatus } from "@prisma/client";
import { prisma } from "../db";
import { audit, type ActionContext } from "../audit";
import { TransitionError } from "../errors";
import { createPacketsForOrder, packetDraft } from "../packeta";
import { getSettings } from "../settings";
import { markShipped } from "./transitions";

/** Jak dlouho smí zásilka viset ve stavu CREATING, než ji považujeme za nejasnou (proces mohl spadnout). */
export const CREATING_STALE_MS = 2 * 60_000;

export const PACK_STEPS: { status: PackStatus; label: string }[] = [
  { status: "NEW", label: "Zkontrolovat" },
  { status: "CHECKED", label: "Založit zásilku" },
  { status: "CREATED", label: "Štítek" },
  { status: "LABEL_PRINTED", label: "Předat dopravci" },
];

/** Stav, jak ho má zobrazit stránka – zamrzlé CREATING se bere jako nejasné. */
export function effectivePackStatus(o: Pick<Order, "packStatus" | "packetaRequestedAt">, now = Date.now()): PackStatus {
  if (o.packStatus === "CREATING" && o.packetaRequestedAt && now - o.packetaRequestedAt.getTime() > CREATING_STALE_MS) return "UNCERTAIN";
  return o.packStatus;
}

const BARCODE = /^Z\d{6,20}$/;

/** Krok 1: obsah zkontrolován. Idempotentní. */
export async function confirmChecked(orderId: number, ctx: ActionContext) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true, packStatus: true, deliveryMethod: true } });
  if (!order) throw new TransitionError("Objednávka neexistuje.");
  if (order.status !== "PAID") throw new TransitionError("Balit lze jen zaplacenou objednávku.");
  if (order.deliveryMethod === "PICKUP") throw new TransitionError("Osobní převzetí se neexpeduje.");
  const res = await prisma.order.updateMany({
    where: { id: orderId, status: "PAID", packStatus: "NEW" },
    data: { packStatus: "CHECKED", packCheckedAt: new Date() },
  });
  if (res.count === 1) await audit({ action: "pack_checked", orderId }, ctx);
}

/**
 * Krok 2: zásilka. Zásilkovna se založí přes API; u kurýra (boxy) skladník zadá dopravce a číslo zásilky ručně.
 * Vrací čárové kódy / číslo zásilky.
 */
export async function createShipment(
  orderId: number,
  ctx: ActionContext,
  courier?: { carrier?: string | null; trackingNumber?: string | null },
): Promise<string[]> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new TransitionError("Objednávka neexistuje.");
  if (order.status !== "PAID") throw new TransitionError("Zásilku lze založit jen u zaplacené objednávky.");
  if (order.packStatus === "CREATED" || order.packStatus === "LABEL_PRINTED") return order.packetaBarcodes;
  if (order.packStatus !== "CHECKED") throw new TransitionError("Nejdřív zkontrolujte obsah balíku.");

  if (order.deliveryMethod === "PACKETA") return createPacketsForOrder(orderId, ctx);

  if (order.deliveryMethod !== "SHIPPING") throw new TransitionError("Osobní převzetí se neexpeduje.");
  // Vlastní kurýr (brigádník) nemá číslo zásilky – dopravce se předvyplní, číslo je nepovinné
  const carrier = courier?.carrier?.trim().slice(0, 60) || "Kurýr";
  const trackingNumber = courier?.trackingNumber?.trim().slice(0, 120) || null;
  const res = await prisma.order.updateMany({
    where: { id: orderId, status: "PAID", packStatus: "CHECKED" },
    data: { packStatus: "CREATED", carrier, trackingNumber },
  });
  if (res.count === 1) await audit({ action: "courier_recorded", orderId, detail: trackingNumber ? `${carrier}: ${trackingNumber}` : carrier }, ctx);
  return [trackingNumber ?? carrier];
}

/** Krok 3: štítek je vytištěný a nalepený. U kurýra (bez našeho štítku) se krok přeskakuje. */
export async function markLabelPrinted(orderId: number, ctx: ActionContext) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { packStatus: true, deliveryMethod: true } });
  if (!order) throw new TransitionError("Objednávka neexistuje.");
  if (order.packStatus === "LABEL_PRINTED") return;
  if (order.packStatus !== "CREATED") throw new TransitionError("Zásilka ještě není založená.");
  if (order.deliveryMethod !== "PACKETA") throw new TransitionError("U kurýra se štítek nepotvrzuje.");
  const res = await prisma.order.updateMany({ where: { id: orderId, packStatus: "CREATED" }, data: { packStatus: "LABEL_PRINTED", packLabelAt: new Date() } });
  if (res.count === 1) await audit({ action: "pack_label", orderId }, ctx);
}

/** Krok 4: předáno dopravci → objednávka je odeslaná a zákazníkovi odejde e-mail. */
export async function handOver(orderId: number, ctx: ActionContext) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new TransitionError("Objednávka neexistuje.");
  if (order.status === "SHIPPED" || order.status === "COMPLETED") return;
  const ready = order.deliveryMethod === "PACKETA" ? order.packStatus === "LABEL_PRINTED" : order.packStatus === "CREATED";
  if (!ready) throw new TransitionError("Nejdřív dokončete předchozí kroky (zásilka, štítek).");
  await markShipped(
    orderId,
    {
      carrier: order.deliveryMethod === "PACKETA" ? "Zásilkovna" : order.carrier,
      trackingNumber: order.deliveryMethod === "PACKETA" ? order.packetaBarcodes.join(", ") : order.trackingNumber,
    },
    ctx,
  );
  await audit({ action: "pack_handed_over", orderId }, ctx);
}

/**
 * Vyřešení nejasného stavu (Zásilkovna neodpověděla): člověk se podívá do klientské sekce Zásilkovny.
 * - zásilka tam je → zadá její čárové kódy (Z…), stav se přepne na CREATED,
 * - zásilka tam není → stav se vrátí na CHECKED a lze založit znovu.
 */
export async function resolveUncertain(orderId: number, ctx: ActionContext, input: { exists: boolean; barcodes?: string }) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new TransitionError("Objednávka neexistuje.");
  if (effectivePackStatus(order) !== "UNCERTAIN") throw new TransitionError("Tato zásilka není ve stavu k ověření – obnovte stránku.");

  if (!input.exists) {
    const res = await prisma.order.updateMany({
      where: { id: orderId, packStatus: { in: ["UNCERTAIN", "CREATING"] } },
      data: { packStatus: "CHECKED", packetaRequestedAt: null },
    });
    if (res.count === 1) await audit({ action: "packeta_resolved", orderId, detail: "Zásilka v Zásilkovně nevznikla, lze založit znovu" }, ctx);
    return;
  }

  const entered = (input.barcodes ?? "")
    .split(/[\s,;]+/)
    .map((b) => b.trim().toUpperCase())
    .filter(Boolean);
  if (entered.some((b) => !BARCODE.test(b))) throw new TransitionError("Číslo zásilky má tvar Z a číslice, např. Z1234567890.");
  if (new Set(entered).size !== entered.length || entered.some((b) => order.packetaBarcodes.includes(b))) {
    throw new TransitionError("Některé číslo zásilky je zadané dvakrát nebo už u objednávky je.");
  }
  const missing = packetDraft({ ...order, items: await prisma.orderItem.findMany({ where: { orderId } }) }, await getSettings()).parcels.length;
  if (entered.length !== missing) {
    throw new TransitionError(`U objednávky chybí ${missing} zásilek – zadejte právě tolik čísel (oddělených čárkou).`);
  }
  const res = await prisma.order.updateMany({
    where: { id: orderId, packStatus: { in: ["UNCERTAIN", "CREATING"] } },
    data: {
      packStatus: "CREATED",
      packetaRequestedAt: null,
      // ID zásilky v Zásilkovně je číslo z čárového kódu bez písmene Z
      packetaPacketIds: [...order.packetaPacketIds, ...entered.map((b) => b.slice(1))],
      packetaBarcodes: [...order.packetaBarcodes, ...entered],
    },
  });
  if (res.count === 1) await audit({ action: "packeta_resolved", orderId, detail: `Zásilka ověřena ručně: ${entered.join(", ")}` }, ctx);
}
