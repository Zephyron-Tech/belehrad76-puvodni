"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import type { OrderStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getClientIp } from "@/lib/request";
import { login, logout, requireAdmin } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { ADMIN_TRANSITIONS, changeStatus } from "@/lib/orders/transitions";
import { anonymizeOrder } from "@/lib/gdpr";
import { verifyTurnstile } from "@/lib/turnstile";
import { AppError, userMessage } from "@/lib/errors";
import { createPacketsForOrder } from "@/lib/packeta";
import { backfillPins, issueNewPin, rotateHandoverToken, unlockHandover } from "@/lib/orders/handover";
import { confirmChecked, createShipment, effectivePackStatus, handOver, markLabelPrinted, resolveUncertain } from "@/lib/orders/fulfillment";
import { createCourier, resetCourierPassword, seedDefaultCouriers, setAutoFacr, setAutoPacketa, setCourierActive } from "@/lib/orders/courier";
import { resolveVerification } from "@/lib/orders/transfer-verify";
import { editOrder } from "@/lib/orders/edit";
import { orderBalanceCzk, refundOverpayment, settleBalanceManually, startSupplementPayment } from "@/lib/orders/payments";
import { sendOrderEditedNotification } from "@/lib/orders/notifications";

export type ActionState = { error?: string; ok?: string } | undefined;

export async function loginAction(_: ActionState, form: FormData): Promise<ActionState> {
  const ip = await getClientIp();
  if (!(await verifyTurnstile(String(form.get("cf-turnstile-response") ?? ""), ip))) {
    return { error: "Ověření, že nejste robot, se nezdařilo." };
  }
  const result = await login(
    {
      email: String(form.get("email") ?? ""),
      password: String(form.get("password") ?? ""),
      code: String(form.get("code") ?? ""),
    },
    ip,
  );
  if (!result.ok) return { error: result.error };
  redirect("/admin");
}

export async function logoutAction() {
  await logout();
  redirect("/admin/login");
}

const STATUSES: OrderStatus[] = ["PENDING", "PAID", "SHIPPED", "COMPLETED", "CANCELLED"];

export async function changeStatusAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const to = String(form.get("to")) as OrderStatus;
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId) || !STATUSES.includes(to)) return { error: "Neplatný požadavek." };

  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!order) return { error: "Objednávka neexistuje." };
  if (!ADMIN_TRANSITIONS[order.status].includes(to)) return { error: "Tento přechod stavu není povolen." };

  try {
    await changeStatus(
      orderId,
      to,
      { source: "admin", actor, ip },
      { carrier: String(form.get("carrier") ?? ""), trackingNumber: String(form.get("trackingNumber") ?? "") },
      { notifyCustomer: form.get("notifyCustomer") === "on" },
    );
  } catch (err) {
    if (err instanceof AppError) return { error: err.message };
    console.error("[admin] status change failed", err);
    return { error: "Změnu se nepodařilo uložit." };
  }
  revalidatePath(`/admin/objednavky/${orderId}`);
  return { ok: "Stav objednávky byl změněn." };
}

export async function saveNoteAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const note = String(form.get("internalNote") ?? "").slice(0, 4000);
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
  await prisma.order.update({ where: { id: orderId }, data: { internalNote: note || null } });
  await audit({ action: "internal_note", orderId }, { source: "admin", actor, ip });
  revalidatePath(`/admin/objednavky/${orderId}`);
  return { ok: "Poznámka uložena." };
}

export async function anonymizeAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
  if (form.get("confirm") !== "on") return { error: "Potvrďte anonymizaci zaškrtnutím." };
  try {
    await anonymizeOrder(orderId, { source: "admin", actor: String(form.get("actor") ?? "").trim() || null, ip });
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] anonymize failed", err);
    return { error: userMessage(err, "Anonymizaci se nepodařilo provést.") };
  }
  revalidatePath(`/admin/objednavky/${orderId}`);
  return { ok: "Osobní údaje byly anonymizovány." };
}

const num = (min: number, max: number, label: string) =>
  z.coerce.number({ invalid_type_error: `${label}: zadejte číslo.` }).min(min, `${label}: min. ${min}.`).max(max, `${label}: max. ${max}.`);

