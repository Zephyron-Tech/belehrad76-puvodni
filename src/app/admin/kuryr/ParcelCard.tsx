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

const btn = "min-h-10 flex-1 px-3 py-2 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40";
const primary = `${btn} bg-gold text-ink hover:bg-gold-light`;
const ghost = `${btn} border border-line text-cream hover:border-gold`;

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
  const showCourier = !p.courierName || !(isCourier && mine);
  const color = p.kind === "PICKUP" ? "#93b4ff" : p.kind === "PACKETA" ? "#fca5a5" : "#86efac";
  if (done && msg) {
    return (
      <article className="border border-line bg-panel p-2.5 text-sm">
        <p className="font-bold">č. {p.number}</p>
        <p role="status" className="mt-1.5 border border-ok/50 bg-ok/10 p-2">
          {msg.text}
        </p>
        <div className="mt-2 flex">
          <button className={`${btn} border border-gold text-gold-light`} onClick={() => router.refresh()}>
            Hotovo
          </button>
        </div>
      </article>
    );
  }
  const items = p.items.map((it) => `${it.quantity}× ${it.name}`).join(", ");
  return (
    <article data-mine={p.courierId === meId ? "true" : "false"} className="border border-line border-l-4 bg-panel p-2.5 text-sm" style={{ borderLeftColor: style.hex }}>
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-bold">
          <span style={{ color }}>
            {style.mark} {style.word}
          </span>{" "}
          <span className="text-base">#{p.number}</span>
        </p>
        <p className={`shrink-0 text-xs ${p.stale ? "font-bold text-warn" : "text-muted"}`}>{p.stale ? "⚠ " : ""}{p.waiting}</p>
      </div>
      <p className="mt-1">
        <span className="font-semibold">{p.customer}</span>
        {" · "}
        <a href={`tel:${p.phone.replace(/\s/g, "")}`} className="underline underline-offset-2">
          {p.phone}
        </a>
      </p>
      <p className="mt-0.5 text-xs text-muted">{items}</p>
      {p.address && <p className="mt-0.5 text-xs">{p.address}</p>}
      {p.packeta && (
        <p className="mt-0.5 text-xs">
          <strong>Doručit na: Zásilkovna</strong>
          {p.dropoff ? ` – ${p.dropoff}` : ""}
          {p.barcodes.length > 0 && <span className="text-muted"> · {p.barcodes.join(", ")}</span>}
        </p>
      )}
      <p className={`mt-1 text-xs ${isCourier && mine && !p.pickedUp ? "hidden" : ""}`}>
        {p.courierName && showCourier ? (
          <>
            Kurýr: <strong>{p.courierName}</strong>
          </>
        ) : !p.courierName ? (
          <span className="text-warn">Bez kurýra</span>
        ) : null}
        {p.pickedUp && <span className="text-ok">{showCourier ? " · " : ""}vyzvednuto v palírně {p.pickedUpAt}</span>}
      </p>
      {p.stale && <p role="alert" className="mt-1 text-xs font-semibold text-warn">Přes 2 dny v palírně bez kurýra!</p>}
      {p.refused && <p className="mt-1 text-xs text-danger">Vydání odmítnuto (např. není 18+) – řeší administrátor.</p>}
      {p.locked && <p className="mt-1 text-xs text-danger">Zamčeno po špatných PINech – odemkne administrátor.</p>}

      {msg && (
        <p role={msg.tone === "err" ? "alert" : "status"} className={`mt-2 border p-2 text-xs ${msg.tone === "err" ? "border-danger/60 text-danger" : "border-ok/50 bg-ok/10"}`}>
          {msg.text}
        </p>
      )}

      <div className="mt-2 flex flex-wrap gap-2">
        {isCourier ? (
          <>
            {!p.pickedUp && (
              <button className={primary} disabled={pending} onClick={() => run(() => pickUpAction(p.id))}>
                {pending ? "Pracuji…" : "Vyzvedl jsem v palírně"}
              </button>
            )}
            {mine && !p.pickedUp && (
              <button className={ghost} disabled={pending} onClick={() => run(() => releaseAction(p.id))}>
                Nevezu
              </button>
            )}
            {!mine && (
              <button className={ghost} disabled={pending} onClick={() => run(() => takeAction(p.id))}>
                {p.courierName ? "Převzít od ostatního" : "Rozvážím já"}
              </button>
            )}
          </>
        ) : (
          <div className="flex w-full gap-2">
            <select className="min-w-0 flex-1 border border-line bg-ink px-2 py-2 text-sm" value={pick} onChange={(e) => setPick(e.target.value ? Number(e.target.value) : "")}>
              <option value="">Přiřadit kurýra…</option>
              {couriers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <button className="border border-gold px-3 py-2 text-sm text-gold-light disabled:opacity-40" disabled={pending || pick === ""} onClick={() => run(() => takeAction(p.id, Number(pick)))}>
              Přiřadit
            </button>
            {p.courierId && !p.pickedUp && (
              <button className="border border-gold px-3 py-2 text-sm text-gold-light disabled:opacity-40" disabled={pending} onClick={() => run(() => pickUpAction(p.id))}>
                Vyzvednuto v palírně
              </button>
            )}
          </div>
        )}

        {!p.pickedUp ? null : p.packeta ? (
          <button className={`${primary} w-full`} disabled={pending} onClick={() => run(() => handToCarrierAction(p.id), undefined, true)}>
            {pending ? "Pracuji…" : "Odvezeno na Zásilkovnu"}
          </button>
        ) : !open ? (
          <button className={`${primary} w-full`} disabled={p.locked || !p.hasPin} onClick={() => setOpen(true)}>
            {p.hasPin ? "Předat zákazníkovi (PIN)" : "Chybí PIN"}
          </button>
        ) : null}
      </div>

      {open && p.pickedUp && !p.packeta && (
        <div className="mt-2 border border-line p-2">
          {!verified ? (
            <form
              className="flex items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                run(() => verifyPinAction(p.number, pin), (r) => setVerified(!!r.verified));
              }}
            >
              <label className="min-w-0 flex-1 text-xs text-muted">
                PIN od zákazníka (6 číslic)
                <input
                  value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={6}
                  className="mt-0.5 w-full border border-line bg-ink px-3 py-2 text-lg tracking-[0.3em] text-cream focus:border-gold focus:outline-none"
                />
              </label>
              <button className={`${primary} flex-none`} disabled={pending || pin.length !== 6}>
                {pending ? "…" : "Ověřit"}
              </button>
            </form>
          ) : (
            <div>
              <p className="border border-ok/50 bg-ok/10 p-2 text-xs">PIN je správný. Zkontrolujte doklad: zákazník musí mít 18 let.</p>
              <div className="mt-2 flex gap-2">
                <button className={primary} disabled={pending} onClick={() => run(() => issueAction(p.number, pin), undefined, true)}>
                  {pending ? "Pracuji…" : "Vydat"}
                </button>
                <button className={`${btn} border border-danger text-danger hover:bg-danger hover:text-ink`} disabled={pending} onClick={() => run(() => refusePinAction(p.number, pin), undefined, true)}>
                  Nevydat (není 18+)
                </button>
              </div>
            </div>
          )}
          <button
            className="mt-2 text-xs text-muted underline underline-offset-4"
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
    </article>
  );
}
