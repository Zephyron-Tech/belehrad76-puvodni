"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { DELIVERY_STYLE } from "@/lib/delivery-style";
import { handToCarrierAction, issueAction, pickUpAction, refusePinAction, releaseAction, takeAction, verifyPinAction, type KuryrResult } from "./actions";

export type Parcel = {
  id: number;
  number: string;
  kind: "PICKUP" | "SHIPPING" | "PACKETA";
  barcodes: string[];
  dropoff: string | null;
  packeta: boolean;
  pickedUp: boolean;
  pickedUpAt: string | null;
  customer: string;
  phone: string;
  address: string | null;
  items: { name: string; quantity: number }[];
  since: string;
  waiting: string;
  stale: boolean;
  courierId: number | null;
  courierName: string | null;
  locked: boolean;
  refused: boolean;
  hasPin: boolean;
};

const btn = "w-full px-4 py-3 text-base font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-40";

export function ParcelCard({ parcel: p, isCourier, meId, couriers }: { parcel: Parcel; isCourier: boolean; meId: number; couriers: { id: number; name: string }[] }) {
  const router = useRouter();
  const style = DELIVERY_STYLE[p.kind];
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState("");
  const [verified, setVerified] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const [pick, setPick] = useState<number | "">("");

  const [done, setDone] = useState(false);
  const run = (fn: () => Promise<KuryrResult>, after?: (r: KuryrResult) => void, final = false) => {
    setMsg(null);
    start(async () => {
      try {
        const r = await fn();
        if (r.error) setMsg({ text: r.error, tone: "err" });
        else {
          if (r.ok) setMsg({ text: r.ok, tone: "ok" });
          after?.(r);
          // po vydání / odmítnutí karta zůstane s potvrzením, seznam se obnoví až tlačítkem
          if (final) setDone(true);
          else router.refresh();
        }
      } catch {
        setMsg({ text: "Spojení selhalo. Nic nevydávejte – zkuste to znovu.", tone: "err" });
      }
    });
  };

  const mine = p.courierId === meId;
  if (done && msg) {
    return (
      <article className="border-2 border-line bg-panel p-4">
        <p className="text-lg font-bold">č. {p.number}</p>
        <p role="status" className="mt-2 border border-ok/50 bg-ok/10 p-3">
          {msg.text}
        </p>
        <button className={`${btn} mt-3 border border-gold text-gold-light`} onClick={() => router.refresh()}>
          Hotovo
        </button>
      </article>
    );
  }
  return (
    <article className="border-2 bg-panel p-4" style={{ borderColor: style.hex }}>
      <div className="flex items-start justify-between gap-3">
        <p className="text-2xl font-extrabold" style={{ color: p.kind === "PICKUP" ? "#93b4ff" : p.kind === "PACKETA" ? "#fca5a5" : "#86efac" }}>
          {style.mark} {style.word}
        </p>
        <p className="text-right text-xl font-bold">č. {p.number}</p>
      </div>
      <p className="mt-2 text-lg font-semibold">{p.customer}</p>
      <p className="text-base">
        <a href={`tel:${p.phone.replace(/\s/g, "")}`} className="underline underline-offset-4">
          {p.phone}
        </a>
      </p>
      {p.address && <p className="text-base text-muted">{p.address}</p>}
      {p.packeta && (
        <p className="mt-1 text-base">
          <strong>Doručit na: Zásilkovna</strong>
          {p.dropoff ? ` – ${p.dropoff}` : ""}
          {p.barcodes.length > 0 && <span className="block text-sm text-muted">Zásilky: {p.barcodes.join(", ")}</span>}
        </p>
      )}
      <ul className="mt-3 space-y-1">
        {p.items.map((it, i) => (
          <li key={i} className="text-base">
            <strong>{it.quantity}×</strong> {it.name}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-sm text-muted">
        V palírně od {p.since} ({p.waiting})
      </p>
      {p.stale && (
        <p role="alert" className="mt-2 border border-warn/60 p-2 text-sm text-warn">
          Čeká v palírně déle než 2 dny a nemá kurýra!
        </p>
      )}
      {p.refused && <p className="mt-2 border border-danger/60 p-2 text-sm text-danger">Vydání bylo odmítnuto (např. není 18+). Řeší administrátor.</p>}
      {p.locked && <p className="mt-2 border border-danger/60 p-2 text-sm text-danger">Zamčeno po špatných PINech. Odemkne administrátor.</p>}
      {p.pickedUp && <p className="mt-2 text-sm text-ok">Vyzvednuto v palírně {p.pickedUpAt}. Zákazník byl informován e-mailem.</p>}
      <p className="mt-2 text-sm">{p.courierName ? <>Kurýr: <strong>{p.courierName}</strong></> : <span className="text-warn">Bez kurýra</span>}</p>

      {msg && (
        <p role={msg.tone === "err" ? "alert" : "status"} className={`mt-3 border p-3 text-sm ${msg.tone === "err" ? "border-danger/60 text-danger" : "border-ok/50 bg-ok/10"}`}>
          {msg.text}
        </p>
      )}

      <div className="mt-4 space-y-3">
        {isCourier ? (
          <>
            {!p.pickedUp && (
              <button className={`${btn} bg-gold text-ink hover:bg-gold-light`} disabled={pending} onClick={() => run(() => pickUpAction(p.id))}>
                {pending ? "Pracuji…" : "Vyzvedl jsem v palírně"}
              </button>
            )}
            {mine && !p.pickedUp && (
              <button className={`${btn} border border-line text-cream hover:border-gold`} disabled={pending} onClick={() => run(() => releaseAction(p.id))}>
                Už ji nevezu
              </button>
            )}
            {!mine && (
              <button className={`${btn} border border-line text-cream hover:border-gold`} disabled={pending} onClick={() => run(() => takeAction(p.id))}>
                {p.courierName ? "Převzít od ostatního – rozvážím já" : "Rozvážím já (zatím nevyzvedávám)"}
              </button>
            )}
          </>
        ) : (
          <div className="flex gap-2">
            <select className="flex-1 border border-line bg-ink px-2 py-2" value={pick} onChange={(e) => setPick(e.target.value ? Number(e.target.value) : "")}>
              <option value="">Přiřadit kurýra…</option>
              {couriers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <button className="border border-gold px-4 py-2 text-gold-light disabled:opacity-40" disabled={pending || pick === ""} onClick={() => run(() => takeAction(p.id, Number(pick)))}>
              Přiřadit
            </button>
          </div>
        )}

        {!isCourier && p.courierId && !p.pickedUp && (
          <button className="w-full border border-gold px-4 py-2 text-gold-light disabled:opacity-40" disabled={pending} onClick={() => run(() => pickUpAction(p.id))}>
            Potvrdit vyzvednutí za kurýra
          </button>
        )}
        {!p.pickedUp ? (
          <p className="text-sm text-muted">Předání zákazníkovi je možné po vyzvednutí v palírně.</p>
        ) : p.packeta ? (
          <button className={`${btn} border border-ok/60 text-cream hover:bg-ok/20`} disabled={pending} onClick={() => run(() => handToCarrierAction(p.id), undefined, true)}>
            {pending ? "Pracuji…" : "Odvezeno na Zásilkovnu"}
          </button>
        ) : !open ? (
          <button className={`${btn} border border-ok/60 text-cream hover:bg-ok/20`} disabled={p.locked || !p.hasPin} onClick={() => setOpen(true)}>
            {p.hasPin ? "Předat zákazníkovi (PIN)" : "Chybí PIN – řeší administrátor"}
          </button>
        ) : (
          <div className="border border-line p-3">
            {!verified ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  run(() => verifyPinAction(p.number, pin), (r) => setVerified(!!r.verified));
                }}
              >
                <label className="block text-sm text-muted">
                  PIN od zákazníka (6 číslic)
                  <input
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={6}
                    className="mt-1 w-full border border-line bg-ink px-4 py-3 text-xl tracking-[0.4em] text-cream focus:border-gold focus:outline-none"
                  />
                </label>
                <button className={`${btn} mt-3 bg-gold text-ink hover:bg-gold-light`} disabled={pending || pin.length !== 6}>
                  {pending ? "Ověřuji…" : "Ověřit PIN"}
                </button>
              </form>
            ) : (
              <div>
                <p className="border border-ok/50 bg-ok/10 p-3 text-sm">PIN je správný. Zkontrolujte doklad totožnosti: zákazník musí mít 18 let.</p>
                <button className={`${btn} mt-3 bg-gold text-ink hover:bg-gold-light`} disabled={pending} onClick={() => run(() => issueAction(p.number, pin), undefined, true)}>
                  {pending ? "Pracuji…" : "Vydat zásilku"}
                </button>
                <button className={`${btn} mt-3 border border-danger text-danger hover:bg-danger hover:text-ink`} disabled={pending} onClick={() => run(() => refusePinAction(p.number, pin), undefined, true)}>
                  Nevydat (není 18+)
                </button>
              </div>
            )}
            <button
              className="mt-3 text-sm text-muted underline underline-offset-4"
              disabled={pending}
              onClick={() => {
                setOpen(false);
                setVerified(false);
                setPin("");
              }}
            >
              Zrušit
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
