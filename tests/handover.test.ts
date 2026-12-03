import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createOrder } from "@/lib/orders/create";
import { markPaid, markShipped } from "@/lib/orders/transitions";
import { backfillPins, checkPin, issueNewPin, issueOrder, refuseOrder, rotateHandoverToken, tokenMatches, unlockHandover, MAX_PIN_ATTEMPTS } from "@/lib/orders/handover";
import { pickUpParcel, takeParcel } from "@/lib/orders/courier";
import { sentMailLog } from "@/lib/mail/transport";
import { checkout, resetDb } from "./helpers";

const admin = { source: "admin" as const, actor: "Admin", ip: "127.0.0.1" };
const hand = { source: "handover" as const, ip: "10.0.0.1" };

/** Objednávka s osobním převzetím (nebo kurýrem), zaplacená a „odeslaná“ = připravená k převzetí. */
async function readyOrder(delivery: "PICKUP" | "SHIPPING" = "PICKUP") {
  const order = await createOrder(checkout({ deliveryMethod: delivery, address: delivery === "SHIPPING" ? { street: "Dlouhá 1", city: "Praha", zip: "110 00" } : undefined }), null);
  await markPaid(order.id, admin);
  await markShipped(order.id, { carrier: delivery === "SHIPPING" ? "Kurýr" : null }, admin);
  return prisma.order.findUniqueOrThrow({ where: { id: order.id } });
}
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
const wrong = (pin: string) => (pin === "000000" ? "111111" : "000000");

