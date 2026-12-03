import fs from "node:fs/promises";
import path from "node:path";
import nodemailer from "nodemailer";
import type Mail from "nodemailer/lib/mailer";
import { env } from "../env";
import { prisma } from "../db";

export type OutgoingMail = {
  to: string;
  subject: string;
  html: string;
  text: string;
  attachments?: Mail.Attachment[];
  replyTo?: string;
  /** Kopie (víc adres oddělených čárkou) */
  cc?: string;
  /** Objednávka, ke které e-mail patří (pro protokol v administraci) */
  orderId?: number;
};

/** Poslední odeslané e-maily (pro testy a ladění). */
export const sentMailLog: { to: string; cc?: string; subject: string; attachments: string[]; text?: string }[] = [];

let transporter: nodemailer.Transporter | null = null;

function getTransporter() {
  if (transporter) return transporter;
  const smtp = env.smtp;
  transporter = smtp.host
    ? nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
      })
    : // Bez SMTP: e-mail se sestaví a uloží jako .eml do složky .mail-outbox
      nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  return transporter;
}

/** Pojistka MAIL_ALLOW_ONLY: nechá jen povolené adresy (v poli „to“ i „cc“). Bez nastavení nic nemění. */
function applyAllowList(mail: OutgoingMail): OutgoingMail | null {
  const allow = env.mailAllowOnly;
  if (allow.length === 0) return mail;
  const keep = (list: string | undefined) =>
    (list ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter((a) => a && allow.includes((a.match(/<([^>]+)>/)?.[1] ?? a).toLowerCase()));
  const to = keep(mail.to);
  const cc = keep(mail.cc);
  if (to.length === 0 && cc.length === 0) {
    console.log(`[mail] (MAIL_ALLOW_ONLY, příjemce není povolen, neodesláno) ${mail.subject} → ${mail.to}`);
    return null;
  }
  return { ...mail, to: to.length ? to.join(", ") : cc.join(", "), cc: to.length ? cc.join(", ") : "" };
}

/** Zápis do protokolu e-mailů. Nikdy nesmí shodit odesílání. */
async function logMail(mail: OutgoingMail, status: "SENT" | "DROPPED" | "SKIPPED" | "FAILED", error?: unknown) {
  try {
    await prisma.mailLog.create({
      data: {
        orderId: mail.orderId ?? null,
        to: mail.to.slice(0, 500),
        cc: mail.cc?.slice(0, 500) || null,
        subject: mail.subject.slice(0, 500),
        body: mail.text.slice(0, 20_000),
        status,
        error: error ? String(error instanceof Error ? error.message : error).slice(0, 500) : null,
      },
    });
  } catch (err) {
    console.error("[mail] zápis do protokolu selhal", err);
  }
}

export async function sendMail(original: OutgoingMail) {
  const mail = applyAllowList(original);
  if (!mail) {
    await logMail(original, "DROPPED");
    return;
  }
  // Vypnuté odesílání (SENDING_EMAILS=false): e-mail se jen zaloguje, nikam neodejde
  if (!env.sendingEmails) {
    await logMail(mail, "SKIPPED");
    console.log(`[mail] (SENDING_EMAILS=false, neodesláno) ${mail.subject} → ${mail.to}${mail.cc ? ` (kopie ${mail.cc})` : ""}`);
    return;
  }
  let info;
  try {
    info = await getTransporter().sendMail({
      from: env.mailFrom,
      to: mail.to,
      cc: mail.cc || undefined,
      replyTo: mail.replyTo,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      attachments: mail.attachments,
    });
  } catch (err) {
    await logMail(mail, "FAILED", err);
    throw err;
  }
  await logMail(mail, "SENT");

  sentMailLog.push({
    to: mail.to,
    cc: mail.cc || undefined,
    subject: mail.subject,
    attachments: (mail.attachments ?? []).map((a) => String(a.filename ?? "")),
    // Text e-mailu se uchovává jen v testech (kvůli kontrole obsahu), v ostrém provozu ne
    ...(process.env.NODE_ENV === "test" ? { text: mail.text } : {}),
  });
  if (sentMailLog.length > 200) sentMailLog.shift();

  // Na Vercelu nelze zapisovat na disk – bez SMTP jen zalogovat
  if (!env.smtp.host && process.env.VERCEL) {
    console.log(`[mail] (bez SMTP, neodesláno) ${mail.subject} → ${mail.to}`);
    return;
  }

  if (!env.smtp.host && "message" in info && Buffer.isBuffer(info.message)) {
    const dir = path.resolve(env.mailOutboxDir);
    await fs.mkdir(dir, { recursive: true });
    const safe = mail.subject.normalize("NFD").replace(/[^\w-]+/g, "_").slice(0, 60);
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${safe}.eml`);
    await fs.writeFile(file, info.message);
    if (process.env.NODE_ENV !== "test") console.log(`[mail] ${mail.subject} → ${mail.to} (uloženo: ${file})`);
  }
}
