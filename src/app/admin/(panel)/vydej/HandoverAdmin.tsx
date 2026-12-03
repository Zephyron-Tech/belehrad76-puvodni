"use client";

import { useEffect, useState, useTransition } from "react";
import { handoverAdminAction, type ActionState } from "../../actions";

export type WaitingOrder = {
  id: number;
  number: string;
  customer: string;
  delivery: string;
  pin: string | null;
  locked: boolean;
  failed: number;
  refusedAt: string | null;
  since: string;
  state: string;
};

const btn = "border border-gold px-3 py-2 text-sm text-gold-light hover:bg-gold hover:text-ink disabled:opacity-40";

export function HandoverAdmin({ link, rows, missingCount }: { link: string | null; rows: WaitingOrder[]; missingCount: number }) {
  const [state, setState] = useState<ActionState>(undefined);
  const [pending, start] = useTransition();
  const [copied, setCopied] = useState(false);
  const [actor, setActor] = useState("");
  useEffect(() => {
    try {
      setActor(localStorage.getItem("expedice.actor") ?? "");
    } catch {}
  }, []);

  const run = (what: string, orderId?: number, confirmText?: string) => {
    if (confirmText && !confirm(confirmText)) return;
    const form = new FormData();
    form.set("what", what);
    form.set("actor", actor);
    if (orderId) form.set("orderId", String(orderId));
    setState(undefined);
    start(async () => {
      try {
        setState(await handoverAdminAction(undefined, form));
      } catch {
        setState({ error: "Spojení se serverem selhalo. Obnovte stránku a zkontrolujte stav." });
      }
    });
  };

  return (
    <div>
      <section className="mt-6 border border-line bg-panel p-4 sm:p-5">
        <h2 className="font-serif text-lg font-bold text-gold">Odkaz na výdejní stránku</h2>
        {link ? (
          <>
            <p className="mt-2 break-all font-mono text-sm text-gold-light">{link}</p>
            <p className="mt-1 text-xs text-muted">Pošlete ho jen lidem, kteří vydávají objednávky. Kdokoli s odkazem může zadávat PINy.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                className={btn}
                onClick={() => {
                  navigator.clipboard?.writeText(link).then(() => setCopied(true)).catch(() => {});
                }}
              >
                {copied ? "Zkopírováno" : "Zkopírovat odkaz"}
              </button>
              <button
                className={btn}
                disabled={pending}
                onClick={() => run("rotate", undefined, "Starý odkaz přestane okamžitě platit. Opravdu vytvořit nový?")}
              >
                Zneplatnit a vytvořit nový odkaz
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="mt-2 text-sm text-muted">Výdejní stránka je zatím vypnutá (odkaz neexistuje).</p>
            <button className={`${btn} mt-3`} disabled={pending} onClick={() => run("rotate")}>
              Vytvořit odkaz
            </button>
          </>
        )}
      </section>

      {missingCount > 0 && (
        <section className="mt-6 border border-warn/60 bg-panel p-4 sm:p-5">
          <h2 className="font-serif text-lg font-bold text-warn">Starší objednávky bez PINu: {missingCount}</h2>
          <p className="mt-1 text-sm text-muted">
            Tyto objednávky už jsou připravené k převzetí / u kurýra, ale vznikly před zavedením PINu. Tlačítko každé vystaví PIN a pošle ho zákazníkovi e-mailem.
          </p>
          <button
            className={`${btn} mt-3`}
            disabled={pending}
            onClick={() => run("backfill", undefined, `Odešle ${missingCount} zákazníkům e-mail s PINem. Pokračovat?`)}
          >
            Doplnit PIN a rozeslat e-maily ({missingCount})
          </button>
        </section>
      )}

      {state && (
        <p role={state.error ? "alert" : "status"} className={`mt-4 text-sm ${state.error ? "text-danger" : "text-ok"}`}>
          {state.error ?? state.ok}
        </p>
      )}

      <h2 className="mt-8 font-serif text-xl font-bold text-gold">Zaplacené objednávky k vydání ({rows.length})</h2>
      <div className="mt-3 overflow-x-auto border border-line">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-panel text-left text-muted">
            <tr>
              <th className="px-3 py-2 font-medium">Objednávka</th>
              <th className="px-3 py-2 font-medium">Zákazník</th>
              <th className="px-3 py-2 font-medium">Způsob</th>
              <th className="px-3 py-2 font-medium">Stav</th>
              <th className="px-3 py-2 font-medium">PIN</th>
              <th className="px-3 py-2 font-medium">Akce</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted">
                  Žádná zaplacená objednávka nečeká.
                </td>
              </tr>
            )}
            {rows.map((o) => (
              <tr key={o.id}>
                <td className="px-3 py-2">
                  <a href={`/admin/objednavky/${o.id}`} className="font-semibold text-gold-light underline underline-offset-2">
                    {o.number}
                  </a>
                  <span className="block text-xs text-muted">od {o.since}</span>
                </td>
                <td className="px-3 py-2">{o.customer}</td>
                <td className="px-3 py-2">{o.delivery}</td>
                <td className="px-3 py-2">{o.state}</td>
                <td className="px-3 py-2">
                  {o.pin ? <span className="font-mono">{o.pin}</span> : <span className="text-warn">chybí</span>}
                  {o.locked && <span className="block text-xs text-danger">ZAMČENO po {o.failed} špatných pokusech</span>}
                  {!o.locked && o.failed > 0 && <span className="block text-xs text-warn">špatných pokusů: {o.failed}</span>}
                  {o.refusedAt && <span className="block text-xs text-warn">nevydáno ({o.refusedAt})</span>}
                </td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-2">
                    {(o.locked || o.failed > 0) && (
                      <button className={btn} disabled={pending} onClick={() => run("unlock", o.id)}>
                        Odemknout
                      </button>
                    )}
                    <button
                      className={btn}
                      disabled={pending}
                      onClick={() => run("newpin", o.id, `Vystavit ${o.pin ? "nový " : ""}PIN a poslat ho zákazníkovi e-mailem?`)}
                    >
                      {o.pin ? "Nový PIN + e-mail" : "Přidělit PIN + e-mail"}
                    </button>
                    <button
                      className={btn}
                      disabled={pending}
                      onClick={() => run("newpin_nomail", o.id, `${o.pin ? "Vystavit nový PIN" : "Přidělit PIN"} bez e-mailu? PIN uvidíte v tabulce.`)}
                    >
                      {o.pin ? "Nový PIN bez e-mailu" : "Přidělit PIN bez e-mailu"}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
