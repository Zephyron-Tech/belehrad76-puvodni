import { beforeEach, describe, expect, it, vi } from "vitest";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (k: string) => (jar.has(k) ? { value: jar.get(k) } : undefined),
    set: (k: string, v: string) => void jar.set(k, v),
  }),
  headers: async () => new Headers(),
}));

import { prisma } from "@/lib/db";
import { createOrder } from "@/lib/orders/create";
import { markPaid, markShipped } from "@/lib/orders/transitions";
import { createCourier, handToCarrier, parcelsAtDistillery, pickUpParcel, releaseParcel as release2, seedDefaultCouriers, setCourierActive, takeParcel, releaseParcel, warnStaleParcels, autoAssignFacr, WARN_EVERY_MS } from "@/lib/orders/courier";
import { issueOrder } from "@/lib/orders/handover";
import { generateTotpSecret, hashPassword, login, getAdminSession, getStaffSession } from "@/lib/auth";
import { sentMailLog } from "@/lib/mail/transport";
import { bottlesCheckout, checkout, resetDb } from "./helpers";

const admin = { source: "admin" as const, actor: "Admin", ip: "127.0.0.1" };

async function ready(delivery: "PICKUP" | "SHIPPING") {
  const order = await createOrder(checkout({ deliveryMethod: delivery, address: delivery === "SHIPPING" ? { street: "Dlouhá 1", city: "Praha", zip: "110 00" } : undefined }), null);
  await markPaid(order.id, admin);
  await markShipped(order.id, { carrier: delivery === "SHIPPING" ? "Kurýr" : null }, admin);
  return prisma.order.findUniqueOrThrow({ where: { id: order.id } });
}
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
const backdate = (id: number, hours: number) => prisma.order.update({ where: { id }, data: { shippedAt: new Date(Date.now() - hours * 3_600_000) } });

describe("Kurýři", () => {
  beforeEach(async () => {
    await resetDb();
    jar.clear();
    sentMailLog.length = 0;
  });

  it("výchozí kurýři se založí jednou, hesla jsou vygenerovaná", async () => {
    const first = await seedDefaultCouriers(admin);
    expect(first.map((c) => c.name)).toEqual(["Natálie", "Kukula", "Honza"]);
    expect(new Set(first.map((c) => c.password)).size).toBe(3);
    expect(await seedDefaultCouriers(admin)).toHaveLength(0);
    expect(await prisma.adminUser.count({ where: { role: "COURIER", autoFacr: true } })).toBe(1);
  });

  it("zásilka na FAČR jde automaticky Natálii, kurýrní zásilka zůstane bez kurýra", async () => {
    const [nat] = await seedDefaultCouriers(admin);
    sentMailLog.length = 0;
    const facr = await ready("PICKUP");
    const kur = await ready("SHIPPING");
    expect((await get(facr.id)).courierId).toBe(nat.id);
    // automatické přiřazení je jen předvyplnění: e-mail s PINem odejde až po fyzickém vyzvednutí v palírně
    expect(sentMailLog.filter((m) => /10 dnů/.test(m.subject))).toHaveLength(0);
    await pickUpParcel(facr.id, nat.id, { source: "courier", actor: "Natálie" });
    expect(sentMailLog.filter((m) => /10 dnů/.test(m.subject))).toHaveLength(1);
    expect((await get(facr.id)).courierPickedUpAt).not.toBeNull();
    expect((await get(kur.id)).courierId).toBeNull();
  });

  it("starší zásilky na FAČR bez kurýra se doplní (autoAssignFacr)", async () => {
    const facr = await ready("PICKUP");
    expect((await get(facr.id)).courierId).toBeNull();
    const [nat] = await seedDefaultCouriers(admin);
    expect(await autoAssignFacr()).toBe(1);
    expect((await get(facr.id)).courierId).toBe(nat.id);
  });

  it("„Rozvážím já“ a uvolnění; vypnutého kurýra nelze přiřadit a jeho zásilky se uvolní", async () => {
    const [nat, kuk] = await seedDefaultCouriers(admin);
    const o = await ready("SHIPPING");
    await takeParcel(o.id, kuk.id, { source: "courier", actor: "Kukula" });
    expect((await get(o.id)).courierId).toBe(kuk.id);
    await releaseParcel(o.id, admin);
    expect((await get(o.id)).courierId).toBeNull();
    await takeParcel(o.id, kuk.id, admin);
    await setCourierActive(kuk.id, false, admin);
    expect((await get(o.id)).courierId).toBeNull();
    await expect(takeParcel(o.id, kuk.id, admin)).rejects.toThrow();
    await takeParcel(o.id, nat.id, admin);
    expect((await get(o.id)).courierId).toBe(nat.id);
  });

  it("vydanou zásilku už nelze přiřadit", async () => {
    const [nat] = await seedDefaultCouriers(admin);
    const o = await ready("SHIPPING");
    await issueOrder(o.number, o.handoverPin!, admin);
    await expect(takeParcel(o.id, nat.id, admin)).rejects.toThrow();
  });

  it("varování: jen zásilky >2 dny bez kurýra, jeden souhrnný e-mail, opakování po 8 h", async () => {
    const [, kuk] = await seedDefaultCouriers(admin);
    const fresh = await ready("SHIPPING");
    const old1 = await ready("SHIPPING");
    const old2 = await ready("SHIPPING");
    const withCourier = await ready("SHIPPING");
    await backdate(old1.id, 50);
    await backdate(old2.id, 70);
    await backdate(withCourier.id, 80);
    await takeParcel(withCourier.id, kuk.id, admin);
    void fresh;

    expect(await warnStaleParcels()).toBe(2);
    const mails = sentMailLog.filter((m) => m.to === "info@belehrad76.cz");
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(old1.number);
    expect(mails[0].text).toContain(old2.number);
    expect(mails[0].text).not.toContain(withCourier.number);
    expect(mails[0].text).not.toContain(fresh.number);

    expect(await warnStaleParcels()).toBe(0);
    expect(sentMailLog.filter((m) => m.to === "info@belehrad76.cz")).toHaveLength(1);

    expect(await warnStaleParcels(new Date(Date.now() + WARN_EVERY_MS + 60_000))).toBe(2);
    expect(sentMailLog.filter((m) => m.to === "info@belehrad76.cz")).toHaveLength(2);
  });

  it("souběžné běhy varování pošlou e-mail jen jednou", async () => {
    const o = await ready("SHIPPING");
    await backdate(o.id, 60);
    await Promise.all([warnStaleParcels(), warnStaleParcels(), warnStaleParcels()]);
    expect(sentMailLog.filter((m) => m.to === "info@belehrad76.cz")).toHaveLength(1);
  });

  it("zásilka v palírně nad 2 dny na FAČR s Natálií varování nevyvolá", async () => {
    await seedDefaultCouriers(admin);
    const o = await ready("PICKUP");
    await backdate(o.id, 100);
    expect(await warnStaleParcels()).toBe(0);
  });
});

