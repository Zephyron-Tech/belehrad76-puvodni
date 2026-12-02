import crypto from "node:crypto";

/** Šestimístný PIN pro převzetí objednávky (kryptograficky náhodný, s úvodními nulami). */
export function generatePin(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Porovnání PINů v konstantním čase (bez úniku informace o shodných číslicích). */
export function pinsEqual(given: string, expected: string | null): boolean {
  const a = Buffer.from(given.padEnd(16, " ").slice(0, 16));
  const b = Buffer.from((expected ?? "").padEnd(16, " ").slice(0, 16));
  const same = crypto.timingSafeEqual(a, b);
  return same && expected !== null && given.length === expected.length;
}

/** Způsoby doručení, u kterých se vydává proti PINu (osobní převzetí na FAČR a vlastní kurýr). */
export const PIN_DELIVERY = ["PICKUP", "SHIPPING"] as const;
export const isPinDelivery = (d: string) => (PIN_DELIVERY as readonly string[]).includes(d);