const packetFormSchema = z.object({
  name: z.string().trim().min(1, "Vyplňte jméno příjemce.").max(32, "Jméno: max. 32 znaků."),
  surname: z.string().trim().min(1, "Vyplňte příjmení příjemce.").max(32, "Příjmení: max. 32 znaků."),
  email: z.string().trim().email("Neplatný e-mail příjemce."),
  phone: z.string().trim().regex(/^\+?[0-9 ]{9,20}$/, "Neplatný telefon příjemce."),
  note: z.string().trim().max(128, "Poznámka: max. 128 znaků."),
  adultContent: z.boolean(),
  parcels: z
    .array(
      z.object({
        weightKg: num(0.1, 15, "Hmotnost (kg)"),
        valueCzk: num(1, 20000, "Hodnota (Kč)"),
        length: num(10, 1200, "Délka (mm)").int("Rozměry zadejte v celých mm."),
        width: num(10, 1200, "Šířka (mm)").int("Rozměry zadejte v celých mm."),
        height: num(10, 1200, "Výška (mm)").int("Rozměry zadejte v celých mm."),
      }),
    )
    .min(1)
    .max(10),
});

export async function createPacketsAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };

  const count = Math.min(10, Math.max(0, Number(form.get("parcelCount")) || 0));
  const str = (k: string) => String(form.get(k) ?? "");
  const parsed = packetFormSchema.safeParse({
    name: str("name"),
    surname: str("surname"),
    email: str("email"),
    phone: str("phone"),
    note: str("note"),
    adultContent: form.get("adultContent") === "on",
    parcels: Array.from({ length: count }, (_, i) => ({
      weightKg: str(`p${i}_weight`).replace(",", "."),
      valueCzk: str(`p${i}_value`).replace(/\s/g, ""),
      length: str(`p${i}_length`),
      width: str(`p${i}_width`),
      height: str(`p${i}_height`),
    })),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Zkontrolujte údaje zásilky." };
  const d = parsed.data;

  try {
    const barcodes = await createPacketsForOrder(
      orderId,
      { source: "admin", actor, ip },
      {
        recipient: { name: d.name, surname: d.surname, email: d.email, phone: d.phone },
        adultContent: d.adultContent,
        note: d.note,
        parcels: d.parcels.map((p) => ({
          weightKg: Math.round(p.weightKg * 1000) / 1000,
          valueCzk: Math.round(p.valueCzk),
          size: { length: p.length, width: p.width, height: p.height },
        })),
      },
    );
    revalidatePath(`/admin/objednavky/${orderId}`);
    return { ok: `Zásilka založena v Zásilkovně: ${barcodes.join(", ")}` };
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] packeta create failed", err);
    revalidatePath(`/admin/objednavky/${orderId}`);
    return { error: userMessage(err, "Zásilku se nepodařilo založit.") };
  }
}

/** Ověření platby převodem z administrace: Nezaplaceno – vyřeším sám / poslat upomínku (SPECIFIKACE 5b). */
export async function verifyAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const action = String(form.get("action"));
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId) || (action !== "manual" && action !== "remind")) return { error: "Neplatný požadavek." };
  try {
    const result = await resolveVerification({ orderId }, action, { source: "admin", actor, ip });
    if (!result.done) return { error: result.reason === "already-paid" ? "Objednávka je už zaplacená." : "Objednávku nelze ověřovat." };
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] verify action failed", err);
    return { error: userMessage(err, "Akci se nepodařilo provést.") };
  }
  revalidatePath(`/admin/objednavky/${orderId}`);
  return { ok: action === "remind" ? "Upomínka odeslána zákazníkovi." : "Označeno: nezaplaceno – řešíte sami." };
}

const PACK_STEP = z.enum(["check", "create", "label", "handover", "resolve_exists", "resolve_missing"]);

/**
 * Expedice: jeden krok balení. `expectedPack` je stav, který skladník na obrazovce viděl – pokud se mezitím změnil
 * (jiné okno, jiný skladník), akce se neprovede a stránka se obnoví.
 */