describe("Přihlášení kurýra", () => {
  beforeEach(async () => {
    await resetDb();
    jar.clear();
  });

  it("kurýr se přihlásí jen heslem (i krátkým jménem), vidí kurýrní session, ale ne admin session", async () => {
    await createCourier({ name: "Natálie", login: "natalie", password: "tajneheslo1" }, admin);
    const r = await login({ email: "Natalie", password: "tajneheslo1", code: "" }, null);
    expect(r).toEqual({ ok: true });
    expect((await getStaffSession())?.role).toBe("COURIER");
    expect(await getAdminSession()).toBeNull();
    const session = await prisma.adminSession.findFirstOrThrow();
    expect(session.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 24 * 3_600_000);
  });

  it("špatné heslo nebo vypnutý kurýr se nepřihlásí", async () => {
    const c = await createCourier({ name: "Honza", login: "honza", password: "tajneheslo1" }, admin);
    expect((await login({ email: "honza", password: "spatne", code: "" }, null)).ok).toBe(false);
    await setCourierActive(c.id, false, admin);
    expect((await login({ email: "honza", password: "tajneheslo1", code: "" }, null)).ok).toBe(false);
  });

  it("administrátor bez 2FA kódu se nepřihlásí (kurýrská výjimka ho netýká)", async () => {
    await prisma.adminUser.create({ data: { email: "a@b.cz", passwordHash: await hashPassword("dlouhéheslo123"), totpSecret: generateTotpSecret() } });
    expect((await login({ email: "a@b.cz", password: "dlouhéheslo123", code: "" }, null)).ok).toBe(false);
  });

  it("kurýr nemůže použít přihlášení do administrace a vypnutí zneplatní jeho session", async () => {
    const c = await createCourier({ name: "Kukula", login: "kukula", password: "tajneheslo1" }, admin);
    await login({ email: "kukula", password: "tajneheslo1", code: "" }, null);
    expect(await getStaffSession()).not.toBeNull();
    await setCourierActive(c.id, false, admin);
    expect(await getStaffSession()).toBeNull();
  });
});

