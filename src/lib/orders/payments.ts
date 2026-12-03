import { prisma } from "../db";
import { env } from "../env";
import { createPayment, getPaymentState, refundPayment, type GopayState } from "../gopay";
import type { ActionContext } from "../audit";
import { audit } from "../audit";
import { PaymentError } from "../errors";
import { markPaid } from "./transitions";

export function orderUrl(publicToken: string) {
  return `${env.appUrl}/objednavka/${publicToken}`;
}

/**
 * Založí novou platbu v GoPay pro nezaplacenou objednávku a vrátí adresu brány.
 * Zákazník může platbu opakovat, dokud trvá rezervace.
 */
export async function startGopayPayment(orderId: number): Promise<string> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
  if (!order) throw new PaymentError("Objednávka neexistuje.");
  if (order.status !== "PENDING") throw new PaymentError("Objednávka už nečeká na platbu.");
  if (order.paymentMethod !== "GOPAY") throw new PaymentError("Objednávka se neplatí přes platební bránu.");
  if (order.reservedUntil && order.reservedUntil < new Date()) {
    throw new PaymentError("Čas na zaplacení vypršel. Vytvořte prosím novou objednávku.");
  }

  const items: { name: string; amountCzk: number; count: number; type: "ITEM" | "DELIVERY" }[] = order.items.map((i) => ({
    name: i.name,
    amountCzk: i.unitPriceCzk * i.quantity,
    count: i.quantity,
    type: "ITEM",
  }));
  if (order.shippingCzk > 0) items.push({ name: "Doprava", amountCzk: order.shippingCzk, count: 1, type: "DELIVERY" });

  const payment = await createPayment({
    orderNumber: order.number,
    amountCzk: order.totalCzk,
    description: `Objednávka ${order.number} – Mistři Evropy 1976`,
    items,
    contact: {
      firstName: order.firstName,
      lastName: order.lastName,
      email: order.email,
      phone: order.phone,
      city: order.city,
      street: order.street,
      zip: order.zip,
    },
    returnUrl: `${orderUrl(order.publicToken)}?platba=navrat`,
    notificationUrl: `${env.appUrl}/api/gopay/notify`,
  });

  await prisma.payment.create({
    data: { orderId: order.id, gopayId: payment.id, state: payment.state, amountCzk: order.totalCzk, gwUrl: payment.gwUrl },
  });
  return payment.gwUrl;
}

/**
 * Ověří stav platby v GoPay a podle něj upraví objednávku.
 * Volá se z notifikace GoPay, při návratu zákazníka a před zrušením po vypršení rezervace.
 */
export async function syncGopayPayment(gopayId: string): Promise<GopayState | null> {
  const payment = await prisma.payment.findUnique({ where: { gopayId } });
  if (!payment) return null;

  const state = await getPaymentState(gopayId);

  if (payment.kind === "SUPPLEMENT") {
    await applySupplementState(payment, state);
    return state;
  }
  if (state !== payment.state) {
    await prisma.payment.update({ where: { id: payment.id }, data: { state } });
  }

  if (state === "PAID") {
    if (payment.state !== "PAID") await flagDuplicatePayment(payment.orderId, gopayId);
    await markPaid(payment.orderId, { source: "gopay" }, { paidCzk: payment.amountCzk });
  } else if ((state === "REFUNDED" || state === "PARTIALLY_REFUNDED") && state !== payment.state) {
    await audit({ action: "payment_refunded", orderId: payment.orderId, detail: state }, { source: "gopay" });
  }
  return state;
}

/**
 * Zákazník mohl stejnou objednávku zaplatit dvakrát (např. ve dvou záložkách). Druhá platba
 * objednávku nezmění, ale provozovatel ji musí vrátit – zapíše se do historie objednávky.
 */
async function flagDuplicatePayment(orderId: number, gopayId: string) {
  const otherPaid = await prisma.payment.count({ where: { orderId, state: "PAID", gopayId: { not: gopayId } } });
  if (otherPaid === 0) return;
  console.warn("[gopay] duplicate payment", orderId, gopayId);
  await audit(
    { action: "duplicate_payment", orderId, detail: `Objednávka zaplacena podruhé (GoPay ${gopayId}) – vraťte platbu` },
    { source: "gopay" },
  );
}

