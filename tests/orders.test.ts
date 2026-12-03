import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createOrder, CheckoutError } from "@/lib/orders/create";
import { cancelOrder, changeStatus, markCompleted, markPaid, markShipped, TransitionError } from "@/lib/orders/transitions";
import { cancelledMail } from "@/lib/mail/templates";
import { getSettings } from "@/lib/settings";
import { expireStaleOrders, retryPaidNotifications } from "@/lib/orders/expire";
import { AppError, PaymentError, userMessage } from "@/lib/errors";
import { startGopayPayment, syncGopayPayment } from "@/lib/orders/payments";
import { eveningCsv } from "@/lib/exports";
import { pickUpParcel, takeParcel } from "@/lib/orders/courier";
import { sentMailLog } from "@/lib/mail/transport";
import { bottlesCheckout, boxStock, checkout, resetDb, setSetting } from "./helpers";

const admin = { source: "admin" as const, actor: "JN", ip: "127.0.0.1" };

describe("objednávky a sklad", () => {
  beforeEach(() => resetDb());

  it("objednávka zarezervuje box, spočítá dopravu a pošle e-mail s QR platbou", async () => {
    const order = await createOrder(
      checkout({
        lines: [
          { slug: "box", quantity: 1 },
          { slug: "panenka", quantity: 2 },
        ],
      }),
      "1.2.3.4",
    );
    expect(order.status).toBe("PENDING");
    expect(order.number).toMatch(/^26\d{5}$/);
    expect(order.itemsTotalCzk).toBe(9880 + 2 * 760);
    expect(order.shippingCzk).toBe(490);
    expect(order.totalCzk).toBe(9880 + 1520 + 490);
    expect(order.stockReserved).toBe(true);
    expect(await boxStock()).toBe(143);

    // zákazníkovi „objednávka přijata“ s QR, ověřovateli ověřovací e-mail (SPECIFIKACE 5b)
    const customerMails = sentMailLog.filter((m) => m.to === "jan@example.com");
    expect(customerMails).toHaveLength(1);
    expect(customerMails[0].subject).toContain(order.number);
    expect(customerMails[0].attachments).toContain("qr-platba.png");
    expect(sentMailLog.filter((m) => m.subject.includes("Ověřte platbu"))).toHaveLength(1);
  });

  it("jen kusovky: sklad boxů se nemění, doprava Zásilkovnou, osobní převzetí zdarma", async () => {
    const shipped = await createOrder(bottlesCheckout([{ slug: "viktor", quantity: 3 }]), null);
    expect(shipped.shippingCzk).toBe(140); // 3 lahve, Zásilkovna na výdejní místo
    expect(shipped.deliveryMethod).toBe("PACKETA");
    expect(shipped.packetaPointId).toBe("12345");
    expect(shipped.street).toBeNull();
    expect(shipped.stockReserved).toBe(false);

    const pickup = await createOrder(
      checkout({ lines: [{ slug: "viktor", quantity: 3 }], deliveryMethod: "PICKUP", address: undefined }),
      null,
    );
    expect(pickup.shippingCzk).toBe(0);
    expect(pickup.street).toBeNull();
    expect(await boxStock()).toBe(144);
  });

  it("doprava podle košíku: kusovky jen Zásilkovnou, box jen kurýrem, výdejní místo povinné", async () => {
    await expect(createOrder(checkout({ lines: [{ slug: "viktor", quantity: 1 }] }), null)).rejects.toThrow("Zásilkovnou");
    await expect(
      createOrder(bottlesCheckout([{ slug: "box", quantity: 1 }]), null),
    ).rejects.toThrow("kurýrem");
    await expect(
      createOrder(bottlesCheckout([{ slug: "viktor", quantity: 1 }], { packetaPoint: undefined }), null),
    ).rejects.toMatchObject({ fieldErrors: { packetaPoint: "Vyberte výdejní místo Zásilkovny." } });
  });

  it("vypnutý převod: objednávku převodem nelze vytvořit, bránou ano", async () => {
    await setSetting("payment.bank_transfer", "false");
    await expect(createOrder(checkout({ paymentMethod: "BANK_TRANSFER" }), null)).rejects.toThrow("Platba převodem není k dispozici");
    await expect(createOrder(checkout({ paymentMethod: "GOPAY" }), null)).resolves.toBeTruthy();
  });

  it("pojistka čísla účtu: s cizím účtem v databázi nejde objednat převodem", async () => {
    await setSetting("bank.account", "19-2000145399/0800");
    await expect(createOrder(checkout({ paymentMethod: "BANK_TRANSFER" }), null)).rejects.toThrow("Platba převodem je momentálně nedostupná");
  });

  it("vypnutá platební brána: objednávku přes GoPay nelze vytvořit, převodem ano", async () => {
    await setSetting("payment.gopay", "false");
    await expect(createOrder(checkout({ paymentMethod: "GOPAY" }), null)).rejects.toThrow("Platba přes platební bránu není k dispozici");
    await expect(createOrder(checkout({ paymentMethod: "BANK_TRANSFER" }), null)).resolves.toBeTruthy();
  });

  it("losování o vstup na večer jen u objednávky s boxem", async () => {
    const bottles = await createOrder(bottlesCheckout([{ slug: "viktor", quantity: 2 }], { eveningInterest: true }), null);
    expect(bottles.eveningInterest).toBe(false);
    const withBox = await createOrder(checkout({ eveningInterest: true }), null);
    expect(withBox.eveningInterest).toBe(true);
  });

  it("poslední box nelze prodat dvakrát ani při souběžných objednávkách", async () => {
    await resetDb(1);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        createOrder(checkout({ customer: { firstName: "A", lastName: `B${i}`, email: `a${i}@example.com`, phone: "777123456" } }), null),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(4);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(CheckoutError);
    expect(await boxStock()).toBe(0);
  });

  it("z jedné IP nejde nezaplacenými objednávkami zablokovat sklad boxů", async () => {
    await setSetting("order.max_boxes", "3");
    const first = await createOrder(checkout({ lines: [{ slug: "box", quantity: 3 }] }), "9.9.9.9");
    await expect(createOrder(checkout(), "9.9.9.9")).rejects.toThrow("čekají na zaplacení");
    // jiná adresa a objednávka bez boxu projdou
    await expect(createOrder(checkout(), "8.8.8.8")).resolves.toBeTruthy();
    await expect(createOrder(bottlesCheckout([{ slug: "viktor", quantity: 1 }]), "9.9.9.9")).resolves.toBeTruthy();
    // po zaplacení první objednávky už z té adresy nic nečeká
    await markPaid(first.id, admin);
    await expect(createOrder(checkout(), "9.9.9.9")).resolves.toBeTruthy();
  });

  it("validace: chybí souhlasy nebo adresa", async () => {
    await expect(
      createOrder({ ...checkout(), consents: { terms: true, age: false, privacy: true, marketing: false } }, null),
    ).rejects.toMatchObject({ fieldErrors: { "consents.age": expect.any(String) } });
    await expect(createOrder(checkout({ address: { street: "", city: "Praha", zip: "1" } }), null)).rejects.toMatchObject({
      fieldErrors: { "address.street": expect.any(String), "address.zip": expect.any(String) },
    });
  });

  it("prodej lze vypnout v nastavení", async () => {
    await setSetting("sales.open", "false");
    await expect(createOrder(checkout(), null)).rejects.toThrow("Prodej momentálně není spuštěn");
  });

  it("platba převodem: ruční označení jako zaplacená je idempotentní a e-maily jdou jednou", async () => {
    const order = await createOrder(checkout({ eveningInterest: true }), null);
    sentMailLog.length = 0;

    const first = await markPaid(order.id, admin);
    const second = await markPaid(order.id, admin);
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);

    const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.status).toBe("PAID");
    expect(paid.paymentConfirmationSentAt).not.toBeNull();
    expect(await boxStock()).toBe(143); // odečteno jen jednou

    const customerMails = sentMailLog.filter((m) => m.to === "jan@example.com");
    expect(customerMails).toHaveLength(1);
    expect(customerMails[0].attachments).toContain(`potvrzeni-platby-${order.number}.pdf`);
    expect(sentMailLog.filter((m) => m.to === "objednavky@belehrad76.cz")).toHaveLength(1);

    const log = await prisma.auditLog.findMany({ where: { orderId: order.id, action: "status_change" } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ fromStatus: "PENDING", toStatus: "PAID", source: "admin", actor: "JN", ip: "127.0.0.1" });
  });

  it("odeslání kurýrem: zákazník nedostane nic, dokud kurýr zásilku nevyzvedne v palírně; pak e-mail s PINem a lhůtou", async () => {
    const order = await createOrder(checkout(), null);
    await markPaid(order.id, admin);
    sentMailLog.length = 0;

    await expect(markShipped(order.id, { carrier: "" }, admin)).rejects.toBeInstanceOf(TransitionError);
    await markShipped(order.id, { carrier: "PPL", trackingNumber: "123456789" }, admin);
    await markShipped(order.id, { carrier: "PPL", trackingNumber: "123456789" }, admin);
    expect(sentMailLog).toHaveLength(0);

    const courier = await prisma.adminUser.create({ data: { email: "k@kuryr.local", passwordHash: "x", totpSecret: "x", role: "COURIER", displayName: "K" } });
    await takeParcel(order.id, courier.id, admin);
    expect(sentMailLog).toHaveLength(0); // přiřazení samo e-mail nespouští, jen fyzické vyzvednutí
    await pickUpParcel(order.id, courier.id, admin);
    await pickUpParcel(order.id, courier.id, admin).catch(() => {});
    expect(sentMailLog).toHaveLength(1);
    expect(sentMailLog[0].subject).toContain("doručeno během dvou dnů");
    expect(sentMailLog[0].text).toContain("PIN PRO PŘEVZETÍ");

    await markCompleted(order.id, admin);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("COMPLETED");
  });

  it("osobní převzetí (FAČR): bez vyzvednutí se nic neposílá, po vyzvednutí e-mail s PINem", async () => {
    const order = await createOrder(checkout({ deliveryMethod: "PICKUP", address: undefined }), null);
    await markPaid(order.id, admin);
    sentMailLog.length = 0;
    await markShipped(order.id, {}, admin);
    expect(sentMailLog).toHaveLength(0);
    const courier = await prisma.adminUser.create({ data: { email: "n@kuryr.local", passwordHash: "x", totpSecret: "x", role: "COURIER", displayName: "N" } });
    await takeParcel(order.id, courier.id, admin);
    expect(sentMailLog).toHaveLength(0);
    await pickUpParcel(order.id, courier.id, admin);
    expect(sentMailLog[0].subject).toContain("doručeno během dvou dnů");
  });

  it("zrušení vrátí box na sklad", async () => {
    const order = await createOrder(checkout({ lines: [{ slug: "box", quantity: 2 }] }), null);
    expect(await boxStock()).toBe(142);
    await cancelOrder(order.id, admin);
    expect(await boxStock()).toBe(144);
    await cancelOrder(order.id, admin); // idempotentní
    expect(await boxStock()).toBe(144);
  });

  it("potvrzení přijetí objednávky (po zaplacení) má v příloze obchodní podmínky v PDF", async () => {
    await prisma.page.create({
      data: {
        slug: "obchodni-podminky",
        title: "Obchodní podmínky",
        body: ["## 1. Prodávající", "{{seller.name}}, IČO {{seller.ico}}"].join("\n\n"),
        published: true,
      },
    });
    const order = await createOrder(checkout(), null);
    sentMailLog.length = 0;
    await markPaid(order.id, admin);
    const confirmation = sentMailLog.find((m) => m.to === "jan@example.com");
    expect(confirmation?.attachments).toEqual([`potvrzeni-platby-${order.number}.pdf`, "obchodni-podminky.pdf"]);
  });

  it("zrušení z administrace: e-mail zákazníkovi jen se zaškrtnutím, jednou; u zaplacené s vrácením peněz", async () => {
    const quiet = await createOrder(checkout(), null);
    sentMailLog.length = 0;
    await changeStatus(quiet.id, "CANCELLED", admin, undefined, { notifyCustomer: false });
    expect(sentMailLog).toHaveLength(0);

    const paid = await createOrder(checkout({ customer: { firstName: "P", lastName: "Q", email: "p@example.com", phone: "777123456" } }), null);
    await markPaid(paid.id, admin);
    sentMailLog.length = 0;
    await changeStatus(paid.id, "CANCELLED", admin, undefined, { notifyCustomer: true });
    await changeStatus(paid.id, "CANCELLED", admin, undefined, { notifyCustomer: true }); // už zrušená – nic
    const mails = sentMailLog.filter((m) => m.to === "p@example.com");
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toContain("byla zrušena");

    const full = await prisma.order.findUniqueOrThrow({ where: { id: paid.id }, include: { items: true } });
    expect(full.verifyToken).toBeNull();
    expect(cancelledMail(full, await getSettings(), { wasPaid: true }).text).toContain("vrátíme");
    expect(cancelledMail(full, await getSettings(), { wasPaid: false }).text).toContain("ozvěte se nám");
  });

  it("nezaplacená GoPay objednávka se po hodině převede na převod / QR: zákazník platební údaje, ověřovatel e-mail", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    expect(await boxStock()).toBe(143);
    expect(await expireStaleOrders(new Date(Date.now() + 59 * 60_000))).toBe(0);
    sentMailLog.length = 0;
    expect(await expireStaleOrders(new Date(Date.now() + 61 * 60_000))).toBe(1);

    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.status).toBe("PENDING");
    expect(after.paymentMethod).toBe("BANK_TRANSFER");
    expect(after.verifyState).toBe("WAITING");
    expect(after.reservedUntil).toBeNull();
    expect(await boxStock()).toBe(143); // box zůstává rezervovaný

    const customer = sentMailLog.filter((m) => m.to === "jan@example.com");
    expect(customer).toHaveLength(1);
    expect(customer[0].subject).toContain("zatím není zaplacena");
    expect(customer[0].attachments).toContain("qr-platba.png");
    expect(sentMailLog.filter((m) => m.subject.includes("Ověřte platbu"))).toHaveLength(1);
    // podruhé se nic neposílá
    expect(await expireStaleOrders(new Date(Date.now() + 120 * 60_000))).toBe(0);
  });

  it("pozdě došlý převod: zrušenou objednávku lze označit jako zaplacenou, box se znovu odečte", async () => {
    // převody se automaticky neruší (SPECIFIKACE 5b) – zruší je admin
    const order = await createOrder(checkout(), null);
    await cancelOrder(order.id, admin);
    expect(await boxStock()).toBe(144);
    await markPaid(order.id, admin);
    expect(await boxStock()).toBe(143);
  });

  it("pozdě došlý převod bez boxu skladem: admin dostane chybu, stav se nezmění", async () => {
    await resetDb(1);
    const late = await createOrder(checkout(), null);
    await cancelOrder(late.id, admin);
    await createOrder(checkout({ customer: { firstName: "B", lastName: "C", email: "b@example.com", phone: "777123456" } }), null);
    await expect(markPaid(late.id, admin)).rejects.toBeInstanceOf(TransitionError);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: late.id } })).status).toBe("CANCELLED");
  });
});