describe("Zásilky Zásilkovny v kurýrním pohledu", () => {
  beforeEach(async () => {
    await resetDb();
    sentMailLog.length = 0;
  });

  async function readyPacketa() {
    const order = await createOrder(bottlesCheckout([{ slug: "viktor", quantity: 2 }]), null);
    await markPaid(order.id, admin);
    await markShipped(order.id, { carrier: "Zásilkovna", trackingNumber: "Z123" }, admin);
    return get(order.id);
  }

  it("balík Zásilkovny jde automaticky Natálii, je v přehledu a po odvezení z něj zmizí", async () => {
    const [nat] = await seedDefaultCouriers(admin);
    const o = await readyPacketa();
    expect(o.courierId).toBe(nat.id);
    expect((await parcelsAtDistillery()).map((p) => p.id)).toContain(o.id);
    await handToCarrier(o.id, nat.id, { source: "courier", actor: "Natálie" });
    expect((await get(o.id)).handedToCarrierAt).not.toBeNull();
    expect((await parcelsAtDistillery()).map((p) => p.id)).not.toContain(o.id);
    await expect(handToCarrier(o.id, nat.id, admin)).rejects.toThrow();
  });

  it("zákazník Zásilkovny dostane e-mail „na cestě“ až po vyzvednutí kurýrem, PIN u Zásilkovny není", async () => {
    const [nat] = await seedDefaultCouriers(admin);
    const o = await readyPacketa();
    expect(o.handoverPin).toBeNull();
    expect(sentMailLog.some((m) => /odeslána/.test(m.subject))).toBe(false);
    await handToCarrier(o.id, nat.id, admin); // odvoz na Zásilkovnu zapíše i vyzvednutí
    expect(sentMailLog.filter((m) => /odeslána/.test(m.subject))).toHaveLength(1);
  });

  it("vyzvednutí: jen jednou, bez kurýra ho administrátor nepotvrdí, po vyzvednutí zásilku nelze vrátit", async () => {
    const [, kuk] = await seedDefaultCouriers(admin);
    const o = await ready("SHIPPING");
    await expect(pickUpParcel(o.id, null, admin)).rejects.toThrow(); // bez kurýra
    await pickUpParcel(o.id, kuk.id, admin);
    await expect(pickUpParcel(o.id, kuk.id, admin)).rejects.toThrow();
    await expect(release2(o.id, admin)).rejects.toThrow();
    expect(sentMailLog.filter((m) => /10 dnů/.test(m.subject))).toHaveLength(1);
  });

  it("balík Zásilkovny bez kurýra po 2 dnech spustí varování", async () => {
    const o = await readyPacketa();
    await backdate(o.id, 60);
    expect(await warnStaleParcels()).toBe(1);
    expect(sentMailLog.find((m) => m.to === "info@belehrad76.cz")?.text).toContain("Zásilkovna");
  });
});

describe("Export zásilek pro kurýry a e-mail FAČR", () => {
  beforeEach(async () => {
    await resetDb();
    jar.clear();
    sentMailLog.length = 0;
  });

  it("CSV obsahuje číslo objednávky, PIN a jméno jen u zásilek čekajících v palírně", async () => {
    const { courierParcelsCsv } = await import("@/lib/exports");
    const a = await ready("PICKUP");
    const b = await ready("SHIPPING");
    const unpaid = await createOrder(checkout({ deliveryMethod: "PICKUP" }), null);
    const { csv, count } = await courierParcelsCsv();
    expect(count).toBe(2);
    expect(csv).toContain(a.number);
    expect(csv).toContain(b.number);
    expect(csv).toContain(a.handoverPin!);
    expect(csv).toContain(`${a.firstName} ${a.lastName}`);
    expect(csv).toContain("FAČR");
    expect(csv).toContain("Kurýr");
    expect(csv).not.toContain(unpaid.number);
    const f = await courierParcelsCsv("PICKUP");
    expect(f.count).toBe(1);
    expect(f.csv).toContain(a.number);
    expect(f.csv).not.toContain(b.number);
  });

  it("e-mail o převzetí na FAČR obsahuje kontakt na Ivana Handloviče", async () => {
    const { shippedMail } = await import("@/lib/mail/templates");
    const { getSettings } = await import("@/lib/settings");
    const o = await prisma.order.findUniqueOrThrow({ where: { id: (await ready("PICKUP")).id }, include: { items: true } });
    const m = shippedMail(o, await getSettings(), { orderUrl: "http://x" });
    for (const part of [m.html, m.text]) {
      expect(part).toContain("Na FAČRu je k zastižení Ivan Handlovič");
      expect(part).toContain("od pondělí do pátku");
      expect(part).toContain("od 7 do 19 hodin");
      expect(part).toContain("handlovic@post.cz");
    }
    expect(m.text).toContain("+420 733 599 663");
  });

  it("CSV obsahuje i zásilky ve stavu „Vyzvedl jsem v palírně“", async () => {
    const { courierParcelsCsv } = await import("@/lib/exports");
    const c = await createCourier({ name: "Kuk", login: "kuk", password: "heslo1234" }, admin);
    const o = await ready("SHIPPING");
    await pickUpParcel(o.id, c.id, admin);
    expect((await get(o.id)).courierPickedUpAt).not.toBeNull();
    const { csv, count } = await courierParcelsCsv("SHIPPING");
    expect(count).toBe(1);
    expect(csv).toContain(o.number);
  });
});
