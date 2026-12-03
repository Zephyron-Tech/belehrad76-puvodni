"use client";

import { useEffect, useState, useTransition } from "react";
import type { PackStatus } from "@prisma/client";
import { DELIVERY_STYLE } from "@/lib/delivery-style";
import { packStepAction, type ActionState } from "../../actions";

export type PackCardOrder = {
  id: number;
  number: string;
  customer: string;
  delivery: "PACKETA" | "SHIPPING" | "PICKUP";
  phone: string;
  destination: string;
  items: { name: string; quantity: number; type: "BOX" | "BOTTLE" }[];
  note: string | null;
  status: PackStatus;
  barcodes: string[];
  carrier: string | null;
  trackingNumber: string | null;
  parcels: number;
  missingParcels: number;
  paidAt: string;
};

const ACTOR_KEY = "expedice.actor";
const readActor = () => {
  try {
    return localStorage.getItem(ACTOR_KEY) ?? "";
  } catch {
    return "";
  }
};

/** Jméno skladníka se pamatuje v prohlížeči a ukládá se do historie objednávek (účet je společný). */
export function ActorInput() {
  const [v, setV] = useState("");
  useEffect(() => setV(readActor()), []);
  return (
    <label className="block text-xs text-muted">
      Vaše jméno (do historie)
      <input
        value={v}
        maxLength={40}
        onChange={(e) => {
          setV(e.target.value);
          try {
            localStorage.setItem(ACTOR_KEY, e.target.value);
          } catch {}
        }}
        className="mt-1 block w-44 border border-line bg-ink px-3 py-2 text-sm text-cream focus:border-gold focus:outline-none"
      />
    </label>
  );
}

const STEPS: Record<PackCardOrder["delivery"], string[]> = {
  PACKETA: ["Zkontrolovat", "Zásilka", "Štítek", "Na palírně"],
  SHIPPING: ["Zkontrolovat", "Štítek", "Nalepit", "Na palírně"],
  PICKUP: ["Zkontrolovat", "Štítek", "Nalepit", "Na palírně"],
};
const stepIndex = (o: PackCardOrder) => {
  switch (o.status) {
    case "NEW":
      return 0;
    case "CHECKED":
    case "CREATING":
    case "UNCERTAIN":
      return 1;
    case "CREATED":
      return 2;
    default:
      return 3;
  }
};

const HAND_LABEL: Record<PackCardOrder["delivery"], string> = {
  PACKETA: "Připraveno na palírně",
  SHIPPING: "Připraveno na palírně",
  PICKUP: "Připraveno na palírně",
};
const HAND_CONFIRM: Record<PackCardOrder["delivery"], string> = {
  PACKETA: "Balík přejde do přehledu kurýrů, který ho odveze na Zásilkovnu. Zákazníkovi odejde e-mail, že balík je na cestě. Opravdu je balík připravený?",
  SHIPPING: "Zásilka přejde do přehledu kurýrů. Zákazník dostane e-mail s PINem a lhůtou až ve chvíli, kdy ji převezme kurýr. Opravdu je připravená?",
  PICKUP: "Zásilka přejde do přehledu kurýrů (FAČR). Zákazník dostane e-mail s PINem a lhůtou až ve chvíli, kdy ji převezme kurýr. Opravdu je připravená?",
};

const bigBtn =
  "w-full bg-gold px-4 py-5 text-xl font-bold text-ink transition-colors hover:bg-gold-light disabled:cursor-not-allowed disabled:opacity-40";
const ghostBtn = "w-full border-2 border-gold px-4 py-4 text-lg font-semibold text-gold-light hover:bg-gold hover:text-ink disabled:opacity-40";
const inputCls = "mt-1 w-full border border-line bg-ink px-3 py-2 text-sm text-cream focus:border-gold focus:outline-none";

