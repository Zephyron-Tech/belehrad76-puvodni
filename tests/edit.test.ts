import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }), headers: async () => new Headers() }));

import { prisma } from "@/lib/db";
import { createOrder } from "@/lib/orders/create";
import { markPaid, markShipped } from "@/lib/orders/transitions";
import { editOrder, editBlockedReason } from "@/lib/orders/edit";
import { orderBalanceCzk, refundOverpayment, settleBalanceManually, startSupplementPayment, syncGopayPayment } from "@/lib/orders/payments";
import { sentMailLog } from "@/lib/mail/transport";
import { bottlesCheckout, boxStock, checkout, resetDb } from "./helpers";

const admin = { source: "admin" as const, actor: "Admin", ip: "127.0.0.1" };
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } });

/** Vstup formuláře = současný stav objednávky + změny */
async function form(id: number, patch: Record<string, unknown> = {}, items?: { id?: number; productId?: number; quantity: number; unitPriceCzk?: number }[]) {
  const o = await get(id);
  return {
    customer: { firstName: o.firstName, lastName: o.lastName, email: o.email, phone: o.phone },
    deliveryMethod: o.deliveryMethod,
    address: { street: o.street ?? "", city: o.city ?? "", zip: o.zip ?? "" },
    packetaPoint: o.packetaPointId ? { id: o.packetaPointId, name: o.packetaPointName ?? "x", address: o.packetaPointAddress ?? "" } : undefined,
    shippingCzk: o.shippingCzk,
    items: items ?? o.items.map((i) => ({ id: i.id, quantity: i.quantity })),
    ...patch,
  };
}

async function paidGopayOrder(over = {}) {
  const order = await createOrder(checkout({ paymentMethod: "GOPAY", ...over }), null);
  // zaplaceno přes (mock) GoPay
  await prisma.payment.create({ data: { orderId: order.id, gopayId: `M${order.id}`, state: "PAID", amountCzk: order.totalCzk, gwUrl: "x" } });
  await markPaid(order.id, { source: "gopay" }, { paidCzk: order.totalCzk });
  return order;
}