export async function packStepAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const step = PACK_STEP.safeParse(form.get("step"));
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId) || !step.success) return { error: "Neplatný požadavek." };

  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { packStatus: true, packetaRequestedAt: true } });
  if (!order) return { error: "Objednávka neexistuje." };
  const expected = String(form.get("expectedPack") ?? "");
  if (expected && effectivePackStatus(order) !== expected) {
    revalidatePath("/admin/expedice");
    return { error: "Objednávku mezitím někdo změnil. Stránka se obnovila – zkontrolujte, v jakém je stavu." };
  }

  const ctx = { source: "admin" as const, actor, ip };
  try {
    switch (step.data) {
      case "check":
        await confirmChecked(orderId, ctx);
        break;
      case "create": {
        const codes = await createShipment(orderId, ctx, {
          carrier: String(form.get("carrier") ?? ""),
          trackingNumber: String(form.get("trackingNumber") ?? ""),
        });
        revalidatePath("/admin/expedice");
        return { ok: `Zásilka založena: ${codes.join(", ")}` };
      }
      case "label":
        await markLabelPrinted(orderId, ctx);
        break;
      case "handover":
        await handOver(orderId, ctx);
        break;
      case "resolve_exists":
        await resolveUncertain(orderId, ctx, { exists: true, barcodes: String(form.get("barcodes") ?? "") });
        break;
      case "resolve_missing":
        await resolveUncertain(orderId, ctx, { exists: false });
        break;
    }
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] pack step failed", err);
    // stav mohl být po chybě jiný (např. NEJASNÉ) – ať ho stránka ukáže
    revalidatePath("/admin/expedice");
    revalidatePath(`/admin/objednavky/${orderId}`);
    return { error: userMessage(err, "Krok se nepodařilo provést.") };
  }
  revalidatePath("/admin/expedice");
  revalidatePath(`/admin/objednavky/${orderId}`);
  return { ok: "Hotovo." };
}

/** Výdej proti PINu: odemknout objednávku, nový PIN + e-mail, rozeslat PIN starším objednávkám, vyměnit odkaz. */
export async function handoverAdminAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const actor = String(form.get("actor") ?? "").trim() || null;
  const ctx = { source: "admin" as const, actor, ip };
  const what = String(form.get("what") ?? "");
  const orderId = Number(form.get("orderId"));
  try {
    switch (what) {
      case "unlock":
        if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
        await unlockHandover(orderId, ctx);
        revalidatePath("/admin/vydej");
        return { ok: "Objednávka je odemčená, počet pokusů vynulován." };
      case "newpin": {
        if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
        const r = await issueNewPin(orderId, ctx);
        revalidatePath("/admin/vydej");
        return { ok: r.mailed ? "Nový PIN vystaven a odeslán zákazníkovi e-mailem." : "Nový PIN je vystavený, ale e-mail se nepodařilo odeslat – PIN sdělte zákazníkovi jinak." };
      }
      case "newpin_nomail": {
        if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
        await issueNewPin(orderId, ctx, { mail: false });
        revalidatePath("/admin/vydej");
        return { ok: "PIN je vystavený (e-mail neodešel). Je vidět v tabulce, sdělte ho zákazníkovi." };
      }
      case "backfill": {
        const r = await backfillPins(ctx);
        revalidatePath("/admin/vydej");
        return {
          ok: `PIN doplněn u ${r.total} objednávek, e-mailem odešel ${r.mailed}×.${r.failed.length ? ` Nepodařilo se u: ${r.failed.join(", ")}.` : ""}`,
        };
      }
      case "rotate":
        await rotateHandoverToken(ctx);
        revalidatePath("/admin/vydej");
        return { ok: "Nový odkaz je vytvořený, starý přestal platit." };
      default:
        return { error: "Neplatný požadavek." };
    }
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] handover action failed", err);
    return { error: userMessage(err, "Akci se nepodařilo provést.") };
  }
}

/** Správa kurýrů: výchozí kurýři, nový kurýr, nové heslo, vypnout/zapnout, kurýr pro FAČR. Hesla se zobrazí jen jednou. */
export async function courierAdminAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const ctx = { source: "admin" as const, ip };
  const what = String(form.get("what") ?? "");
  const id = Number(form.get("id"));
  try {
    switch (what) {
      case "seed": {
        const created = await seedDefaultCouriers(ctx);
        revalidatePath("/admin/kuryri");
        return created.length
          ? { ok: `Založeno. Zapište si přihlášení (heslo se už nezobrazí): ${created.map((c) => `${c.name}: ${c.login} / ${c.password}`).join(" · ")}` }
          : { ok: "Výchozí kurýři už existují." };
      }
      case "create": {
        const c = await createCourier({ name: String(form.get("name") ?? ""), login: String(form.get("login") ?? ""), password: String(form.get("password") ?? "") }, ctx);
        revalidatePath("/admin/kuryri");
        return { ok: `Kurýr ${c.name} založen. Přihlášení: ${c.login} / ${c.password} (heslo se už nezobrazí).` };
      }
      case "password": {
        if (!Number.isInteger(id)) return { error: "Neplatný požadavek." };
        const r = await resetCourierPassword(id, ctx);
        revalidatePath("/admin/kuryri");
        return { ok: `Nové heslo pro ${r.login}: ${r.password} (už se nezobrazí, kurýr je odhlášen).` };
      }
      case "enable":
      case "disable":
        if (!Number.isInteger(id)) return { error: "Neplatný požadavek." };
        await setCourierActive(id, what === "enable", ctx);
        revalidatePath("/admin/kuryri");
        return { ok: what === "enable" ? "Kurýr je zapnutý." : "Kurýr je vypnutý a odhlášen, jeho zásilky jsou zase bez kurýra." };
      case "facr":
        if (!Number.isInteger(id)) return { error: "Neplatný požadavek." };
        await setAutoFacr(id, ctx);
        revalidatePath("/admin/kuryri");
        return { ok: "Zásilky na FAČR se budou přiřazovat tomuto kurýrovi." };
      case "packeta":
        if (!Number.isInteger(id)) return { error: "Neplatný požadavek." };
        await setAutoPacketa(id, ctx);
        revalidatePath("/admin/kuryri");
        return { ok: "Balíky na Zásilkovnu se budou přiřazovat tomuto kurýrovi." };
      default:
        return { error: "Neplatný požadavek." };
    }
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] courier action failed", err);
    return { error: userMessage(err, "Akci se nepodařilo provést.") };
  }
}

