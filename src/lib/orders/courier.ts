/**
 * Kurýrní přehled: zásilky připravené v palírně (stav SHIPPED, způsob FAČR / vlastní kurýr), kdo je vozí,
 * a varování, když zásilka leží v palírně déle než 2 dny bez kurýra.
 *
 * Přiřazení kurýra je jen evidence („tuhle zásilku vezu já“) – nic se nevaliduje. Vydání proti PINu funguje
 * pro všechny stejně (handover.ts), kurýr jen vidí, co kam vézt.
 * Změny jsou čistě přidané: starší objednávky bez kurýra fungují beze změny (jsou „bez kurýra“).
 */
import crypto from "node:crypto";
import { prisma } from "../db";
import { env } from "../env";
import { audit, type ActionContext } from "../audit";
import { AppError } from "../errors";
import { hashPassword, generateTotpSecret } from "../auth";
import { sendCourierAssignedNotification, sendShippedNotification } from "./notifications";
import { sendMail } from "../mail/transport";
import { esc } from "../mail/templates";

export class CourierError extends AppError {}

export const STALE_AFTER_MS = 2 * 24 * 3_600_000;
export const WARN_EVERY_MS = 8 * 3_600_000;
export const DEFAULT_WARNING_EMAIL = "info@belehrad76.cz";

/** Zásilky, které vozí kurýr: FAČR, rozvoz kurýrem a odvoz balíků na Zásilkovnu (podací místo) */
export const COURIER_DELIVERIES = ["PICKUP", "SHIPPING", "PACKETA"] as const;
/** Na FAČR a na Zásilkovnu se kurýr přiřazuje automaticky (Natálie) */
const AUTO_DELIVERIES = ["PICKUP", "PACKETA"] as const;

export const DEFAULT_COURIERS = [
  { name: "Natálie", login: "natalie", autoFacr: true },
  { name: "Kukula", login: "kukula", autoFacr: false },
  { name: "Honza", login: "honza", autoFacr: false },
];

const emailFor = (login: string) => `${login.trim().toLowerCase()}@kuryr.local`;

// ---------- účty kurýrů ----------

export async function listCouriers() {
  return prisma.adminUser.findMany({
    where: { role: "COURIER" },
    orderBy: { id: "asc" },
    select: { id: true, email: true, displayName: true, active: true, autoFacr: true, lastLoginAt: true },
  });
}

export function generateCourierPassword() {
  // 12 znaků bez zaměnitelných (0/O, 1/l/I), dobře čitelné z mobilu
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.randomBytes(12), (b) => alphabet[b % alphabet.length]).join("");
}

export async function createCourier(input: { name: string; login: string; password?: string; autoFacr?: boolean }, ctx: ActionContext) {
  const name = input.name.trim();
  const login = input.login.trim().toLowerCase();
  if (!name) throw new CourierError("Vyplňte jméno kurýra.");
  if (!/^[a-z0-9._-]{2,30}$/.test(login)) throw new CourierError("Přihlašovací jméno: 2–30 znaků, malá písmena bez diakritiky, číslice, tečka, pomlčka.");
  const password = input.password?.trim() || generateCourierPassword();
  if (password.length < 8) throw new CourierError("Heslo musí mít alespoň 8 znaků.");
  if (await prisma.adminUser.findUnique({ where: { email: emailFor(login) } })) throw new CourierError("Takové přihlašovací jméno už existuje.");

  const user = await prisma.adminUser.create({
    data: {
      email: emailFor(login),
      passwordHash: await hashPassword(password),
      totpSecret: generateTotpSecret(), // kurýr 2FA nepoužívá, sloupec je povinný
      role: "COURIER",
      displayName: name,
      autoFacr: !!input.autoFacr,
    },
  });
  if (input.autoFacr) await prisma.adminUser.updateMany({ where: { role: "COURIER", autoFacr: true, id: { not: user.id } }, data: { autoFacr: false } });
  await audit({ action: "courier_created", detail: name }, ctx);
  return { id: user.id, name, login, password };
}

