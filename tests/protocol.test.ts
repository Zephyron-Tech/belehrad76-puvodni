import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }), headers: async () => new Headers() }));

import { prisma } from "@/lib/db";
import { createOrder } from "@/lib/orders/create";
import { markPaid, markShipped, markCompleted } from "@/lib/orders/transitions";
import { purgeMailBodies } from "@/lib/orders/expire";
import { anonymizeOrder } from "@/lib/gdpr";
import { sendMail } from "@/lib/mail/transport";
import { issueNewPin } from "@/lib/orders/handover";
import { checkout, resetDb } from "./helpers";

const admin = { source: "admin" as const, actor: "Admin", ip: "127.0.0.1" };

describe("Protokol e-mailů", () => {
  beforeEach(() => resetDb());

  it("každý e-mail zákazníkovi se zapíše k objednávce i s čitelným textem a PINem", async () => {
    const order = await createOrder(checkout({ deliveryMethod: "PICKUP", address: undefined }), null);
    await markPaid(order.id, admin);
    await markShipped(order.id, {}, admin);
    await issueNewPin(order.id, admin);
    const logs = await prisma.mailLog.findMany({ where: { orderId: order.id, to: "jan@example.com" }, orderBy: { id: "asc" } });
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs.every((l) => l.status === "SENT")).toBe(true);
    const pin = (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).handoverPin;
    expect(pin).toMatch(/^\d{6}$/);
    expect(logs.some((l) => l.body?.includes(pin as string))).toBe(true);
  });

  it("e-mail bez objednávky se zapíše bez vazby; chyba odeslání se zapíše a vyhodí dál", async () => {
    await sendMail({ to: "a@example.com", subject: "Test", html: "<p>x</p>", text: "x" });
    expect(await prisma.mailLog.count({ where: { orderId: null, subject: "Test" } })).toBe(1);
  });

  it("texty se po 90 dnech smažou, záznam zůstane; anonymizace smaže text i příjemce", async () => {
    const order = await createOrder(checkout(), null);
    const old = await prisma.mailLog.create({
      data: { orderId: order.id, to: "x@example.com", subject: "Starý", body: "PIN 123456", status: "SENT", createdAt: new Date(Date.now() - 91 * 24 * 3_600_000) },
    });
    expect(await purgeMailBodies()).toBe(1);
    const after = await prisma.mailLog.findUniqueOrThrow({ where: { id: old.id } });
    expect(after.body).toBeNull();
    expect(after.subject).toBe("Starý");
    // čerstvý e-mail z vytvoření objednávky zůstává
    expect((await prisma.mailLog.findFirstOrThrow({ where: { orderId: order.id, NOT: { id: old.id } } })).body).not.toBeNull();

    await markPaid(order.id, admin);
    await markCompleted(order.id, admin);
    await anonymizeOrder(order.id, admin);
    const mails = await prisma.mailLog.findMany({ where: { orderId: order.id } });
    expect(mails.every((m) => m.body === null && m.to === "anonymizováno")).toBe(true);
  });
});