/**
 * Ověří platby objednávky (nejnovější první). Zahrnuje i platby vedené jako PAID –
 * kdyby se po zápisu stavu platby nestihla označit objednávka (výpadek), dorovná se to tady.
 */
export async function syncOrderPayments(orderId: number) {
  const payments = await prisma.payment.findMany({
    where: { orderId, state: { notIn: ["CANCELED", "TIMEOUTED", "REFUNDED", "PARTIALLY_REFUNDED"] } },
    orderBy: { createdAt: "desc" },
  });
  for (const p of payments) {
    try {
      const state = await syncGopayPayment(p.gopayId);
      if (state === "PAID") return;
    } catch (err) {
      console.error("[gopay] sync failed", p.gopayId, err);
    }
  }
}

/** Doplatek po úpravě objednávky: po zaplacení se jen zvýší zaplacená částka (stav objednávky se nemění). */
async function applySupplementState(payment: { id: number; orderId: number; amountCzk: number; state: string; gopayId: string }, state: GopayState) {
  if (state === "PAID") {
    // atomicky: započítá se právě jednou, i při souběžné notifikaci a návratu zákazníka
    const claimed = await prisma.payment.updateMany({ where: { id: payment.id, appliedAt: null }, data: { state, appliedAt: new Date() } });
    if (claimed.count === 1) {
      await prisma.order.update({ where: { id: payment.orderId }, data: { paidCzk: { increment: payment.amountCzk } } });
      await audit(
        { action: "supplement_paid", orderId: payment.orderId, detail: `Doplatek ${payment.amountCzk} Kč zaplacen (GoPay ${payment.gopayId})` },
        { source: "gopay" },
      );
    }
    return;
  }
  if (state !== payment.state) await prisma.payment.update({ where: { id: payment.id }, data: { state } });
}

/** Rozdíl mezi cenou objednávky a zaplacenou částkou: > 0 doplatek, < 0 vratka. null = nic k řešení. */
export function orderBalanceCzk(order: { status: string; totalCzk: number; paidCzk: number | null }): number | null {
  if (order.paidCzk === null || order.status === "CANCELLED" || order.status === "PENDING") return null;
  const diff = order.totalCzk - order.paidCzk;
  return diff === 0 ? null : diff;
}

/**
 * Založí platbu doplatku v GoPay a vrátí adresu brány (odkaz lze zákazníkovi poslat).
 * Platí jen pro zaplacenou objednávku, u které cena po úpravě převyšuje zaplacenou částku.
 */
export async function startSupplementPayment(orderId: number): Promise<{ gwUrl: string; amountCzk: number }> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new PaymentError("Objednávka neexistuje.");
  const balance = orderBalanceCzk(order);
  if (balance === null || balance <= 0) throw new PaymentError("U objednávky není žádný doplatek.");
  // Už založený a nezaplacený doplatek se znovu nezakládá – použije se jeho odkaz
  const open = await prisma.payment.findFirst({
    where: { orderId, kind: "SUPPLEMENT", amountCzk: balance, state: { in: ["CREATED", "PAYMENT_METHOD_CHOSEN"] }, createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) } },
    orderBy: { createdAt: "desc" },
  });
  if (open) return { gwUrl: open.gwUrl, amountCzk: open.amountCzk };

  const payment = await createPayment({
    orderNumber: order.number,
    amountCzk: balance,
    description: `Doplatek k objednávce ${order.number} – Mistři Evropy 1976`,
    items: [{ name: `Doplatek k objednávce ${order.number}`, amountCzk: balance, count: 1, type: "ITEM" }],
    contact: { firstName: order.firstName, lastName: order.lastName, email: order.email, phone: order.phone, city: order.city, street: order.street, zip: order.zip },
    returnUrl: `${orderUrl(order.publicToken)}?platba=navrat`,
    notificationUrl: `${env.appUrl}/api/gopay/notify`,
  });
  await prisma.payment.create({
    data: { orderId, gopayId: payment.id, state: payment.state, amountCzk: balance, gwUrl: payment.gwUrl, kind: "SUPPLEMENT" },
  });
  return { gwUrl: payment.gwUrl, amountCzk: balance };
}

