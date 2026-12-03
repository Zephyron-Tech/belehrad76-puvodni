/**
 * Výdej objednávky proti PINu: osobní převzetí na FAČR a vlastní kurýr (brigádník – žádná dopravní společnost).
 *
 * Zákazník dostane PIN e-mailem při odeslání / připravení k převzetí. Obsluha na tajné výdejní stránce (/vydej/<token>,
 * bez přihlášení) zadá číslo objednávky a PIN, uvidí obsah a zvolí „Vydat“ nebo „Nevydat (není 18+)“.
 *
 * Obrana proti hádání PINu:
 *  - každý pokus se nejdřív atomicky započítá v DB a až potom se PIN porovná, takže ani souběžné požadavky
 *    nedají víc než 5 pokusů na objednávku; po 5 chybách je objednávka zamčená a odemkne ji jen administrace,
 *  - navíc limit pokusů na IP adresu a na odkaz (výdejní stránka), každý pokus se zapisuje do HandoverAttempt,
 *  - vydat jde jen jednou (řádek objednávky se zamyká, stav SHIPPED → COMPLETED).
 */
import crypto from "node:crypto";
import type { Order, OrderItem } from "@prisma/client";
import { prisma } from "../db";
import { audit, type ActionContext } from "../audit";
import { AppError, TransitionError } from "../errors";
import { sendHandoverPinNotification } from "./notifications";
import { generatePin, isPinDelivery, pinsEqual } from "./handover-pin";

export const MAX_PIN_ATTEMPTS = 5;
const TOKEN_KEY = "handover.token";

export class HandoverError extends AppError {}

// ---------- tajný odkaz na výdejní stránku ----------

/** Aktuální token výdejního odkazu (čte se vždy z DB, takže zneplatnění platí okamžitě). Bez tokenu = výdejní stránka je vypnutá. */
export async function currentHandoverToken(): Promise<string | null> {
  const row = await prisma.setting.findUnique({ where: { key: TOKEN_KEY } });
  return row?.value || null;
}

export async function tokenMatches(given: string): Promise<boolean> {
  const token = await currentHandoverToken();
  if (!token) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Vytvoří (nebo vymění) token. Starý odkaz přestane platit. */
export async function rotateHandoverToken(ctx: ActionContext): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  await prisma.setting.upsert({
    where: { key: TOKEN_KEY },
    update: { value: token },
    create: { key: TOKEN_KEY, value: token, description: "Tajný token odkazu na výdejní stránku (/vydej/<token>). Nastavuje administrace." },
  });
  await audit({ action: "handover_link_rotated" }, ctx);
  return token;
}

// ---------- ověření PINu ----------

export type HandoverOrder = Order & { items: OrderItem[] };

async function logAttempt(orderId: number | null, numberTried: string, ip: string | null, result: string) {
  await prisma.handoverAttempt
    .create({ data: { orderId, numberTried: numberTried.slice(0, 30), ip, result } })
    .catch((err) => console.error("[handover] log failed", err));
}

export type PinCheck =
  | { ok: true; order: HandoverOrder; alreadyDone: boolean }
  | { ok: false; reason: "invalid" | "locked" };

/**
 * Ověří číslo objednávky + PIN. Neexistující objednávka, objednávka bez PINu i špatný PIN vrací stejné „invalid“,
 * aby výdejní stránka neprozrazovala, které objednávky existují.
 */
export async function checkPin(numberInput: string, pinInput: string, ip: string | null): Promise<PinCheck> {
  const number = numberInput.trim().slice(0, 30);
  const pin = pinInput.replace(/\s/g, "");
  if (!number || !/^\d{6}$/.test(pin)) {
    await logAttempt(null, number, ip, "invalid_format");
    return { ok: false, reason: "invalid" };
  }

  const order = await prisma.order.findUnique({ where: { number }, include: { items: true } });
  const eligible =
    order && !order.anonymizedAt && isPinDelivery(order.deliveryMethod) && (order.status === "PAID" || order.status === "SHIPPED" || order.status === "COMPLETED") && order.handoverPin;
  if (!order || !eligible) {
    await logAttempt(order?.id ?? null, number, ip, "unknown_order");
    return { ok: false, reason: "invalid" };
  }

  // Pokus se započítá PŘED porovnáním (atomicky), takže souběžné požadavky nepřekročí limit.
  const reserved = await prisma.order.updateMany({
    where: { id: order.id, handoverLockedAt: null, handoverFailedAttempts: { lt: MAX_PIN_ATTEMPTS } },
    data: { handoverFailedAttempts: { increment: 1 } },
  });
  if (reserved.count !== 1) {
    await logAttempt(order.id, number, ip, "locked");
    return { ok: false, reason: "locked" };
  }

  if (pinsEqual(pin, order.handoverPin)) {
    await prisma.order.update({ where: { id: order.id }, data: { handoverFailedAttempts: 0 } });
    await logAttempt(order.id, number, ip, "ok");
    return { ok: true, order, alreadyDone: order.status === "COMPLETED" };
  }

  const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { handoverFailedAttempts: true } });
  if (after.handoverFailedAttempts >= MAX_PIN_ATTEMPTS) {
    const locked = await prisma.order.updateMany({ where: { id: order.id, handoverLockedAt: null }, data: { handoverLockedAt: new Date() } });
    if (locked.count === 1) await audit({ action: "handover_locked", orderId: order.id, detail: `${MAX_PIN_ATTEMPTS} špatných PINů, IP ${ip ?? "?"}` }, { source: "handover", ip });
    await logAttempt(order.id, number, ip, "wrong_pin_locked");
    return { ok: false, reason: "locked" };
  }
  await logAttempt(order.id, number, ip, "wrong_pin");
  return { ok: false, reason: "invalid" };
}

