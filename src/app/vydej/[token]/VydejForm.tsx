"use client";

import { useState, useTransition } from "react";
import { issueAction, refuseAction, verifyAction, type VydejOrder, type VydejResult } from "./actions";

const inputCls = "mt-1 w-full border border-line bg-panel px-4 py-3 text-lg text-cream focus:border-gold focus:outline-none";
const bigBtn = "w-full px-4 py-4 text-base font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-40";

export function VydejForm({ token }: { token: string }) {
  const [number, setNumber] = useState("");
  const [pin, setPin] = useState("");
  const [order, setOrder] = useState<VydejOrder | null>(null);
  const [result, setResult] = useState<VydejResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const reset = () => {
    setNumber("");
    setPin("");
    setOrder(null);
    setResult(null);
    setError(null);
  };

  /** Odešle akci; tlačítka jsou po dobu práce vypnutá, takže dvojklik nic neudělá. */
  const run = (fn: (t: string, n: string, p: string) => Promise<VydejResult>, after: (r: VydejResult) => void) => {
    setError(null);
    start(async () => {
      try {
        const r = await fn(token, number, pin);
        if (r.error) setError(r.error);
        else after(r);
      } catch {
        setError("Spojení se serverem selhalo. Nevydávejte nic – zkuste to znovu.");
      }
    });
  };

  if (result?.message) {
    return (
      <div className="mt-6">
        <p role="status" className={`border p-4 text-base ${result.tone === "ok" ? "border-ok/50 bg-ok/10" : "border-line bg-panel"}`}>
          {result.message}
        </p>
        <button className={`${bigBtn} mt-4 border border-gold text-gold-light hover:bg-gold hover:text-ink`} onClick={reset}>
          Další objednávka
        </button>
      </div>
    );
  }

  if (order) {
    return (
      <div className="mt-6">
        <p className="border border-ok/50 bg-ok/10 p-3 text-sm">PIN je správný.</p>
        <h2 className="mt-4 font-serif text-2xl font-bold text-gold">Objednávka {order.number}</h2>
        <p className="mt-1">{order.customer}</p>
        <p className="text-sm text-muted">{order.delivery}</p>
        <ul className="mt-4 space-y-2">
          {order.items.map((it, i) => (
            <li key={i} className="border border-line p-3 text-base">
              <strong>{it.quantity}×</strong> {it.name}
            </li>
          ))}
        </ul>
        {order.alreadyDone ? (
          <p role="alert" className="mt-4 border border-warn/60 p-3 text-warn">
            Tato objednávka už byla vydána. Nevydávejte ji znovu.
          </p>
        ) : (
          <>
            <p className="mt-4 text-sm text-muted">Zkontrolujte doklad totožnosti: zákazník musí mít 18 let.</p>
            <button className={`${bigBtn} mt-3 bg-gold text-ink hover:bg-gold-light`} disabled={pending} onClick={() => run(issueAction, setResult)}>
              {pending ? "Pracuji…" : "Vydat objednávku"}
            </button>
            <button
              className={`${bigBtn} mt-3 border border-danger text-danger hover:bg-danger hover:text-ink`}
              disabled={pending}
              onClick={() => run(refuseAction, setResult)}
            >
              Nevydat (není 18+)
            </button>
          </>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
        <button className="mt-6 text-sm text-muted underline underline-offset-4" onClick={reset} disabled={pending}>
          Zpět
        </button>
      </div>
    );
  }

  return (
    <form
      className="mt-6"
      onSubmit={(e) => {
        e.preventDefault();
        run(verifyAction, (r) => r.order && setOrder(r.order));
      }}
    >
      <label className="block text-sm text-muted">
        Číslo objednávky
        <input value={number} onChange={(e) => setNumber(e.target.value)} inputMode="numeric" autoComplete="off" className={inputCls} />
      </label>
      <label className="mt-4 block text-sm text-muted">
        PIN od zákazníka (6 číslic)
        <input
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          className={`${inputCls} tracking-[0.4em]`}
        />
      </label>
      {error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      )}
      <button className={`${bigBtn} mt-5 bg-gold text-ink hover:bg-gold-light`} disabled={pending || !number.trim() || pin.length !== 6}>
        {pending ? "Ověřuji…" : "Ověřit PIN"}
      </button>
    </form>
  );
}
