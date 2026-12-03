import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { ACTION_LABEL, SOURCE_LABEL } from "@/lib/audit-labels";
import { STATUS_LABEL } from "@/lib/labels";
import { AutoRefresh } from "./AutoRefresh";

export const metadata = { title: "Protokol" };
export const dynamic = "force-dynamic";

const LIMIT = 300;
const stamp = new Intl.DateTimeFormat("cs-CZ", {
  timeZone: "Europe/Prague",
  day: "numeric",
  month: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const MAIL_STATUS: Record<string, string> = {
  SENT: "odesláno",
  DROPPED: "zahozeno (jistička MAIL_ALLOW_ONLY)",
  SKIPPED: "neodesláno (odesílání vypnuté)",
  FAILED: "⚠ chyba odeslání",
};

type Row = {
  key: string;
  at: Date;
  orderId: number | null;
  kind: "audit" | "mail";
  title: string;
  meta: string;
  body?: string | null;
};

/**
 * Jeden společný protokol důležitých událostí napříč všemi objednávkami (nejnovější nahoře):
 * změny stavu, platby, balení, kurýři, výdej, úpravy objednávek a každý odeslaný e-mail včetně čitelného textu s PINem.
 * Po zadání čísla objednávky se zúží jen na ni. Jen pro administrátora (kurýr se sem nedostane).
 */
export default async function ProtocolPage({ searchParams }: { searchParams: Promise<{ q?: string; typ?: string }> }) {
  await requireAdmin();
  const sp = await searchParams;
  const q = (sp.q ?? "").replace(/\D/g, "").slice(0, 12);
  const typ = sp.typ === "mail" || sp.typ === "audit" ? sp.typ : "";

  let orderId: number | undefined;
  let unknown = false;
  if (q) {
    const o = await prisma.order.findFirst({ where: { OR: [{ number: q }, { number: { endsWith: q } }] }, orderBy: { id: "desc" }, select: { id: true } });
    if (o) orderId = o.id;
    else unknown = true;
  }
  const where = orderId ? { orderId } : unknown ? { orderId: -1 } : {};

  const [audits, mails] = await Promise.all([
    typ === "mail" ? [] : prisma.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, take: LIMIT }),
    typ === "audit" ? [] : prisma.mailLog.findMany({ where, orderBy: { createdAt: "desc" }, take: LIMIT }),
  ]);
  const ids = [...new Set([...audits.map((a) => a.orderId), ...mails.map((m) => m.orderId)].filter((x): x is number => x !== null))];
  const orders = await prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, number: true } });
  const number = new Map(orders.map((o) => [o.id, o.number]));

  const rows: Row[] = [
    ...audits.map((a): Row => ({
      key: `a${a.id}`,
      at: a.createdAt,
      orderId: a.orderId,
      kind: "audit",
      title:
        (ACTION_LABEL[a.action] ?? a.action) +
        (a.fromStatus && a.toStatus ? `: ${STATUS_LABEL[a.fromStatus]} → ${STATUS_LABEL[a.toStatus]}` : a.toStatus ? `: ${STATUS_LABEL[a.toStatus]}` : ""),
      meta: [SOURCE_LABEL[a.source] ?? a.source, a.actor, a.detail].filter(Boolean).join(" · "),
    })),
    ...mails.map((m): Row => ({
      key: `m${m.id}`,
      at: m.createdAt,
      orderId: m.orderId,
      kind: "mail",
      title: `✉ E-mail: ${m.subject}`,
      meta: `${m.to}${m.cc ? ` (kopie ${m.cc})` : ""} · ${MAIL_STATUS[m.status] ?? m.status}${m.error ? ` · ${m.error}` : ""}`,
      body: m.body,
    })),
  ]
    .sort((x, y) => y.at.getTime() - x.at.getTime())
    .slice(0, LIMIT);

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-3xl font-bold text-gold">Protokol</h1>
          <p className="mt-1 text-sm text-muted">Všechny důležité události napříč objednávkami, nejnovější nahoře. Texty e-mailů (i s PINem) se mažou po 90 dnech.</p>
        </div>
        <AutoRefresh />
      </div>

      <form className="mt-5 flex flex-wrap items-end gap-3" method="get">
        <label className="text-xs text-muted">
          Číslo objednávky
          <input name="q" defaultValue={q} inputMode="numeric" placeholder="např. 2600033" className="mt-1 block w-48 border border-line bg-ink px-3 py-2 text-sm text-cream focus:border-gold focus:outline-none" />
        </label>
        <label className="text-xs text-muted">
          Co zobrazit
          <select name="typ" defaultValue={typ} className="mt-1 block border border-line bg-ink px-3 py-2 text-sm text-cream focus:border-gold focus:outline-none">
            <option value="">Vše</option>
            <option value="audit">Jen události</option>
            <option value="mail">Jen e-maily</option>
          </select>
        </label>
        <button className="bg-gold px-4 py-2 text-sm font-bold text-ink hover:bg-gold-light">Filtrovat</button>
        {(q || typ) && (
          <Link href="/admin/protokol" className="py-2 text-sm text-gold-light underline underline-offset-2">
            Zrušit filtr
          </Link>
        )}
      </form>

      {unknown && <p className="mt-4 text-sm text-warn">Objednávka s číslem {q} neexistuje.</p>}

      <div className="mt-5 overflow-x-auto border border-line bg-panel">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="border-b border-line text-left text-xs uppercase tracking-wider text-muted">
            <tr>
              <th className="px-3 py-2">Kdy</th>
              <th className="px-3 py-2">Objednávka</th>
              <th className="px-3 py-2">Událost</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line align-top">
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="whitespace-nowrap px-3 py-2 font-mono text-xs text-muted">{stamp.format(r.at)}</td>
                <td className="whitespace-nowrap px-3 py-2">
                  {r.orderId ? (
                    <Link href={`/admin/objednavky/${r.orderId}`} className="text-gold-light underline underline-offset-2">
                      {number.get(r.orderId) ?? r.orderId}
                    </Link>
                  ) : (
                    <span className="text-muted">–</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <span className={r.kind === "mail" ? "text-cream" : ""}>{r.title}</span>
                  {r.meta && <span className="block break-words text-xs text-muted">{r.meta}</span>}
                  {r.kind === "mail" && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-xs text-gold-light">Zobrazit text e-mailu</summary>
                      {r.body ? (
                        <pre className="mt-2 max-w-3xl whitespace-pre-wrap break-words border border-line bg-ink p-3 font-sans text-xs text-cream">{r.body}</pre>
                      ) : (
                        <p className="mt-2 text-xs text-muted">Text už byl smazán (starší než 90 dnů nebo anonymizace).</p>
                      )}
                    </details>
                  )}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={3} className="px-3 py-6 text-center text-muted">
                  Žádné události.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-muted">Zobrazeno nejvýše {LIMIT} posledních událostí. Časy v pražském čase.</p>
    </div>
  );
}