describe("GoPay (simulace)", () => {
  beforeEach(() => resetDb());

  it("zaplacení přes bránu: opakovaná notifikace nic nezdvojí", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    const gwUrl = await startGopayPayment(order.id);
    expect(gwUrl).toContain("/platba-test/");
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });

    expect(await syncGopayPayment(payment.gopayId)).toBe("CREATED");
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING");

    await prisma.payment.update({ where: { id: payment.id }, data: { state: "PAID" } });
    sentMailLog.length = 0;
    await syncGopayPayment(payment.gopayId);
    await syncGopayPayment(payment.gopayId);

    const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.status).toBe("PAID");
    expect(sentMailLog.filter((m) => m.to === "jan@example.com")).toHaveLength(1);
    expect(await boxStock()).toBe(143);
  });

  it("zrušená platba nechá objednávku čekat; po hodině se ověří a převede na převod / QR", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    await startGopayPayment(order.id);
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    await prisma.payment.update({ where: { id: payment.id }, data: { state: "CANCELED" } });
    await syncGopayPayment(payment.gopayId);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING");

    await expireStaleOrders(new Date(Date.now() + 61 * 60_000));
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.status).toBe("PENDING");
    expect(after.paymentMethod).toBe("BANK_TRANSFER");
    expect(await boxStock()).toBe(143);
  });

  it("pozdě dokončená platba v GoPay po převodu na QR objednávku zaplatí", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    await startGopayPayment(order.id);
    await expireStaleOrders(new Date(Date.now() + 61 * 60_000));
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paymentMethod).toBe("BANK_TRANSFER");

    await prisma.payment.updateMany({ where: { orderId: order.id }, data: { state: "PAID" } });
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    await syncGopayPayment(payment.gopayId);
    const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.status).toBe("PAID");
    expect(paid.verifyState).toBeNull();
  });

  it("platba dokončená těsně před vypršením se při expiraci ověří a objednávka se nezruší", async () => {
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    await startGopayPayment(order.id);
    await prisma.payment.updateMany({ where: { orderId: order.id }, data: { state: "PAID" } });
    const switched = await expireStaleOrders(new Date(Date.now() + 61 * 60_000));
    expect(switched).toBe(0);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PAID");
  });

  it("GoPay zaplaceno po vypršení a box mezitím prodán: objednávka je zaplacená, provozovatel dostane varování", async () => {
    await resetDb(1);
    const order = await createOrder(checkout({ paymentMethod: "GOPAY" }), null);
    await startGopayPayment(order.id);
    await cancelOrder(order.id, { source: "system" }, "test");
    await createOrder(checkout({ customer: { firstName: "B", lastName: "C", email: "b@example.com", phone: "777123456" } }), null);
    sentMailLog.length = 0;

    await prisma.payment.updateMany({ where: { orderId: order.id }, data: { state: "PAID" } });
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    await syncGopayPayment(payment.gopayId);

    const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.status).toBe("PAID");
    expect(paid.stockReserved).toBe(false);
    expect(await boxStock()).toBe(0);
    const audit = await prisma.auditLog.findFirst({ where: { orderId: order.id, toStatus: "PAID" } });
    expect(audit?.detail).toContain("přeprodej");
  });
});

