"use client";

import { useState, useTransition } from "react";
import { courierAdminAction, type ActionState } from "../../actions";

export type CourierRow = { id: number; name: string; login: string; active: boolean; autoFacr: boolean; autoPacketa: boolean; lastLogin: string | null };

const btn = "border border-gold px-3 py-2 text-sm text-gold-light hover:bg-gold hover:text-ink disabled:opacity-40";
const input = "border border-line bg-ink px-3 py-2 text-cream focus:border-gold focus:outline-none";

export function CourierAdmin({ rows }: { rows: CourierRow[] }) {
  const [state, setState] = useState<ActionState>(undefined);
  const [pending, start] = useTransition();

  const run = (data: Record<string, string>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(data)) fd.set(k, v);
    start(async () => setState(await courierAdminAction(undefined, fd)));
  };

  return (
    <div className="mt-6">
      {state?.error && (
        <p role="alert" className="mb-4 border border-danger/60 bg-danger/10 p-3 text-sm">
          {state.error}
        </p>
      )}
      {state?.ok && (
        <p role="status" className="mb-4 select-all border border-ok/50 bg-ok/10 p-3 text-sm">
          {state.ok}
        </p>
      )}

      {rows.length === 0 && (
        <div className="mb-6 border border-line p-4">
          <p>Zatím nejsou žádní kurýři.</p>
          <button className={`${btn} mt-3`} disabled={pending} onClick={() => run({ what: "seed" })}>
            Založit výchozí kurýry (Natálie, Jan Kukula, Jan Prudek, Václav Tichý)
          </button>
        </div>
      )}

      {rows.length > 0 && (
        <div className="overflow-x-auto border border-line">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-panel text-left text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Kurýr</th>
                <th className="px-3 py-2 font-medium">Přihlášení</th>
                <th className="px-3 py-2 font-medium">Naposledy</th>
                <th className="px-3 py-2 font-medium">FAČR</th>
                <th className="px-3 py-2 font-medium">Zásilkovna</th>
                <th className="px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((c) => (
                <tr key={c.id} className={c.active ? "" : "text-muted"}>
                  <td className="px-3 py-2 font-semibold">
                    {c.name}
                    {!c.active && " (vypnutý)"}
                  </td>
                  <td className="px-3 py-2 font-mono">{c.login}</td>
                  <td className="px-3 py-2">{c.lastLogin ?? "—"}</td>
                  <td className="px-3 py-2">
                    {c.autoFacr ? (
                      "▲ ano"
                    ) : (
                      <button className="underline underline-offset-2 disabled:opacity-40" disabled={pending || !c.active} onClick={() => run({ what: "facr", id: String(c.id) })}>
                        nastavit
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {c.autoPacketa ? (
                      "■ ano"
                    ) : (
                      <button className="underline underline-offset-2 disabled:opacity-40" disabled={pending || !c.active} onClick={() => run({ what: "packeta", id: String(c.id) })}>
                        nastavit
                      </button>
                    )}
                  </td>
                  <td className="space-x-2 px-3 py-2 text-right">
                    <button className={btn} disabled={pending} onClick={() => run({ what: "password", id: String(c.id) })}>
                      Nové heslo
                    </button>
                    <button className={btn} disabled={pending} onClick={() => run({ what: c.active ? "disable" : "enable", id: String(c.id) })}>
                      {c.active ? "Vypnout" : "Zapnout"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <AddCourier pending={pending} run={run} />
    </div>
  );
}

function AddCourier({ pending, run }: { pending: boolean; run: (d: Record<string, string>) => void }) {
  const [name, setName] = useState("");
  const [login, setLogin] = useState("");
  return (
    <form
      className="mt-8 flex flex-wrap items-end gap-3 border border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        run({ what: "create", name, login });
        setName("");
        setLogin("");
      }}
    >
      <label className="text-sm text-muted">
        Jméno
        <input className={`${input} mt-1 block`} value={name} onChange={(e) => setName(e.target.value)} required />
      </label>
      <label className="text-sm text-muted">
        Přihlašovací jméno
        <input className={`${input} mt-1 block`} value={login} onChange={(e) => setLogin(e.target.value)} required placeholder="např. petr" />
      </label>
      <button className={btn} disabled={pending}>
        Přidat kurýra (heslo se vygeneruje)
      </button>
    </form>
  );
}
