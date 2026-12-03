import { prisma } from "../db";
import { env } from "../env";
import { getSettings, type Settings } from "../settings";
import { sendMail } from "../mail/transport";
import { orderEditedMail, courierAssignedMail, handoverPinMail, cancelledMail, orderReceivedMail, ownerPaidMail, paymentConfirmedMail, shippedMail } from "../mail/templates";
import { legalPagePdf, paymentConfirmationPdf } from "../pdf";
import { qrPng, transferInstructions } from "../bank";
import { sendMetaPurchase } from "../meta-capi";

type ClaimField = "paymentConfirmationSentAt" | "ownerNotifiedAt" | "shippedMailSentAt" | "capiSentAt";

/**
 * Jednorázové odeslání: nastaví časové razítko jen pokud ještě není nastavené.
 * Když odeslání selže, razítko se vrátí, aby šlo akci zopakovat.
 */
async function once(orderId: number, field: ClaimField, action: () => Promise<unknown>) {
  const claimed = await prisma.order.updateMany({
    where: { id: orderId, [field]: null },
    data: { [field]: new Date() },
  });
  if (claimed.count !== 1) return false;
  try {
    await action();
    return true;
  } catch (err) {
    await prisma.order.update({ where: { id: orderId }, data: { [field]: null } });
    throw err;
  }
}

/** Kam jdou odpovědi na všechny e-maily z e-shopu (zákazníci, provozovatel, ověřovatelé): mail.reply_to (může být víc adres oddělených čárkou), jinak contact.email. */
export function customerReplyTo(settings: Settings) {
  return settings.str("mail.reply_to").trim() || settings.str("contact.email") || undefined;
}

function orderLink(token: string) {
  return `${env.appUrl}/objednavka/${token}`;
}

export async function sendOrderReceived(orderId: number) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const settings = await getSettings();

  let transfer;
  const attachments = [];
  if (order.paymentMethod === "BANK_TRANSFER") {
    transfer = transferInstructions(settings.str("bank.account"), order.totalCzk, order.number, settings.str("seller.name"));
    if (settings.bool("payment.bank_transfer")) {
      attachments.push({ filename: "qr-platba.png", content: await qrPng(transfer.spd), cid: "qr-platba" });
    }
  }

  const mail = orderReceivedMail(order, settings, {
    orderUrl: orderLink(order.publicToken),
    transfer,
    qrCid: attachments.length > 0 ? "qr-platba" : undefined,
  });
  await sendMail({ orderId: order.id, to: order.email, ...mail, attachments, replyTo: customerReplyTo(settings) });
}

/** Po zaplacení: potvrzení s PDF zákazníkovi, upozornění provozovateli, Meta CAPI. */
export async function sendPaidNotifications(orderId: number, opts: { oversold?: boolean } = {}) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const settings = await getSettings();
  const errors: unknown[] = [];

  await once(orderId, "paymentConfirmationSentAt", async () => {
    const pdf = await paymentConfirmationPdf(order, settings);
    // Obchodní podmínky v uchovatelné podobě (OP čl. 2 a 8) – pokud stránka existuje
    const terms = await prisma.page.findUnique({ where: { slug: "obchodni-podminky" } });
    const termsPdf = terms ? await legalPagePdf(terms.title, terms.body, settings) : null;
    const mail = paymentConfirmedMail(order, settings, { orderUrl: orderLink(order.publicToken) });
    await sendMail({
      orderId: order.id,
      to: order.email,
      ...mail,
      replyTo: customerReplyTo(settings),
      attachments: [
        { filename: `potvrzeni-platby-${order.number}.pdf`, content: pdf, contentType: "application/pdf" },
        ...(termsPdf ? [{ filename: "obchodni-podminky.pdf", content: termsPdf, contentType: "application/pdf" }] : []),
      ],
    });
  }).catch((e) => errors.push(e));

  const ownerEmail = settings.str("owner.notify_email");
  if (ownerEmail) {
    await once(orderId, "ownerNotifiedAt", async () => {
      const mail = ownerPaidMail(order, settings, {
        adminUrl: `${env.appUrl}/admin/objednavky/${order.id}`,
        oversold: !!opts.oversold,
      });
      await sendMail({ orderId: order.id, to: ownerEmail, ...mail, replyTo: customerReplyTo(settings) });
    }).catch((e) => errors.push(e));
  }

  if (order.trackingConsent) {
    await once(orderId, "capiSentAt", async () => {
      const sent = await sendMetaPurchase(order);
      if (!sent) throw new Error("skip");
    }).catch((e) => {
      if (!(e instanceof Error && e.message === "skip")) errors.push(e);
    });
  }

  if (errors.length) throw new AggregateError(errors, "Některé notifikace se nepodařilo odeslat.");
}

export async function sendShippedNotification(orderId: number) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  const settings = await getSettings();
  await once(orderId, "shippedMailSentAt", async () => {
    const mail = shippedMail(order, settings, { orderUrl: orderLink(order.publicToken) });
    await sendMail({ orderId: order.id, to: order.email, ...mail, replyTo: customerReplyTo(settings) });
  });
}

/**
 * Zákazník dostane e-mail s PINem a lhůtou „do dvou dnů“ až ve chvíli, kdy zásilku (FAČR / vlastní kurýr) převezme kurýr.
 * Jednorázové (společně s razítkem shippedMailSentAt), takže přeřazení na jiného kurýra další e-mail nevyvolá.
 */
export async function sendCourierAssignedNotification(orderId: number) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  if (order.anonymizedAt || !order.handoverPin || order.status !== "SHIPPED") return;
  const settings = await getSettings();
  await once(orderId, "shippedMailSentAt", async () => {
    const mail = courierAssignedMail(order, settings, { orderUrl: orderLink(order.publicToken) });
    await sendMail({ orderId: order.id, to: order.email, ...mail, replyTo: customerReplyTo(settings) });
  });
}

/** E-mail s PINem pro převzetí (nový PIN, doplnění u starší objednávky). Neposílá se „jen jednou“ – je to záměrné opakování. */
export async function sendHandoverPinNotification(orderId: number) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  if (order.anonymizedAt || !order.handoverPin) return;
  const settings = await getSettings();
  const mail = handoverPinMail(order, settings, { orderUrl: orderLink(order.publicToken) });
  await sendMail({ orderId: order.id, to: order.email, ...mail, replyTo: customerReplyTo(settings) });
}

/** Zrušení objednávky (z administrace, pokud admin nechá zaškrtnuté „poslat e-mail“). */
export async function sendCancelledNotification(orderId: number, opts: { wasPaid: boolean }) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  if (order.anonymizedAt) return;
  const settings = await getSettings();
  const mail = cancelledMail(order, settings, { wasPaid: opts.wasPaid });
  await sendMail({ orderId: order.id, to: order.email, ...mail, replyTo: customerReplyTo(settings) });
}

/** Upravená objednávka: zákazník dostane nový obsah a cenu (jen na výslovný pokyn administrátora). */
export async function sendOrderEditedNotification(orderId: number, opts: { balance: number | null; payUrl?: string | null }) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  if (order.anonymizedAt) return;
  const settings = await getSettings();
  const mail = orderEditedMail(order, settings, { orderUrl: orderLink(order.publicToken), balance: opts.balance, payUrl: opts.payUrl });
  await sendMail({ orderId: order.id, to: order.email, ...mail, replyTo: customerReplyTo(settings) });
}