describe("export zájemců o večer", () => {
  beforeEach(() => resetDb());

  it("obsahuje jen zaplacené objednávky se zájmem o večer", async () => {
    const paidInterested = await createOrder(checkout({ eveningInterest: true }), null);
    await createOrder(
      checkout({ eveningInterest: true, customer: { firstName: "Ne", lastName: "Zaplatil", email: "x@example.com", phone: "777123456" } }),
      null,
    );
    const paidNotInterested = await createOrder(
      checkout({ customer: { firstName: "Bez", lastName: "Zájmu", email: "y@example.com", phone: "777123456" } }),
      null,
    );
    await markPaid(paidInterested.id, admin);
    await markPaid(paidNotInterested.id, admin);

    const { csv, count } = await eveningCsv();
    expect(count).toBe(1);
    expect(csv).toContain(paidInterested.email);
    expect(csv).not.toContain("Doprovod");
    expect(csv).toContain(paidInterested.number);
    expect(csv).not.toContain("Zaplatil");
    expect(csv).not.toContain("Zájmu");
  });
});

describe("dorovnání e-mailů po zaplacení", () => {
  beforeEach(() => resetDb());

  it("neodeslané potvrzení platby se pošle znovu, jen jednou", async () => {
    const order = await createOrder(checkout(), null);
    await markPaid(order.id, admin);
    // simulace výpadku SMTP: potvrzení se „neodeslalo“
    await prisma.order.update({ where: { id: order.id }, data: { paymentConfirmationSentAt: null } });
    sentMailLog.length = 0;

    expect(await retryPaidNotifications()).toBe(1);
    expect(sentMailLog.filter((m) => m.to === "jan@example.com" && m.subject.includes("přijata"))).toHaveLength(1);
    expect(sentMailLog[0].attachments.some((a) => a.endsWith(".pdf"))).toBe(true);

    sentMailLog.length = 0;
    expect(await retryPaidNotifications()).toBe(0);
    expect(sentMailLog).toHaveLength(0);
  });
});

describe("chyby pro uživatele", () => {
  beforeEach(() => resetDb());

  it("CheckoutError, TransitionError i PaymentError dědí z AppError", async () => {
    await expect(createOrder({}, null)).rejects.toBeInstanceOf(AppError);
    const order = await createOrder(checkout({ paymentMethod: "BANK_TRANSFER" }), null);
    const err = await startGopayPayment(order.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentError);
    expect(err).toBeInstanceOf(AppError);
    expect(userMessage(err, "obecná")).toBe("Objednávka se neplatí přes platební bránu.");
  });

  it("technické chyby se uživateli neukazují", () => {
    expect(userMessage(new Error("Invalid `prisma.order.findUnique()` invocation"), "Obecná hláška.")).toBe("Obecná hláška.");
  });
});