/** Úprava objednávky: formulář posílá celý obsah jako JSON v poli `payload`. */
export async function editOrderAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
  let payload: unknown;
  try {
    payload = JSON.parse(String(form.get("payload") ?? ""));
  } catch {
    return { error: "Neplatný požadavek." };
  }
  try {
    const result = await editOrder(orderId, payload, { source: "admin", actor, ip });
    revalidatePath(`/admin/objednavky/${orderId}`);
    if (!result.changed) return { ok: "Nic se nezměnilo." };
    let mailNote = "";
    if (form.get("notifyCustomer") === "on") {
      try {
        await sendOrderEditedNotification(orderId, { balance: result.balance });
        mailNote = " Zákazníkovi odešel e-mail.";
      } catch (err) {
        console.error("[mail] order edited failed", err);
        mailNote = " E-mail zákazníkovi se nepodařilo odeslat.";
      }
    }
    const b = result.balance;
    const balanceNote = b ? (b > 0 ? ` Zbývá doplatit ${b} Kč.` : ` Přeplatek ${-b} Kč k vrácení.`) : "";
    return { ok: `Objednávka upravena (${result.summary.join("; ")}).${balanceNote}${mailNote}` };
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] order edit failed", err);
    return { error: userMessage(err, "Úpravu se nepodařilo uložit.") };
  }
}

/** Doplatek / vratka po úpravě objednávky. action: supplement | supplement_mail | refund | settle */
export async function balanceAction(_: ActionState, form: FormData): Promise<ActionState> {
  await requireAdmin();
  const ip = await getClientIp();
  const orderId = Number(form.get("orderId"));
  const action = String(form.get("action"));
  const actor = String(form.get("actor") ?? "").trim() || null;
  if (!Number.isInteger(orderId)) return { error: "Neplatný požadavek." };
  const ctx = { source: "admin" as const, actor, ip };
  try {
    if (action === "supplement" || action === "supplement_mail") {
      const { gwUrl, amountCzk } = await startSupplementPayment(orderId);
      await audit({ action: "supplement_created", orderId, detail: `Založen doplatek ${amountCzk} Kč` }, ctx);
      revalidatePath(`/admin/objednavky/${orderId}`);
      if (action === "supplement_mail") {
        const order = await prisma.order.findUnique({ where: { id: orderId }, select: { totalCzk: true, paidCzk: true, status: true } });
        await sendOrderEditedNotification(orderId, { balance: order ? orderBalanceCzk(order) : null, payUrl: gwUrl });
        return { ok: `Doplatek ${amountCzk} Kč založen a odkaz odeslán zákazníkovi. Odkaz: ${gwUrl}` };
      }
      return { ok: `Doplatek ${amountCzk} Kč založen. Odkaz k platbě: ${gwUrl}` };
    }
    if (action === "refund") {
      const { refundedCzk } = await refundOverpayment(orderId, ctx);
      revalidatePath(`/admin/objednavky/${orderId}`);
      return { ok: `Zákazníkovi bylo vráceno ${refundedCzk} Kč (GoPay).` };
    }
    if (action === "settle") {
      await settleBalanceManually(orderId, ctx);
      revalidatePath(`/admin/objednavky/${orderId}`);
      return { ok: "Rozdíl označen jako vyrovnaný." };
    }
  } catch (err) {
    if (!(err instanceof AppError)) console.error("[admin] balance action failed", err);
    return { error: userMessage(err, "Akci se nepodařilo provést.") };
  }
  return { error: "Neplatný požadavek." };
}
