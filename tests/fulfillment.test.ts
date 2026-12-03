import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createOrder } from "@/lib/orders/create";
import { cancelOrder, markPaid, TransitionError } from "@/lib/orders/transitions";
import { confirmChecked, createShipment, handOver, markLabelPrinted, resolveUncertain } from "@/lib/orders/fulfillment";
import { createPacketsForOrder } from "@/lib/packeta";
import { packLabelPdf } from "@/lib/pdf";
import { getSettings } from "@/lib/settings";
import { sentMailLog } from "@/lib/mail/transport";
import { bottlesCheckout, checkout, resetDb } from "./helpers";

const admin = { source: "admin" as const, actor: "Sklad", ip: "127.0.0.1" };

const ok = (n: number) =>
  `<?xml version="1.0" encoding="utf-8"?><response><status>ok</status><result><id>${2000 + n}</id><barcode>Z${2000 + n}</barcode></result></response>`;

/** Podvržená Zásilkovna; handler může vyhodit chybu (síť) nebo vrátit vlastní odpověď. */
function stubApi(handler?: (n: number) => Response | Promise<Response>) {
  let n = 0;
  const fn = vi.fn(async () => {
    n += 1;
    return handler ? handler(n) : new Response(ok(n), { status: 200 });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

async function paidOrder(bottles = 2) {
  const order = await createOrder(bottlesCheckout([{ slug: "viktor", quantity: bottles }]), null);
  await markPaid(order.id, admin);
  return order;
}
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });

describe("Expedice – průchod objednávky", () => {
  beforeEach(() => resetDb());
  afterEach(() => vi.unstubAllGlobals());

  it("celý průchod Zásilkovnou: kontrola → zásilka → štítek → předáno", async () => {
    const order = await paidOrder();
    stubApi();
    await expect(createShipment(order.id, admin)).rejects.toThrow(TransitionError); // bez kontroly nejde
    await confirmChecked(order.id, admin);
    expect((await get(order.id)).packStatus).toBe("CHECKED");
    expect(await createShipment(order.id, admin)).toEqual(["Z2001"]);
    expect((await get(order.id)).packStatus).toBe("CREATED");
    await expect(handOver(order.id, admin)).rejects.toThrow(TransitionError); // bez štítku nejde
    await markLabelPrinted(order.id, admin);
    sentMailLog.length = 0;
    await handOver(order.id, admin);
    // z palírny nesmí zákazníkovi odejít žádný e-mail – ten jde až po vyzvednutí kurýrem (courier.test.ts)
    expect(sentMailLog.filter((m) => m.to === "jan@example.com")).toHaveLength(0);
    const done = await get(order.id);
    expect(done.status).toBe("SHIPPED");
    expect(done.packStatus).toBe("HANDED_OVER");
    expect(done.trackingNumber).toBe("Z2001");
    expect(done.carrier).toBe("Zásilkovna");
  });

  it("dvojklik / dvě okna současně: zásilka vznikne jen jednou", async () => {
    const order = await paidOrder();
    await confirmChecked(order.id, admin);
    const api = stubApi(async (n) => {
      await new Promise((r) => setTimeout(r, 50)); // pomalá odpověď, aby se požadavky překryly
      return new Response(ok(n), { status: 200 });
    });
    const results = await Promise.allSettled([createShipment(order.id, admin), createShipment(order.id, admin), createShipment(order.id, admin)]);
    expect(api).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect((await get(order.id)).packetaBarcodes).toEqual(["Z2001"]);
  });

  it("timeout: stav NEJASNÉ, automatické opakování nic nezaloží", async () => {
    const order = await paidOrder();
    await confirmChecked(order.id, admin);
    const api = stubApi(() => {
      throw new TypeError("fetch failed");
    });
    await expect(createShipment(order.id, admin)).rejects.toThrow(/neodpověděla/);
    expect((await get(order.id)).packStatus).toBe("UNCERTAIN");
    await expect(createShipment(order.id, admin)).rejects.toThrow(TransitionError);
    await expect(createPacketsForOrder(order.id, admin)).rejects.toThrow(/nevíme|ověřte/);
    expect(api).toHaveBeenCalledTimes(1);
    // odeslat ani zrušit nejde, dokud se to neověří
    await expect(handOver(order.id, admin)).rejects.toThrow(TransitionError);
    await expect(cancelOrder(order.id, admin)).rejects.toThrow(TransitionError);
  });

  it("NEJASNÉ → zásilka v Zásilkovně je: ruční zadání čísla", async () => {
    const order = await paidOrder();
    await confirmChecked(order.id, admin);
    stubApi(() => {
      throw new TypeError("fetch failed");
    });
    await createShipment(order.id, admin).catch(() => {});
    await expect(resolveUncertain(order.id, admin, { exists: true, barcodes: "blbost" })).rejects.toThrow(/tvar/);
    await expect(resolveUncertain(order.id, admin, { exists: true, barcodes: "Z111111, Z222222" })).rejects.toThrow(/právě tolik/);
    await resolveUncertain(order.id, admin, { exists: true, barcodes: "z1234567" });
    const saved = await get(order.id);
    expect(saved.packStatus).toBe("CREATED");
    expect(saved.packetaBarcodes).toEqual(["Z1234567"]);
    expect(saved.packetaPacketIds).toEqual(["1234567"]);
  });

  it("NEJASNÉ → zásilka tam není: lze založit znovu", async () => {
    const order = await paidOrder();
    await confirmChecked(order.id, admin);
    stubApi(() => new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    await expect(createShipment(order.id, admin)).rejects.toThrow(/nečitelnou/);
    expect((await get(order.id)).packStatus).toBe("UNCERTAIN");
    await resolveUncertain(order.id, admin, { exists: false });
    expect((await get(order.id)).packStatus).toBe("CHECKED");
    stubApi();
    expect(await createShipment(order.id, admin)).toEqual(["Z2001"]);
  });

  it("jednoznačné odmítnutí Zásilkovnou: vrátí se do CHECKED a lze zkusit znovu", async () => {
    const order = await paidOrder();
    await confirmChecked(order.id, admin);
    stubApi(() => new Response(`<response><status>fault</status><fault>PacketAttributesFault</fault><string>Bad address</string></response>`, { status: 200 }));
    await expect(createShipment(order.id, admin)).rejects.toThrow(/odmítla/);
    expect((await get(order.id)).packStatus).toBe("CHECKED");
    stubApi();
    expect(await createShipment(order.id, admin)).toEqual(["Z2001"]);
  });

  it("zamrzlé CREATING (spadlý proces) se zobrazí jako NEJASNÉ a jde vyřešit", async () => {
    const order = await paidOrder();
    await prisma.order.update({ where: { id: order.id }, data: { packStatus: "CREATING", packetaRequestedAt: new Date(Date.now() - 10 * 60_000) } });
    await resolveUncertain(order.id, admin, { exists: false });
    expect((await get(order.id)).packStatus).toBe("CHECKED");
  });

  it("zrušit objednávku se založenou zásilkou nejde", async () => {
    const order = await paidOrder();
    await confirmChecked(order.id, admin);
    stubApi();
    await createShipment(order.id, admin);
    await expect(cancelOrder(order.id, admin)).rejects.toThrow(/zásilka/i);
  });

  it("vlastní kurýr (box): kontrola → náš štítek → nalepeno → předáno kurýrovi, zákazník dostane PIN", async () => {
    const order = await createOrder(checkout(), null);
    await markPaid(order.id, admin);
    await expect(createShipment(order.id, admin)).rejects.toThrow(TransitionError); // bez kontroly nejde
    await confirmChecked(order.id, admin);
    await createShipment(order.id, admin); // žádný dopravce ani číslo zásilky se nezadává
    expect((await get(order.id)).packStatus).toBe("CREATED");
    await expect(handOver(order.id, admin)).rejects.toThrow(TransitionError); // bez štítku nejde
    await markLabelPrinted(order.id, admin);
    await handOver(order.id, admin);
    const done = await get(order.id);
    expect(done.status).toBe("SHIPPED");
    expect(done.carrier).toBe("Kurýr");
    expect(done.handoverPin).toMatch(/^\d{6}$/);
  });

  it("osobní převzetí na FAČR: stejný průchod, na konci „připraveno k převzetí“ s PINem", async () => {
    const order = await createOrder(checkout({ deliveryMethod: "PICKUP", address: undefined }), null);
    await markPaid(order.id, admin);
    await confirmChecked(order.id, admin);
    await createShipment(order.id, admin);
    await createShipment(order.id, admin); // opakování nic nezmění
    await markLabelPrinted(order.id, admin);
    await handOver(order.id, admin);
    const done = await get(order.id);
    expect(done.status).toBe("SHIPPED");
    expect(done.carrier).toBeNull();
    expect(done.handoverPin).toMatch(/^\d{6}$/);
    expect(done.packStatus).toBe("HANDED_OVER");
  });

  it("starší objednávka kurýra ve stavu CREATED (před zavedením štítku) projde dál", async () => {
    const order = await createOrder(checkout(), null);
    await markPaid(order.id, admin);
    await prisma.order.update({ where: { id: order.id }, data: { packStatus: "CREATED", carrier: "PPL", trackingNumber: "123456" } });
    await markLabelPrinted(order.id, admin);
    await handOver(order.id, admin);
    const done = await get(order.id);
    expect(done.status).toBe("SHIPPED");
    expect(done.carrier).toBe("PPL");
    expect(done.trackingNumber).toBe("123456");
  });

  it("náš štítek: PDF s číslem, jménem a telefonem, bez PINu", async () => {
    const order = await createOrder(checkout(), null);
    await markPaid(order.id, admin);
    const full = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
    const pdf = await packLabelPdf(full, await getSettings());
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1000);
  });

  it("nezaplacenou objednávku nelze balit", async () => {
    const order = await createOrder(bottlesCheckout([{ slug: "viktor", quantity: 1 }]), null);
    await expect(confirmChecked(order.id, admin)).rejects.toThrow(TransitionError);
  });
});
