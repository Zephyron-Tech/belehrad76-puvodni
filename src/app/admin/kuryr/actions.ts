"use server";

import { revalidatePath } from "next/cache";
import { getStaffSession } from "@/lib/auth";
import { getClientIp } from "@/lib/request";
import { rateLimit } from "@/lib/rate-limit";
import { AppError } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { checkPin, issueOrder, refuseOrder } from "@/lib/orders/handover";
import { handToCarrier, pickUpParcel, releaseParcel, takeParcel } from "@/lib/orders/courier";

export type KuryrResult = { error?: string; ok?: string; verified?: boolean; alreadyDone?: boolean };

async function who() {
  const s = await getStaffSession();
  if (!s) return null;
  const ip = await getClientIp();
  return { s, ip, ctx: { source: "courier" as const, actor: s.name, ip } };
}

const NOT_LOGGED = "Přihlášení vypršelo. Přihlaste se znovu.";
const GENERIC = "Neplatný PIN.";
const LOCKED = "Zásilka je zamčená po špatných PINech. Odemkne ji administrátor.";
const fail = (err: unknown, fallback: string): KuryrResult => {
  if (!(err instanceof AppError)) console.error("[kuryr] action failed", err);
  return { error: err instanceof AppError ? err.message : fallback };
};

/** „Rozvážím já“. Administrátor může zásilku přiřadit vybranému kurýrovi (courierId), kurýr jen sobě. */
export async function takeAction(orderId: number, courierId?: number): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  try {
    const target = w.s.role === "COURIER" ? w.s.userId : courierId;
    if (!target) return { error: "Vyberte kurýra." };
    await takeParcel(Number(orderId), target, w.ctx);
    revalidatePath("/admin/kuryr");
    return { ok: "Zásilka je vaše." };
  } catch (err) {
    return fail(err, "Akce se nepodařila.");
  }
}

/** „Vyzvedl jsem v palírně“ – teprve teď odejde zákazníkovi e-mail. */
export async function pickUpAction(orderId: number): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  try {
    await pickUpParcel(Number(orderId), w.s.role === "COURIER" ? w.s.userId : null, w.ctx);
    revalidatePath("/admin/kuryr");
    return { ok: "Vyzvednuto. Zákazník dostal e-mail." };
  } catch (err) {
    return fail(err, "Akce se nepodařila.");
  }
}

export async function releaseAction(orderId: number): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  try {
    await releaseParcel(Number(orderId), w.ctx);
    revalidatePath("/admin/kuryr");
    return { ok: "Zásilka je zase bez kurýra." };
  } catch (err) {
    return fail(err, "Akce se nepodařila.");
  }
}

/** Balík Zásilkovny: kurýr ho odvezl na Zásilkovnu (podací místo). Nevydává se proti PINu. */
export async function handToCarrierAction(orderId: number): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  try {
    await handToCarrier(Number(orderId), w.s.role === "COURIER" ? w.s.userId : null, w.ctx);
    revalidatePath("/admin/kuryr");
    return { ok: "Odvezeno na Zásilkovnu. Hotovo." };
  } catch (err) {
    return fail(err, "Akce se nepodařila.");
  }
}

async function pinGuard(w: NonNullable<Awaited<ReturnType<typeof who>>>) {
  const byUser = rateLimit(`kuryr-user:${w.s.userId}`, 60, 15 * 60_000);
  const byIp = rateLimit(`kuryr-ip:${w.ip ?? "?"}`, 60, 15 * 60_000);
  if (!byUser.ok || !byIp.ok) return `Příliš mnoho pokusů. Zkuste to za ${Math.ceil(Math.max(byUser.retryAfterSec, byIp.retryAfterSec) / 60)} min.`;
  return null;
}

/** Krok 1: ověření PINu (stejná ochrana jako výdejní stránka: 5 pokusů na objednávku, pak zámek). */
export async function verifyPinAction(number: string, pin: string): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  const limited = await pinGuard(w);
  if (limited) return { error: limited };
  try {
    const check = await checkPin(String(number), String(pin), w.ip);
    if (!check.ok) return { error: check.reason === "locked" ? LOCKED : GENERIC };
    return { verified: true, alreadyDone: check.alreadyDone };
  } catch (err) {
    return fail(err, "Něco se nepovedlo. Zkuste to znovu.");
  }
}

/** Krok 2a: Vydat. PIN se ověří znovu; kurýr, který vydal, se zapíše jako kurýr zásilky (pokud žádný nebyl). */
export async function issueAction(number: string, pin: string): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  const limited = await pinGuard(w);
  if (limited) return { error: limited };
  try {
    const r = await issueOrder(String(number), String(pin), w.ctx);
    if (w.s.role === "COURIER") {
      await prisma.order.updateMany({ where: { number: r.number, courierId: null }, data: { courierId: w.s.userId, courierAssignedAt: new Date() } });
    }
    revalidatePath("/admin/kuryr");
    return { ok: r.alreadyDone ? `Zásilka ${r.number} už byla vydána dříve. Nevydávejte ji znovu.` : `Zásilka ${r.number} je vydaná. Hotovo.` };
  } catch (err) {
    return fail(err, "Vydání se nepodařilo. Zkuste to znovu.");
  }
}

/** Krok 2b: Nevydat (např. zákazník nemá 18 let). */
export async function refusePinAction(number: string, pin: string): Promise<KuryrResult> {
  const w = await who();
  if (!w) return { error: NOT_LOGGED };
  const limited = await pinGuard(w);
  if (limited) return { error: limited };
  try {
    await refuseOrder(String(number), String(pin), w.ctx);
    revalidatePath("/admin/kuryr");
    return { ok: "Zásilka NEBYLA vydána, v historii je záznam. Dál ji řeší administrátor." };
  } catch (err) {
    return fail(err, "Akce se nepodařila. Zkuste to znovu.");
  }
}
