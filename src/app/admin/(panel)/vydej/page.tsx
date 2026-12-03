import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { env } from "@/lib/env";
import { formatDateTime } from "@/lib/format";
import { currentHandoverToken, MAX_PIN_ATTEMPTS, ordersWithoutPin } from "@/lib/orders/handover";
import { HandoverAdmin, type WaitingOrder } from "./HandoverAdmin";

export const metadata = { title: "Výdej (PIN)" };
export const dynamic = "force-dynamic";

const RESULT_LABEL: Record<string, string> = {
  ok: "PIN správně",
  wrong_pin: "špatný PIN",
  wrong_pin_locked: "špatný PIN – zamčeno",
  locked: "zamčená objednávka",
  unknown_order: "neznámá objednávka",
  invalid_format: "neplatný formát",
  issued: "vydáno",
  issued_again: "vydáno znovu (blokováno)",
  refused: "nevydáno",
};

export default async function HandoverAdminPage() {
  await requireAdmin();
  const [token, waiting, missing, attempts] = await Promise.all([
    currentHandoverToken(),
    prisma.order.findMany({
      where: { status: { in: ["PAID", "SHIPPED"] }, deliveryMethod: { in: ["PICKUP", "SHIPPING"] }, anonymizedAt: null },
      orderBy: { id: "asc" },
    }),
    ordersWithoutPin(),
    prisma.handoverAttempt.findMany({ orderBy: { id: "desc" }, take: 40 }),
  ]);

  const rows: WaitingOrder[] = waiting.map((o) => ({
    id: o.id,
    number: o.number,
    customer: `${o.firstName} ${o.lastName}`,
    delivery: o.deliveryMethod === "PICKUP" ? "FAČR" : "Kurýr",
    pin: o.handoverPin,
    locked: !!o.handoverLockedAt,
    failed: o.handoverFailedAttempts,
    refusedAt: o.handoverRefusedAt ? formatDateTime(o.handoverRefusedAt) : null,
    since: formatDateTime(o.shippedAt ?? o.paidAt ?? o.createdAt),
    state: o.status === "PAID" ? "Zaplaceno" : "Odesláno",
  }));

  return (
    <div>
      <h1 className="font-serif text-3xl font-bold text-gold">Výdej proti PINu</h1>
      <p className="mt-1 max-w-2xl text-sm text-muted">
        Záložní cesta: všechny zaplacené objednávky s osobním převzetím nebo kurýrem, i ty, které ještě nejsou odeslané. Každé jde přidělit PIN (s e-mailem zákazníkovi, nebo bez něj a PIN mu sdělíte sami). Zákazník při odeslání dostane PIN e-mailem také sám. Obsluha na výdejní stránce zadá číslo objednávky a PIN
        (bez přihlášení, jen přes tajný odkaz). Po {MAX_PIN_ATTEMPTS} špatných PINech se objednávka zamkne a odemknout ji můžete tady.
      </p>
      <HandoverAdmin
        link={token ? `${env.appUrl}/vydej/${token}` : null}
        rows={rows}
        missingCount={missing.length}
      />

      <h2 className="mt-10 font-serif text-xl font-bold text-gold">Poslední pokusy na výdejní stránce</h2>
      <div className="mt-3 overflow-x-auto border border-line">
        <table className="w-full min-w-[560px] text-sm">
          <thead className="bg-panel text-left text-muted">
            <tr>
              <th className="px-3 py-2 font-medium">Kdy</th>
              <th className="px-3 py-2 font-medium">Zadané číslo</th>
              <th className="px-3 py-2 font-medium">Výsledek</th>
              <th className="px-3 py-2 font-medium">IP</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {attempts.length === 0 && (
              <tr>
                <td colSpan={4} className="px-3 py-6 text-center text-muted">
                  Zatím žádné pokusy.
                </td>
              </tr>
            )}
            {attempts.map((a) => (
              <tr key={a.id} className={a.result.startsWith("wrong") || a.result === "locked" ? "text-warn" : ""}>
                <td className="px-3 py-2">{formatDateTime(a.createdAt)}</td>
                <td className="px-3 py-2">
                  {a.orderId ? (
                    <Link href={`/admin/objednavky/${a.orderId}`} className="underline underline-offset-2">
                      {a.numberTried}
                    </Link>
                  ) : (
                    a.numberTried || "—"
                  )}
                </td>
                <td className="px-3 py-2">{RESULT_LABEL[a.result] ?? a.result}</td>
                <td className="px-3 py-2 font-mono text-xs">{a.ip ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