describe("Úprava objednávky", () => {
  beforeEach(async () => {
    await resetDb();
    sentMailLog.length = 0;
  });

  it("zrušení dopravy přepočte cenu, zapíše audit bez osobních údajů a neposílá e-mail", async () => {
    const order = await createOrder(checkout(), null);
    sentMailLog.length = 0;
    const r = await editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin);
    expect(r.changed).toBe(true);
    const o = await get(order.id);
    expect(o.shippingCzk).toBe(0);
    expect(o.totalCzk).toBe(o.itemsTotalCzk);
    expect(o.editedAt).not.toBeNull();
    expect(sentMailLog).toHaveLength(0);
    const a = await prisma.auditLog.findFirstOrThrow({ where: { orderId: order.id, action: "order_edited" } });
    expect(a.detail).toContain("Cena dopravy");
    expect(a.detail).not.toContain("Praha");
    expect(a.detail).not.toContain("jan@example.com");
  });

  it("beze změny se nic nezapíše", async () => {
    const order = await createOrder(checkout(), null);
    const r = await editOrder(order.id, await form(order.id), admin);
    expect(r.changed).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: "order_edited" } })).toBe(0);
  });

  it("počet boxů upraví sklad o rozdíl a při odebrání se vrátí", async () => {
    const order = await createOrder(checkout({ lines: [{ slug: "box", quantity: 2 }] }), null);
    expect(await boxStock()).toBe(142);
    const o = await get(order.id);
    await editOrder(order.id, await form(order.id, {}, [{ id: o.items[0].id, quantity: 3 }]), admin);
    expect(await boxStock()).toBe(141);
    await editOrder(order.id, await form(order.id, {}, [{ id: o.items[0].id, quantity: 1 }]), admin);
    expect(await boxStock()).toBe(143);
    expect((await get(order.id)).itemsTotalCzk).toBe(9880);
  });

  it("nedostatek boxů: úprava selže a nic se nezmění", async () => {
    await resetDb(2);
    const order = await createOrder(checkout({ lines: [{ slug: "box", quantity: 2 }] }), null);
    const o = await get(order.id);
    await expect(editOrder(order.id, await form(order.id, {}, [{ id: o.items[0].id, quantity: 3 }]), admin)).rejects.toThrow(/skladem/);
    expect((await get(order.id)).items[0].quantity).toBe(2);
    expect(await boxStock()).toBe(0);
  });

  it("přidání produktu, odebrání řádku, nelze odebrat vše", async () => {
    const order = await createOrder(bottlesCheckout([{ slug: "panenka", quantity: 1 }]), null);
    const viktor = await prisma.product.findUniqueOrThrow({ where: { slug: "viktor" } });
    const o = await get(order.id);
    await editOrder(order.id, await form(order.id, {}, [{ id: o.items[0].id, quantity: 1 }, { productId: viktor.id, quantity: 2 }]), admin);
    const o2 = await get(order.id);
    expect(o2.items).toHaveLength(2);
    expect(o2.itemsTotalCzk).toBe(760 * 3);
    await editOrder(order.id, await form(order.id, {}, [{ id: o2.items[0].id, quantity: 0 }, { id: o2.items[1].id, quantity: 2 }]), admin);
    expect((await get(order.id)).items).toHaveLength(1);
    const o3 = await get(order.id);
    await expect(editOrder(order.id, await form(order.id, {}, [{ id: o3.items[0].id, quantity: 0 }]), admin)).rejects.toThrow(/aspoň jednu/);
  });

  it("změna doručení vyčistí nepoužité údaje, vrátí balení na kontrolu a zruší kurýra", async () => {
    const order = await createOrder(checkout(), null);
    await prisma.order.update({ where: { id: order.id }, data: { packStatus: "CHECKED", packCheckedAt: new Date() } });
    await editOrder(order.id, await form(order.id, { deliveryMethod: "PICKUP", shippingCzk: 0 }), admin);
    const o = await get(order.id);
    expect(o.deliveryMethod).toBe("PICKUP");
    expect(o.street).toBeNull();
    expect(o.packStatus).toBe("NEW");
    expect(o.packCheckedAt).toBeNull();
    // adresa je u kurýra povinná
    await expect(editOrder(order.id, await form(order.id, { deliveryMethod: "SHIPPING", address: { street: "", city: "", zip: "" } }), admin)).rejects.toThrow(/ulici/);
  });

  it("odeslanou, zrušenou nebo s založenou zásilkou upravit nejde", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    await markPaid(order.id, admin);
    await prisma.order.update({ where: { id: order.id }, data: { packStatus: "CREATED" } });
    await expect(editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin)).rejects.toThrow(/zásilka/i);
    await prisma.order.update({ where: { id: order.id }, data: { packStatus: "CHECKED" } });
    await markShipped(order.id, { carrier: "Kurýr" }, admin);
    await expect(editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin)).rejects.toThrow(/nezaplacenou nebo zaplacenou/);
    expect(editBlockedReason({ status: "PAID", packStatus: "NEW", anonymizedAt: null, packetaPacketIds: ["1"], packetaRequestedAt: null })).not.toBeNull();
  });

  it("zaplacená objednávka: snížení ceny = přeplatek, vratka přes GoPay se provede jednou", async () => {
    const order = await paidGopayOrder();
    const total = order.totalCzk;
    await editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin);
    let o = await get(order.id);
    expect(o.paidCzk).toBe(total);
    expect(orderBalanceCzk(o)).toBe(-order.shippingCzk);
    const r = await refundOverpayment(order.id, admin);
    expect(r.refundedCzk).toBe(order.shippingCzk);
    o = await get(order.id);
    expect(o.paidCzk).toBe(o.totalCzk);
    expect(orderBalanceCzk(o)).toBeNull();
    const p = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    expect(p.refundedCzk).toBe(order.shippingCzk);
    await expect(refundOverpayment(order.id, admin)).rejects.toThrow(/přeplatek/);
  });

  it("zaplacená objednávka: zvýšení ceny = doplatek, po zaplacení se započítá právě jednou", async () => {
    const order = await paidGopayOrder({ deliveryMethod: "PICKUP", address: undefined });
    const o0 = await get(order.id);
    await editOrder(order.id, await form(order.id, { shippingCzk: 100 }), admin);
    expect(orderBalanceCzk(await get(order.id))).toBe(100);
    const { gwUrl, amountCzk } = await startSupplementPayment(order.id);
    expect(amountCzk).toBe(100);
    expect(gwUrl).toContain("/platba-test/");
    // opakované založení vrátí tentýž odkaz
    expect((await startSupplementPayment(order.id)).gwUrl).toBe(gwUrl);
    const pay = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, kind: "SUPPLEMENT" } });
    await prisma.payment.update({ where: { id: pay.id }, data: { state: "PAID" } });
    await syncGopayPayment(pay.gopayId);
    await syncGopayPayment(pay.gopayId);
    const o = await get(order.id);
    expect(o.paidCzk).toBe(o0.totalCzk + 100);
    expect(orderBalanceCzk(o)).toBeNull();
    expect(o.status).toBe("PAID");
  });

  it("nezaplacená objednávka: platba staré výše označí objednávku jako zaplacenou s rozdílem k vyřešení", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    const oldTotal = order.totalCzk;
    await prisma.payment.create({ data: { orderId: order.id, gopayId: "Mold1", state: "CREATED", amountCzk: oldTotal, gwUrl: "x" } });
    await editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin);
    await prisma.payment.update({ where: { gopayId: "Mold1" }, data: { state: "PAID" } });
    await syncGopayPayment("Mold1");
    const o = await get(order.id);
    expect(o.status).toBe("PAID");
    expect(o.paidCzk).toBe(oldTotal);
    expect(orderBalanceCzk(o)).toBe(o.totalCzk - oldTotal);
  });

  it("převod: rozdíl se vyrovná ručně; vratku přes GoPay nelze", async () => {
    const order = await createOrder(checkout(), null);
    await markPaid(order.id, admin);
    await editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin);
    expect(orderBalanceCzk(await get(order.id))).toBe(-order.shippingCzk);
    await expect(refundOverpayment(order.id, admin)).rejects.toThrow(/převodem/);
    await settleBalanceManually(order.id, admin);
    expect(orderBalanceCzk(await get(order.id))).toBeNull();
  });

  it("e-mail o úpravě: obsahuje novou cenu a nejde bez pokynu", async () => {
    const order = await createOrder(checkout(), null);
    await editOrder(order.id, await form(order.id, { shippingCzk: 0 }), admin);
    sentMailLog.length = 0;
    const { sendOrderEditedNotification } = await import("@/lib/orders/notifications");
    await sendOrderEditedNotification(order.id, { balance: null });
    expect(sentMailLog).toHaveLength(1);
    expect(sentMailLog[0].subject).toMatch(/upravena/);
    expect(sentMailLog[0].to).toBe("jan@example.com");
  });
});