// ---------- vydat / nevydat ----------

/** Vydání objednávky (SHIPPED → COMPLETED). Znovu ověří PIN; podruhé už nic nezmění. */
export async function issueOrder(numberInput: string, pinInput: string, ctx: ActionContext): Promise<{ number: string; alreadyDone: boolean }> {
  const check = await checkPin(numberInput, pinInput, ctx.ip ?? null);
  if (!check.ok) throw new HandoverError(check.reason === "locked" ? "Objednávka je zamčená po špatných PINech. Odemkne ji administrátor." : "Neplatné číslo objednávky nebo PIN.");
  const { order } = check;

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
    const fresh = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
    if (fresh.status === "COMPLETED") return { alreadyDone: true };
    if (fresh.status !== "SHIPPED" && fresh.status !== "PAID") throw new TransitionError("Objednávku už nelze vydat.");
    const now = new Date();
    // Záložní cesta: zaplacená objednávka se může vydat i bez kroku „odesláno“ (ven z fronty expedice)
    await tx.order.update({
      where: { id: order.id },
      data: { status: "COMPLETED", completedAt: now, handedOverAt: now, stateChangedAt: now, ...(fresh.status === "PAID" ? { packStatus: "HANDED_OVER" } : {}) },
    });
    await audit({ action: "status_change", orderId: order.id, fromStatus: fresh.status, toStatus: "COMPLETED", detail: "Vydáno proti PINu" }, ctx, tx);
    return { alreadyDone: false };
  });
  await logAttempt(order.id, order.number, ctx.ip ?? null, result.alreadyDone ? "issued_again" : "issued");
  return { number: order.number, alreadyDone: result.alreadyDone };
}

/** „Nevydat“ (např. zákazník nemá 18 let): objednávka zůstane neodeslaná, v historii je záznam. */
export async function refuseOrder(numberInput: string, pinInput: string, ctx: ActionContext, reason = "není 18+") {
  const check = await checkPin(numberInput, pinInput, ctx.ip ?? null);
  if (!check.ok) throw new HandoverError(check.reason === "locked" ? "Objednávka je zamčená po špatných PINech. Odemkne ji administrátor." : "Neplatné číslo objednávky nebo PIN.");
  if (check.alreadyDone) throw new HandoverError("Objednávka už byla vydána.");
  await prisma.order.update({ where: { id: check.order.id }, data: { handoverRefusedAt: new Date() } });
  await audit({ action: "handover_refused", orderId: check.order.id, detail: `Nevydáno: ${reason}` }, ctx);
  await logAttempt(check.order.id, check.order.number, ctx.ip ?? null, "refused");
}

// ---------- administrace ----------

export async function unlockHandover(orderId: number, ctx: ActionContext) {
  await prisma.order.update({ where: { id: orderId }, data: { handoverFailedAttempts: 0, handoverLockedAt: null } });
  await audit({ action: "handover_unlocked", orderId }, ctx);
}

/**
 * Nový PIN (doplní ho i starším objednávkám, které ho nemají) a e-mail zákazníkovi.
 * Jen u odeslané (připravené k převzetí) objednávky s PIN-doručením.
 */
export async function issueNewPin(orderId: number, ctx: ActionContext, opts: { mail?: boolean } = {}): Promise<{ mailed: boolean }> {
  const pin = generatePin();
  const res = await prisma.order.updateMany({
    where: { id: orderId, status: { in: ["PAID", "SHIPPED"] }, deliveryMethod: { in: ["PICKUP", "SHIPPING"] }, anonymizedAt: null },
    data: { handoverPin: pin, handoverFailedAttempts: 0, handoverLockedAt: null, handoverRefusedAt: null },
  });
  if (res.count !== 1) throw new TransitionError("PIN lze vystavit jen u zaplacené nebo odeslané objednávky s osobním převzetím nebo kurýrem.");
  await audit({ action: "handover_pin_issued", orderId }, ctx);
  if (opts.mail === false) return { mailed: false };
  try {
    await sendHandoverPinNotification(orderId);
    return { mailed: true };
  } catch (err) {
    console.error("[mail] handover pin failed", err);
    return { mailed: false };
  }
}

/** Čekající objednávky (odeslané, nevydané) bez PINu – starší objednávky před zavedením PINu. */
export async function ordersWithoutPin() {
  return prisma.order.findMany({
    where: { status: "SHIPPED", deliveryMethod: { in: ["PICKUP", "SHIPPING"] }, handoverPin: null, anonymizedAt: null },
    select: { id: true, number: true },
    orderBy: { id: "asc" },
  });
}

/** Doplní a rozešle PIN všem čekajícím objednávkám, které ho nemají. Chyba u jedné nezastaví ostatní. */
export async function backfillPins(ctx: ActionContext): Promise<{ total: number; mailed: number; failed: string[] }> {
  const list = await ordersWithoutPin();
  let mailed = 0;
  const failed: string[] = [];
  for (const o of list) {
    try {
      const r = await issueNewPin(o.id, ctx);
      if (r.mailed) mailed++;
      else failed.push(o.number);
    } catch {
      failed.push(o.number);
    }
  }
  return { total: list.length, mailed, failed };
}