describe("Výdej proti PINu", () => {
  beforeEach(() => resetDb());

  it("PIN vznikne při odeslání (FAČR i kurýr) a jde zákazníkovi e-mailem až po vyzvednutí kurýrem v palírně", async () => {
    const courier = await prisma.adminUser.create({ data: { email: "k@kuryr.local", passwordHash: "x", totpSecret: "x", role: "COURIER", displayName: "K" } });
    for (const d of ["PICKUP", "SHIPPING"] as const) {
      sentMailLog.length = 0;
      const o = await readyOrder(d);
      expect(o.handoverPin).toMatch(/^\d{6}$/);
      expect(sentMailLog.find((m) => m.to === "jan@example.com" && /PIN/.test(m.text ?? ""))).toBeUndefined();
      await takeParcel(o.id, courier.id, admin);
      expect(sentMailLog.find((m) => m.to === "jan@example.com" && /PIN/.test(m.text ?? ""))).toBeUndefined();
      await pickUpParcel(o.id, courier.id, admin);
      const mail = sentMailLog.find((m) => m.to === "jan@example.com" && /PIN/.test(m.text ?? ""));
      expect(mail?.text).toContain(o.handoverPin!);
    }
  });

  it("správný PIN → vydat; podruhé už nic nezmění", async () => {
    const o = await readyOrder();
    const first = await issueOrder(o.number, o.handoverPin!, hand);
    expect(first.alreadyDone).toBe(false);
    const done = await get(o.id);
    expect(done.status).toBe("COMPLETED");
    expect(done.handedOverAt).not.toBeNull();
    const second = await issueOrder(o.number, o.handoverPin!, hand);
    expect(second.alreadyDone).toBe(true);
    expect(await prisma.auditLog.count({ where: { orderId: o.id, toStatus: "COMPLETED" } })).toBe(1);
  });

  it("souběžné vydání dvěma lidmi proběhne jen jednou", async () => {
    const o = await readyOrder();
    const res = await Promise.all([issueOrder(o.number, o.handoverPin!, hand), issueOrder(o.number, o.handoverPin!, hand), issueOrder(o.number, o.handoverPin!, hand)]);
    expect(res.filter((r) => !r.alreadyDone)).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { orderId: o.id, toStatus: "COMPLETED" } })).toBe(1);
  });

  it("po 5 špatných PINech se objednávka zamkne, i správný PIN pak selže, odemkne jen admin", async () => {
    const o = await readyOrder();
    for (let i = 0; i < MAX_PIN_ATTEMPTS; i++) {
      const r = await checkPin(o.number, wrong(o.handoverPin!), "1.2.3.4");
      expect(r.ok).toBe(false);
    }
    expect((await get(o.id)).handoverLockedAt).not.toBeNull();
    const withRight = await checkPin(o.number, o.handoverPin!, "1.2.3.4");
    expect(withRight).toEqual({ ok: false, reason: "locked" });
    await expect(issueOrder(o.number, o.handoverPin!, hand)).rejects.toThrow(/zamčená/);
    expect((await get(o.id)).status).toBe("SHIPPED");
    await unlockHandover(o.id, admin);
    expect((await checkPin(o.number, o.handoverPin!, "1.2.3.4")).ok).toBe(true);
  });

  it("souběžné hádání nedá víc než 5 pokusů", async () => {
    const o = await readyOrder();
    const bad = wrong(o.handoverPin!);
    await Promise.all(Array.from({ length: 30 }, () => checkPin(o.number, bad, "5.5.5.5")));
    const after = await get(o.id);
    expect(after.handoverFailedAttempts).toBe(MAX_PIN_ATTEMPTS);
    expect(after.handoverLockedAt).not.toBeNull();
    const logged = await prisma.handoverAttempt.count({ where: { orderId: o.id, result: { in: ["wrong_pin", "wrong_pin_locked"] } } });
    expect(logged).toBe(MAX_PIN_ATTEMPTS);
  });

  it("neexistující objednávka a špatný formát vrací totéž „neplatné“ a zapisuje se do logu", async () => {
    const o = await readyOrder();
    expect(await checkPin("999999999", "123456", "9.9.9.9")).toEqual({ ok: false, reason: "invalid" });
    expect(await checkPin(o.number, "12", "9.9.9.9")).toEqual({ ok: false, reason: "invalid" });
    expect(await prisma.handoverAttempt.count({ where: { ip: "9.9.9.9" } })).toBe(2);
  });

  it("Nevydat: objednávka zůstane odeslaná, zapíše se důvod", async () => {
    const o = await readyOrder();
    await refuseOrder(o.number, o.handoverPin!, hand);
    const after = await get(o.id);
    expect(after.status).toBe("SHIPPED");
    expect(after.handoverRefusedAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { orderId: o.id, action: "handover_refused" } })).toBe(1);
  });

  it("nezaplacenou / neodeslanou objednávku nejde vydat", async () => {
    const order = await createOrder(checkout({ deliveryMethod: "PICKUP", address: undefined }), null);
    expect((await checkPin(order.number, "123456", null)).ok).toBe(false);
    await markPaid(order.id, admin);
    expect((await checkPin(order.number, "123456", null)).ok).toBe(false);
  });

  it("STARÁ objednávka bez PINu: nejde vydat přes stránku, doplní se tlačítkem a e-mailem; stav DB se nezmění", async () => {
    const o = await readyOrder();
    await prisma.order.update({ where: { id: o.id }, data: { handoverPin: null } }); // simulace objednávky před zavedením PINu
    expect(await checkPin(o.number, "123456", null)).toEqual({ ok: false, reason: "invalid" });
    sentMailLog.length = 0;
    const r = await backfillPins(admin);
    expect(r).toEqual({ total: 1, mailed: 1, failed: [] });
    const fixed = await get(o.id);
    expect(fixed.handoverPin).toMatch(/^\d{6}$/);
    expect(fixed.status).toBe("SHIPPED");
    expect(sentMailLog.some((m) => m.text?.includes(fixed.handoverPin!))).toBe(true);
    expect((await issueOrder(o.number, fixed.handoverPin!, hand)).alreadyDone).toBe(false);
    expect((await backfillPins(admin)).total).toBe(0);
  });

  it("záloha: zaplacená, ještě neodeslaná objednávka dostane PIN (bez e-mailu) a jde vydat; nezaplacená ne", async () => {
    const unpaid = await createOrder(checkout({ deliveryMethod: "PICKUP", address: undefined }), null);
    await expect(issueNewPin(unpaid.id, admin)).rejects.toThrow();

    const order = await createOrder(checkout({ deliveryMethod: "PICKUP", address: undefined }), null);
    await markPaid(order.id, admin);
    sentMailLog.length = 0;
    expect((await issueNewPin(order.id, admin, { mail: false })).mailed).toBe(false);
    expect(sentMailLog.find((m) => /PIN/.test(m.text ?? ""))).toBeUndefined();
    const withPin = await get(order.id);
    expect(withPin.status).toBe("PAID");
    expect(withPin.handoverPin).toMatch(/^\d{6}$/);

    expect((await issueOrder(withPin.number, withPin.handoverPin!, hand)).alreadyDone).toBe(false);
    const done = await get(order.id);
    expect(done.status).toBe("COMPLETED");
    expect(done.packStatus).toBe("HANDED_OVER");
  });

  it("tajný odkaz: bez tokenu vypnuto, výměna zneplatní starý", async () => {
    expect(await tokenMatches("cokoliv")).toBe(false);
    const t1 = await rotateHandoverToken(admin);
    expect(t1.length).toBeGreaterThanOrEqual(40);
    expect(await tokenMatches(t1)).toBe(true);
    const t2 = await rotateHandoverToken(admin);
    expect(await tokenMatches(t1)).toBe(false);
    expect(await tokenMatches(t2)).toBe(true);
  });
});
