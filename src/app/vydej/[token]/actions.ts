"use server";

import { getClientIp } from "@/lib/request";
import { rateLimit } from "@/lib/rate-limit";
import { AppError } from "@/lib/errors";
import { checkPin, issueOrder, refuseOrder, tokenMatches } from "@/lib/orders/handover";
import { DELIVERY_LABEL } from "@/lib/labels";

export type VydejOrder = {
  number: string;
  customer: string;
  delivery: string;
  items: { name: string; quantity: number }[];
  alreadyDone: boolean;
};
export type VydejResult = { error?: string; order?: VydejOrder; message?: string; tone?: "ok" | "info" };

/** Společná ochrana: platný tajný odkaz + limit pokusů na IP adresu a na odkaz (navíc k zámku objednávky po 5 chybách). */
async function guard(token: string): Promise<{ ip: string | null } | { error: string }> {
  const ip = await getClientIp();
  const byIp = rateLimit(`vydej-ip:${ip ?? "?"}`, 30, 15 * 60_000);
  const byToken = rateLimit("vydej-token", 300, 15 * 60_000);
  if (!byIp.ok || !byToken.ok) return { error: `Příliš mnoho pokusů. Zkuste to za ${Math.ceil(Math.max(byIp.retryAfterSec, byToken.retryAfterSec) / 60)} min.` };
  if (typeof token !== "string" || !(await tokenMatches(token))) return { error: "Tento odkaz už neplatí. Požádejte administrátora o nový." };
  return { ip };
}

const GENERIC = "Neplatné číslo objednávky nebo PIN.";
const LOCKED = "Objednávka je zamčená po špatných PINech. Odemkne ji administrátor.";

/** Krok 1: číslo objednávky + PIN → obsah objednávky. */
export async function verifyAction(token: string, number: string, pin: string): Promise<VydejResult> {
  const g = await guard(token);
  if ("error" in g) return { error: g.error };
  try {
    const check = await checkPin(String(number), String(pin), g.ip);
    if (!check.ok) return { error: check.reason === "locked" ? LOCKED : GENERIC };
    const o = check.order;
    return {
      order: {
        number: o.number,
        customer: `${o.firstName} ${o.lastName}`,
        delivery: DELIVERY_LABEL[o.deliveryMethod],
        items: o.items.map((i) => ({ name: i.name, quantity: i.quantity })),
        alreadyDone: check.alreadyDone,
      },
    };
  } catch (err) {
    console.error("[vydej] verify failed", err);
    return { error: "Něco se nepovedlo. Zkuste to znovu." };
  }
}

/** Krok 2a: Vydat objednávku (PIN se ověří znovu, vydat jde jen jednou). */
export async function issueAction(token: string, number: string, pin: string): Promise<VydejResult> {
  const g = await guard(token);
  if ("error" in g) return { error: g.error };
  try {
    const r = await issueOrder(String(number), String(pin), { source: "handover", ip: g.ip });
    return r.alreadyDone
      ? { message: `Objednávka ${r.number} už byla vydána dříve. Nevydávejte ji znovu.`, tone: "info" }
      : { message: `Objednávka ${r.number} je vydaná. Hotovo.`, tone: "ok" };
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[vydej] issue failed", err);
    return { error: err instanceof AppError ? err.message : "Vydání se nepodařilo. Zkuste to znovu." };
  }
}

/** Krok 2b: Nevydat (např. zákazník nemá 18 let). */
export async function refuseAction(token: string, number: string, pin: string): Promise<VydejResult> {
  const g = await guard(token);
  if ("error" in g) return { error: g.error };
  try {
    await refuseOrder(String(number), String(pin), { source: "handover", ip: g.ip });
    return { message: "Objednávka NEBYLA vydána, v historii je záznam. Dál ji řeší administrátor.", tone: "info" };
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[vydej] refuse failed", err);
    return { error: err instanceof AppError ? err.message : "Akce se nepodařila. Zkuste to znovu." };
  }
}