/** Výchozí 3 kurýři; už existující se přeskočí. Vrací jen nově založené (s heslem, které se zobrazí jednou). */
export async function seedDefaultCouriers(ctx: ActionContext) {
  const created = [];
  for (const c of DEFAULT_COURIERS) {
    if (await prisma.adminUser.findUnique({ where: { email: emailFor(c.login) } })) continue;
    created.push(await createCourier(c, ctx));
  }
  return created;
}

export async function resetCourierPassword(id: number, ctx: ActionContext) {
  const user = await prisma.adminUser.findFirst({ where: { id, role: "COURIER" } });
  if (!user) throw new CourierError("Kurýr neexistuje.");
  const password = generateCourierPassword();
  await prisma.$transaction([
    prisma.adminUser.update({ where: { id }, data: { passwordHash: await hashPassword(password), failedAttempts: 0, lockedUntil: null } }),
    prisma.adminSession.deleteMany({ where: { userId: id } }),
  ]);
  await audit({ action: "courier_password_reset", detail: user.displayName }, ctx);
  return { password, login: user.email.replace(/@kuryr\.local$/, "") };
}

export async function setCourierActive(id: number, active: boolean, ctx: ActionContext) {
  const res = await prisma.adminUser.updateMany({ where: { id, role: "COURIER" }, data: { active, ...(active ? {} : { autoFacr: false }) } });
  if (res.count !== 1) throw new CourierError("Kurýr neexistuje.");
  if (!active) {
    await prisma.adminSession.deleteMany({ where: { userId: id } });
    // zásilky odpojíme od vypnutého kurýra, ať se nehodí do varování „bez kurýra“ neviditelně
    await prisma.order.updateMany({ where: { courierId: id, status: "SHIPPED" }, data: { courierId: null, courierAssignedAt: null } });
  }
  await audit({ action: active ? "courier_enabled" : "courier_disabled", detail: String(id) }, ctx);
}

/** Kurýr, kterému se automaticky přiřazují zásilky na FAČR (jen jeden). */
export async function setAutoFacr(id: number, ctx: ActionContext) {
  const user = await prisma.adminUser.findFirst({ where: { id, role: "COURIER", active: true } });
  if (!user) throw new CourierError("Kurýr neexistuje nebo je vypnutý.");
  await prisma.$transaction([
    prisma.adminUser.updateMany({ where: { role: "COURIER", autoFacr: true }, data: { autoFacr: false } }),
    prisma.adminUser.update({ where: { id }, data: { autoFacr: true } }),
  ]);
  await audit({ action: "courier_auto_facr", detail: user.displayName }, ctx);
  await autoAssignFacr();
}

/**
 * E-mail zákazníkovi po fyzickém vyzvednutí v palírně: PIN a „doručeno do dvou dnů“ (FAČR / kurýr),
 * u Zásilkovny „zásilka je na cestě“. Jednorázové; selhání odeslání nesmí shodit vyzvednutí.
 */
async function notifyPickedUp(orderId: number) {
  try {
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { deliveryMethod: true } });
    if (o.deliveryMethod === "PACKETA") await sendShippedNotification(orderId);
    else await sendCourierAssignedNotification(orderId);
  } catch (err) {
    console.error("[courier] customer mail failed", orderId, err);
  }
}

// ---------- zásilky v palírně ----------

export const parcelWhere = {
  status: "SHIPPED" as const,
  deliveryMethod: { in: [...COURIER_DELIVERIES] },
  anonymizedAt: null,
  // balík Zásilkovny zmizí, jakmile ho kurýr odveze na Zásilkovnu
  handedToCarrierAt: null,
};

/** Zásilky čekající v palírně (nevydané), nejstarší první. */
export async function parcelsAtDistillery() {
  return prisma.order.findMany({
    where: parcelWhere,
    include: { items: true, courier: { select: { id: true, displayName: true } } },
    orderBy: { shippedAt: "asc" },
  });
}