/**
 * Vrátí zákazníkovi přeplatek (cena po úpravě je nižší než zaplaceno) přes GoPay – z posledních plateb.
 * Provádí se jen na výslovný pokyn administrátora. Zaplacená částka se sníží atomicky předem,
 * takže dvojklik nevrátí peníze dvakrát; při chybě brány se vrátí zpět.
 */
export async function refundOverpayment(orderId: number, ctx: ActionContext): Promise<{ refundedCzk: number }> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true } });
  if (!order) throw new PaymentError("Objednávka neexistuje.");
  const balance = orderBalanceCzk(order);
  if (balance === null || balance >= 0) throw new PaymentError("U objednávky není žádný přeplatek.");
  if (order.paymentMethod !== "GOPAY") throw new PaymentError("Objednávka byla placena převodem – vratku proveďte v bance a potvrďte ji tlačítkem „Vyrovnáno ručně“.");
  const amount = -balance;

  const refundable = order.payments
    .filter((p) => p.state === "PAID" && p.amountCzk - p.refundedCzk > 0)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  if (refundable.reduce((s, p) => s + p.amountCzk - p.refundedCzk, 0) < amount) {
    throw new PaymentError("V GoPay není dost zaplacených peněz k vrácení. Vraťte přeplatek ručně a potvrďte „Vyrovnáno ručně“.");
  }

  const claimed = await prisma.order.updateMany({ where: { id: orderId, paidCzk: order.paidCzk }, data: { paidCzk: { decrement: amount } } });
  if (claimed.count !== 1) throw new PaymentError("Objednávka se mezitím změnila. Obnovte stránku a zkuste to znovu.");

  const done: { id: number; czk: number }[] = [];
  try {
    let left = amount;
    for (const p of refundable) {
      if (left <= 0) break;
      const part = Math.min(left, p.amountCzk - p.refundedCzk);
      await refundPayment(p.gopayId, part);
      await prisma.payment.update({ where: { id: p.id }, data: { refundedCzk: { increment: part } } });
      done.push({ id: p.id, czk: part });
      left -= part;
    }
  } catch (err) {
    const refunded = done.reduce((s, d) => s + d.czk, 0);
    // co se nevrátilo, vrací se do zaplacené částky; co už odešlo, zůstává odečtené
    await prisma.order.update({ where: { id: orderId }, data: { paidCzk: { increment: amount - refunded } } });
    console.error("[gopay] refund failed", orderId, err);
    if (refunded > 0) {
      await audit({ action: "payment_refund_partial", orderId, detail: `Vráceno jen ${refunded} z ${amount} Kč – zbytek řešte ručně` }, ctx);
    }
    throw new PaymentError(
      refunded > 0
        ? `GoPay vrátilo jen ${refunded} z ${amount} Kč. Zbytek vraťte ručně v administraci GoPay.`
        : "GoPay vratku nepřijalo. Zkuste to znovu, případně vraťte peníze ručně v administraci GoPay.",
    );
  }
  await audit({ action: "overpayment_refunded", orderId, detail: `Vráceno ${amount} Kč zákazníkovi (GoPay)` }, ctx);
  return { refundedCzk: amount };
}

/** Rozdíl byl vyrovnán mimo e-shop (převod, hotovost, ruční vratka v GoPay): zaplacená částka se srovná s cenou. */
export async function settleBalanceManually(orderId: number, ctx: ActionContext) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new PaymentError("Objednávka neexistuje.");
  const balance = orderBalanceCzk(order);
  if (balance === null) throw new PaymentError("U objednávky není žádný rozdíl k vyrovnání.");
  const res = await prisma.order.updateMany({ where: { id: orderId, paidCzk: order.paidCzk }, data: { paidCzk: order.totalCzk } });
  if (res.count !== 1) throw new PaymentError("Objednávka se mezitím změnila. Obnovte stránku.");
  await audit({ action: "balance_settled", orderId, detail: `Rozdíl ${balance > 0 ? "+" : ""}${balance} Kč vyrovnán ručně` }, ctx);
}