export function PackCard({ order: o, apiReady }: { order: PackCardOrder; apiReady: boolean }) {
  const [state, setState] = useState<ActionState>(undefined);
  const [pending, start] = useTransition();
  const [checked, setChecked] = useState<boolean[]>(() => o.items.map(() => false));
  const [barcodes, setBarcodes] = useState("");
  const [labelOpened, setLabelOpened] = useState(false);
  const [confirmHand, setConfirmHand] = useState(false);

  /** Spustí krok; tlačítka jsou po dobu práce vypnutá, takže dvojklik nic neudělá. */
  const run = (step: string, extra: Record<string, string> = {}) => {
    const form = new FormData();
    form.set("orderId", String(o.id));
    form.set("step", step);
    form.set("expectedPack", o.status);
    form.set("actor", readActor());
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    setState(undefined);
    start(async () => {
      try {
        setState(await packStepAction(undefined, form));
      } catch {
        setState({ error: "Spojení se serverem selhalo. Neklikejte znovu – obnovte stránku a zkontrolujte stav objednávky." });
      }
    });
  };

  const style = DELIVERY_STYLE[o.delivery];
  const idx = stepIndex(o);
  const labelHref = o.delivery === "PACKETA" ? `/admin/zasilkovna/stitek/${o.id}` : `/admin/expedice/stitek/${o.id}`;
  const uncertain = o.status === "UNCERTAIN";
  const allChecked = checked.every(Boolean);

  return (
    <article className={`overflow-hidden border-4 bg-panel ${uncertain ? "border-danger" : ""}`} style={uncertain ? undefined : { borderColor: style.hex }}>
      {/* Obrovský nápis způsobu doručení – poznat na první pohled i bez brýlí */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 text-white" style={{ backgroundColor: style.hex }} aria-label={`Způsob doručení: ${style.word}`}>
        <span className="text-4xl font-extrabold tracking-wide sm:text-5xl">
          <span aria-hidden="true">{style.mark} </span>
          {style.word}
        </span>
        <span className="text-right text-sm font-semibold leading-tight sm:text-base">{style.sub}</span>
      </div>
      <div className="p-4 sm:p-5">
      <header>
        <a href={`/admin/objednavky/${o.id}`} className="font-serif text-4xl font-bold text-gold">
          #{o.number}
        </a>
        <p className="mt-1 text-xl font-semibold">{o.customer}</p>
        <p className="text-xl font-semibold whitespace-nowrap">{o.phone}</p>
      </header>

      <ol className="mt-4 grid grid-cols-4 gap-1 text-center text-xs font-semibold sm:text-sm" aria-label="Postup">
        {STEPS[o.delivery].map((s, i) => (
          <li key={s} className={`border-t-4 pt-1 ${i < idx ? "border-ok text-ok" : i === idx ? "border-gold text-gold-light" : "border-line text-muted"}`}>
            {i + 1}. {s}
          </li>
        ))}
      </ol>

      <div className="mt-4 text-lg">
        <p className="text-sm text-muted">Doručit na:</p>
        <p className="font-bold">{o.destination || "—"}</p>
        {o.note && <p className="mt-2 border border-warn/50 p-2 text-base text-warn">Poznámka zákazníka: {o.note}</p>}
      </div>

      <div className="mt-4">
        {o.status === "NEW" && (
          <>
            <p className="text-base text-muted">Zabalte a odškrtněte, že je všechno v krabici:</p>
            <ul className="mt-2 space-y-2">
              {o.items.map((it, i) => (
                <li key={i}>
                  <label className="flex cursor-pointer items-center gap-3 border-2 border-line p-4 text-xl">
                    <input
                      type="checkbox"
                      checked={checked[i]}
                      onChange={(e) => setChecked((c) => c.map((v, j) => (j === i ? e.target.checked : v)))}
                      className="h-8 w-8 accent-[var(--gold)]"
                    />
                    <span>
                      <strong>{it.quantity}×</strong> {it.name}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <button className={`${bigBtn} mt-3`} disabled={pending || !allChecked} onClick={() => run("check")}>
              1. Vše je v krabici
            </button>
          </>
        )}

        {o.status === "CHECKED" && o.delivery === "PACKETA" && (
          <>
            <p className="text-sm text-muted">
              {o.missingParcels > 1 || o.parcels > 1 ? `Objednávka se pošle ve ${o.parcels} zásilkách. ` : ""}
              Tlačítko založí zásilku v Zásilkovně jen jednou.
            </p>
            <button className={`${bigBtn} mt-3`} disabled={pending || !apiReady} onClick={() => run("create")}>
              {pending ? "Zakládám…" : "2. Vytvořit zásilku v Zásilkovně"}
            </button>
          </>
        )}

        {o.status === "CHECKED" && o.delivery !== "PACKETA" && (
          <>
            <p className="text-sm text-muted">
              {o.delivery === "PICKUP"
                ? "Osobní převzetí na FAČR: vytvoříte štítek Bělehrad se jménem a telefonem zákazníka."
                : "Vlastní kurýr: vytvoříte štítek Bělehrad s adresou, jménem a telefonem zákazníka."}
            </p>
            <button className={`${bigBtn} mt-3`} disabled={pending} onClick={() => run("create")}>
              2. Vytvořit štítek Bělehrad
            </button>
          </>
        )}

        {o.status === "CREATING" && <p className="text-sm text-warn">Zásilka se právě zakládá… obnovte stránku za chvíli.</p>}

        {uncertain && (
          <div className="border border-danger/60 p-3 text-sm">
            <p className="font-bold text-danger">Pozor: nevíme, jestli zásilka v Zásilkovně vznikla.</p>
            <p className="mt-1 text-muted">
              NEZKOUŠEJTE ji vytvářet znovu. Otevřete klientskou sekci Zásilkovny a podívejte se, jestli tam je zásilka s číslem{" "}
              <strong className="text-cream">{o.number}</strong>.
            </p>
            <label className="mt-3 block text-xs text-muted">
              Je tam → opište číslo zásilky (Z…){o.missingParcels > 1 ? `, ${o.missingParcels}× oddělené čárkou` : ""}
              <input value={barcodes} onChange={(e) => setBarcodes(e.target.value)} placeholder="Z1234567890" className={inputCls} />
            </label>
            <button className={`${ghostBtn} mt-2`} disabled={pending || !barcodes.trim()} onClick={() => run("resolve_exists", { barcodes })}>
              Zásilka tam je – použít toto číslo
            </button>
            <button
              className={`${ghostBtn} mt-2 border-danger text-danger hover:bg-danger hover:text-ink`}
              disabled={pending}
              onClick={() => confirm("Opravdu v Zásilkovně žádná zásilka k této objednávce není?") && run("resolve_missing")}
            >
              Zásilka tam není – povolit založení znovu
            </button>
          </div>
        )}

        {o.status === "CREATED" && (
          <>
            {o.delivery === "PACKETA" && <p className="font-mono text-sm text-gold-light">{o.barcodes.join(", ")}</p>}
            <a
              href={labelHref}
              target="_blank"
              rel="noreferrer"
              onClick={() => setLabelOpened(true)}
              className={`${ghostBtn} mt-3 block text-center`}
            >
              Otevřít štítek (PDF) a vytisknout
            </a>
            <button className={`${bigBtn} mt-3`} disabled={pending || !labelOpened} onClick={() => run("label")}>
              3. Štítek je nalepený na krabici
            </button>
            {!labelOpened && <p className="mt-1 text-sm text-muted">Nejdřív otevřete štítek.</p>}
            {o.delivery === "PACKETA" && (
              <a href={`/admin/expedice/stitek/${o.id}`} target="_blank" rel="noreferrer" className="mt-3 block text-center text-base text-gold-light underline underline-offset-4">
                + Velká nálepka „ZÁSILKOVNA“ (rozlišení na polici)
              </a>
            )}
          </>
        )}

        {o.status === "LABEL_PRINTED" && (
          <>
            {o.delivery === "PACKETA" && <p className="font-mono text-sm text-gold-light">{o.barcodes.join(", ")}</p>}
            <a href={labelHref} target="_blank" rel="noreferrer" className="mt-1 inline-block text-sm text-gold-light underline underline-offset-2">
              Znovu otevřít štítek
            </a>
            {!confirmHand ? (
              <button className={`${bigBtn} mt-3`} disabled={pending} onClick={() => setConfirmHand(true)}>
                4. {HAND_LABEL[o.delivery]}
              </button>
            ) : (
              <div className="mt-3 border border-gold p-3">
                <p className="text-sm">{HAND_CONFIRM[o.delivery]}</p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <button className={bigBtn} disabled={pending} onClick={() => run("handover")}>
                    Ano
                  </button>
                  <button className={ghostBtn} disabled={pending} onClick={() => setConfirmHand(false)}>
                    Zpět
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {state && (
        <p role={state.error ? "alert" : "status"} className={`mt-3 text-sm ${state.error ? "text-danger" : "text-ok"}`}>
          {state.error ?? state.ok}
        </p>
      )}
      <p className="mt-3 text-xs text-muted">Zaplaceno {o.paidAt}</p>
      </div>
    </article>
  );
}