/** Zásilky na FAČR a Zásilkovnu bez kurýra přiřadí kurýrovi s „autoFacr“ (Natálie). Bezpečné volat opakovaně. Vrací počet přiřazených. */
export async function autoAssignFacr(): Promise<number> {
  const courier = await prisma.adminUser.findFirst({ where: { role: "COURIER", active: true, autoFacr: true }, select: { id: true } });
  if (!courier) return 0;
  const waiting = await prisma.order.findMany({ where: { ...parcelWhere, deliveryMethod: { in: [...AUTO_DELIVERIES] }, courierId: null }, select: { id: true } });
  let assigned = 0;
  for (const { id } of waiting) {
    const res = await prisma.order.updateMany({ where: { id, courierId: null, status: "SHIPPED" }, data: { courierId: courier.id, courierAssignedAt: new Date() } });
    if (res.count === 1) assigned++;
  }
  return assigned;
}

/** „Rozvážím já“ – přiřadí zásilku kurýrovi (přepíše případného jiného; jen evidence). */
export async function takeParcel(orderId: number, courierId: number, ctx: ActionContext) {
  const courier = await prisma.adminUser.findFirst({ where: { id: courierId, role: "COURIER", active: true } });
  if (!courier) throw new CourierError("Přiřadit zásilku lze jen aktivnímu kurýrovi.");
  const res = await prisma.order.updateMany({
    where: { id: orderId, ...parcelWhere },
    data: { courierId, courierAssignedAt: new Date() },
  });
  if (res.count !== 1) throw new CourierError("Zásilka už není v palírně k vyzvednutí (možná už byla vydána).");
  await audit({ action: "courier_assigned", orderId, detail: courier.displayName }, ctx);
}

/**
 * „Vyzvedl jsem v palírně“: kurýr fyzicky převzal zásilku. Přiřadí ji jemu (kurýr z přehledu), zapíše vyzvednutí
 * a teprve teď odejde zákazníkovi e-mail. Administrátor může vyzvednutí potvrdit za kurýra, který je u zásilky.
 * Podruhé už nic nezmění ani nepošle.
 */
export async function pickUpParcel(orderId: number, courierId: number | null, ctx: ActionContext) {
  if (courierId) {
    const courier = await prisma.adminUser.findFirst({ where: { id: courierId, role: "COURIER", active: true } });
    if (!courier) throw new CourierError("Vyzvednout zásilku může jen aktivní kurýr.");
  }
  const now = new Date();
  const res = await prisma.order.updateMany({
    where: { id: orderId, ...parcelWhere, courierPickedUpAt: null, ...(courierId ? {} : { courierId: { not: null } }) },
    data: { courierPickedUpAt: now, ...(courierId ? { courierId, courierAssignedAt: now } : {}) },
  });
  if (res.count !== 1) throw new CourierError("Tuhle zásilku už nelze vyzvednout (je vyzvednutá, vydaná, nebo nemá kurýra).");
  await audit({ action: "courier_picked_up", orderId }, ctx);
  await notifyPickedUp(orderId);
}

/** Kurýr odvezl balík na Zásilkovnu (podací místo). Jen u zásilek Zásilkovny; podruhé už nic nezmění. */
export async function handToCarrier(orderId: number, courierId: number | null, ctx: ActionContext) {
  // kdo balík veze na Zásilkovnu, ten ho z palírny určitě vyzvedl – pokud to ještě není zapsané, zapíše se a odejde e-mail
  await pickUpParcel(orderId, courierId, ctx).catch(() => {});
  const res = await prisma.order.updateMany({
    where: { id: orderId, ...parcelWhere, deliveryMethod: "PACKETA" },
    data: { handedToCarrierAt: new Date(), ...(courierId ? { courierId, courierAssignedAt: new Date() } : {}) },
  });
  if (res.count !== 1) throw new CourierError("Tuhle zásilku už není potřeba odvézt na Zásilkovnu.");
  await audit({ action: "courier_handed_to_carrier", orderId }, ctx);
}

/** Adresa, kam kurýr odváží balíky Zásilkovny (Setting courier.packeta_dropoff; prázdné = jen „Zásilkovna“). */
export async function packetaDropoff(): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key: "courier.packeta_dropoff" } });
  return row?.value?.trim() ?? "";
}

export async function releaseParcel(orderId: number, ctx: ActionContext) {
  const res = await prisma.order.updateMany({ where: { id: orderId, ...parcelWhere, courierPickedUpAt: null }, data: { courierId: null, courierAssignedAt: null } });
  if (res.count !== 1) throw new CourierError("Zásilku už kurýr vyzvedl v palírně, vrátit ji nejde.");
  await audit({ action: "courier_released", orderId }, ctx);
}

// ---------- varování: zásilka v palírně >2 dny bez kurýra ----------

export async function warningRecipient(): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key: "courier.warning_email" } });
  return row?.value?.trim() || DEFAULT_WARNING_EMAIL;
}

/**
 * Pošle souhrnný e-mail o zásilkách, které leží v palírně déle než 2 dny a nemají kurýra. Každou zásilku
 * připomíná nejvýš jednou za 8 hodin (atomicky přes staleWarnedAt, takže souběžné běhy neposlají dvakrát).
 * Při selhání odeslání se razítko vrátí a zkusí se to příště. Vrací počet zásilek v odeslaném e-mailu.
 */
export async function warnStaleParcels(now = new Date()): Promise<number> {
  await autoAssignFacr();
  const candidates = await prisma.order.findMany({
    where: {
      ...parcelWhere,
      courierId: null,
      shippedAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) },
      OR: [{ staleWarnedAt: null }, { staleWarnedAt: { lt: new Date(now.getTime() - WARN_EVERY_MS) } }],
    },
    select: { id: true, number: true, deliveryMethod: true, shippedAt: true, staleWarnedAt: true, firstName: true, lastName: true },
    orderBy: { shippedAt: "asc" },
    take: 100,
  });

  const claimed: typeof candidates = [];
  for (const o of candidates) {
    const res = await prisma.order.updateMany({
      where: { id: o.id, courierId: null, status: "SHIPPED", staleWarnedAt: o.staleWarnedAt },
      data: { staleWarnedAt: now },
    });
    if (res.count === 1) claimed.push(o);
  }
  if (claimed.length === 0) return 0;

  const days = (d: Date | null) => Math.floor((now.getTime() - (d?.getTime() ?? now.getTime())) / 86_400_000);
  const kind = (m: string) => (m === "PICKUP" ? "FAČR" : m === "PACKETA" ? "Zásilkovna" : "kurýr");
  const lines = claimed.map((o) => `č. ${o.number} – ${kind(o.deliveryMethod)}, v palírně ${days(o.shippedAt)} dní, ${o.firstName} ${o.lastName}`);
  const subject = claimed.length === 1 ? `Zásilka ${claimed[0].number} je v palírně déle než 2 dny a nemá kurýra` : `${claimed.length} zásilek je v palírně déle než 2 dny bez kurýra`;
  const link = `${env.appUrl}/admin/kuryr`;
  const text = `${subject}\n\n${lines.join("\n")}\n\nNěkdo by se o ně měl postarat – v přehledu kurýrů si je může vzít kurýr („Rozvážím já“):\n${link}\n\nTento e-mail se opakuje každých 8 hodin, dokud zásilka nemá kurýra.\n`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5"><p><strong>${esc(subject)}</strong></p><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul><p>Někdo by se o ně měl postarat – v přehledu kurýrů si je může vzít kurýr („Rozvážím já“):<br><a href="${esc(link)}">${esc(link)}</a></p><p style="color:#777">Tento e-mail se opakuje každých 8 hodin, dokud zásilka nemá kurýra.</p></div>`;

  try {
    await sendMail({ to: await warningRecipient(), subject, html, text });
  } catch (err) {
    console.error("[courier] warning mail failed", err);
    for (const o of claimed) {
      await prisma.order.updateMany({ where: { id: o.id, staleWarnedAt: now }, data: { staleWarnedAt: o.staleWarnedAt } });
    }
    return 0;
  }
  await audit({ action: "courier_stale_warning", detail: claimed.map((o) => o.number).join(", ") }, { source: "system" });
  return claimed.length;
}
