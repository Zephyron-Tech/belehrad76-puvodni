"use client";

import { useActionState, useState } from "react";
import { balanceAction, editOrderAction, type ActionState } from "../../../actions";

const inputCls = "mt-1 w-full border border-line bg-ink px-3 py-2 text-sm text-cream focus:border-gold focus:outline-none";
const smallCls = "w-full border border-line bg-ink px-2 py-1 text-sm text-cream focus:border-gold focus:outline-none";

type Line = { id?: number; productId: number; name: string; quantity: number; unitPriceCzk: number };
type Delivery = "SHIPPING" | "PACKETA" | "PICKUP";

export type EditableOrder = {
  orderId: number;
  customer: { firstName: string; lastName: string; email: string; phone: string };
  deliveryMethod: Delivery;
  address: { street: string; city: string; zip: string };
  packetaPoint: { id: string; name: string; address: string };
  shippingCzk: number;
  items: Line[];
  /** Produkty, které lze přidat (ještě nejsou v objednávce) */
  products: { id: number; name: string; priceCzk: number; limited: boolean }[];
  /** Doporučená cena dopravy podle ceníku pro každý způsob doručení (null = pro tento obsah není) */
  suggestedShipping: Record<Delivery, number | null>;
  /** Důvod, proč nejde upravit (jinak null) */
  blockedReason: string | null;
};

const DELIVERY_OPTIONS: [Delivery, string][] = [
  ["SHIPPING", "Kurýr na adresu"],
  ["PACKETA", "Zásilkovna – výdejní místo"],
  ["PICKUP", "Osobní převzetí na FAČR"],
];

const czk = (n: number) => `${new Intl.NumberFormat("cs-CZ").format(n)} Kč`;

export function EditOrderForm({ order }: { order: EditableOrder }) {
  const [state, action, pending] = useActionState(editOrderAction, undefined);
  const [open, setOpen] = useState(false);
  const [customer, setCustomer] = useState(order.customer);
  const [delivery, setDelivery] = useState<Delivery>(order.deliveryMethod);
  const [address, setAddress] = useState(order.address);
  const [point, setPoint] = useState(order.packetaPoint);
  const [shipping, setShipping] = useState(String(order.shippingCzk));
  const [lines, setLines] = useState<Line[]>(order.items);
  const [add, setAdd] = useState("");
  const [actor, setActor] = useState("");

  const shippingNum = Number.parseInt(shipping, 10);
  const itemsTotal = lines.reduce((s, l) => s + l.unitPriceCzk * l.quantity, 0);
  const total = itemsTotal + (Number.isFinite(shippingNum) ? shippingNum : 0);
  const inOrder = new Set(lines.map((l) => l.productId));
  const addable = order.products.filter((p) => !inOrder.has(p.id));

  const payload = JSON.stringify({
    customer,
    deliveryMethod: delivery,
    address: delivery === "SHIPPING" ? address : undefined,
    packetaPoint: delivery === "PACKETA" ? point : undefined,
    shippingCzk: Number.isFinite(shippingNum) ? shippingNum : -1,
    items: lines.map((l) => (l.id ? { id: l.id, quantity: l.quantity, unitPriceCzk: l.unitPriceCzk } : { productId: l.productId, quantity: l.quantity, unitPriceCzk: l.unitPriceCzk })),
  });

  if (order.blockedReason) {
    return (
      <section className="border border-line bg-panel p-5">
        <h2 className="font-serif text-lg font-bold text-gold">Upravit objednávku</h2>
        <p className="mt-2 text-sm text-muted">{order.blockedReason}</p>
      </section>
    );
  }

  if (!open) {
    return (
      <section className="border border-gold/50 bg-panel p-5">
        <h2 className="font-serif text-lg font-bold text-gold">Upravit objednávku</h2>
        <p className="mt-2 text-sm text-muted">Zboží, množství, doprava (i její zrušení), adresa a kontakt.</p>
        <button type="button" onClick={() => setOpen(true)} className="mt-3 w-full border border-gold px-4 py-2 text-sm font-semibold text-gold-light hover:bg-gold/10">
          Upravit…
        </button>
        {state?.ok && <p role="status" className="mt-3 text-sm text-ok">{state.ok}</p>}
      </section>
    );
  }

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const changeDelivery = (d: Delivery) => {
    setDelivery(d);
    const s = order.suggestedShipping[d];
    if (s !== null) setShipping(String(s));
  };

  return (
    <section className="border border-gold/50 bg-panel p-5">
      <h2 className="font-serif text-lg font-bold text-gold">Upravit objednávku</h2>
      <form action={action} className="mt-3 space-y-4 text-sm">
        <input type="hidden" name="orderId" value={order.orderId} />
        <input type="hidden" name="payload" value={payload} />

        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">Zboží</h3>
          <ul className="mt-2 space-y-2">
            {lines.map((l, i) => (
              <li key={l.productId} className="grid grid-cols-[1fr_64px_84px] items-end gap-2">
                <span className={l.quantity === 0 ? "text-muted line-through" : ""}>{l.name}</span>
                <label className="text-xs text-muted">
                  ks
                  <input type="number" min={0} max={1000} value={l.quantity} onChange={(e) => setLine(i, { quantity: Math.max(0, Number.parseInt(e.target.value || "0", 10) || 0) })} className={smallCls} />
                </label>
                <label className="text-xs text-muted">
                  Kč / ks
                  <input type="number" min={0} value={l.unitPriceCzk} onChange={(e) => setLine(i, { unitPriceCzk: Math.max(0, Number.parseInt(e.target.value || "0", 10) || 0) })} className={smallCls} />
                </label>
              </li>
            ))}
          </ul>
          {addable.length > 0 && (
            <div className="mt-2 flex gap-2">
              <select value={add} onChange={(e) => setAdd(e.target.value)} className={smallCls}>
                <option value="">Přidat produkt…</option>
                {addable.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({czk(p.priceCzk)})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!add}
                onClick={() => {
                  const p = order.products.find((x) => x.id === Number(add));
                  if (p) setLines((ls) => [...ls, { productId: p.id, name: p.name, quantity: 1, unitPriceCzk: p.priceCzk }]);
                  setAdd("");
                }}
                className="border border-line px-3 text-sm hover:border-gold disabled:opacity-50"
              >
                Přidat
              </button>
            </div>
          )}
          <p className="mt-1 text-xs text-muted">Množství 0 = položku odebrat. Omezené položky (boxy) se na skladě vrátí / odečtou o rozdíl.</p>
        </div>

        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">Doprava</h3>
          <select value={delivery} onChange={(e) => changeDelivery(e.target.value as Delivery)} className={inputCls}>
            {DELIVERY_OPTIONS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <label className="mt-2 block text-xs text-muted">
            Cena dopravy (Kč) – 0 = doprava zdarma / zrušená
            <input type="number" min={0} value={shipping} onChange={(e) => setShipping(e.target.value)} className={inputCls} />
          </label>
          <div className="mt-1 flex flex-wrap gap-2">
            <button type="button" onClick={() => setShipping("0")} className="border border-line px-2 py-1 text-xs hover:border-gold">
              Zrušit dopravu (0 Kč)
            </button>
            {order.suggestedShipping[delivery] !== null && (
              <button type="button" onClick={() => setShipping(String(order.suggestedShipping[delivery]))} className="border border-line px-2 py-1 text-xs hover:border-gold">
                Podle ceníku ({czk(order.suggestedShipping[delivery] as number)})
              </button>
            )}
          </div>
          {delivery === "SHIPPING" && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              <input aria-label="Ulice a číslo" placeholder="Ulice a číslo" value={address.street} onChange={(e) => setAddress({ ...address, street: e.target.value })} className={`${smallCls} col-span-2`} />
              <input aria-label="Město" placeholder="Město" value={address.city} onChange={(e) => setAddress({ ...address, city: e.target.value })} className={smallCls} />
              <input aria-label="PSČ" placeholder="PSČ" value={address.zip} onChange={(e) => setAddress({ ...address, zip: e.target.value })} className={smallCls} />
            </div>
          )}
          {delivery === "PACKETA" && (
            <div className="mt-2 space-y-2">
              <input aria-label="ID výdejního místa" placeholder="ID výdejního místa" value={point.id} onChange={(e) => setPoint({ ...point, id: e.target.value })} className={smallCls} />
              <input aria-label="Název místa" placeholder="Název místa" value={point.name} onChange={(e) => setPoint({ ...point, name: e.target.value })} className={smallCls} />
              <input aria-label="Adresa místa" placeholder="Adresa místa" value={point.address} onChange={(e) => setPoint({ ...point, address: e.target.value })} className={smallCls} />
            </div>
          )}
        </div>

        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">Kontakt</h3>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <input aria-label="Jméno" placeholder="Jméno" value={customer.firstName} onChange={(e) => setCustomer({ ...customer, firstName: e.target.value })} className={smallCls} />
            <input aria-label="Příjmení" placeholder="Příjmení" value={customer.lastName} onChange={(e) => setCustomer({ ...customer, lastName: e.target.value })} className={smallCls} />
            <input aria-label="E-mail" placeholder="E-mail" type="email" value={customer.email} onChange={(e) => setCustomer({ ...customer, email: e.target.value })} className={`${smallCls} col-span-2`} />
            <input aria-label="Telefon" placeholder="Telefon" value={customer.phone} onChange={(e) => setCustomer({ ...customer, phone: e.target.value })} className={`${smallCls} col-span-2`} />
          </div>
        </div>

        <p className="border-t border-line pt-3 font-semibold">
          Nová cena: <span className="text-gold-light">{czk(total)}</span>
          <span className="block text-xs font-normal text-muted">zboží {czk(itemsTotal)} + doprava {czk(Number.isFinite(shippingNum) ? shippingNum : 0)}</span>
        </p>

        <label className="block text-xs text-muted">
          Vaše jméno nebo iniciály (nepovinné, pro historii)
          <input name="actor" value={actor} onChange={(e) => setActor(e.target.value)} maxLength={40} className={inputCls} />
        </label>
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" name="notifyCustomer" className="mt-0.5 accent-[var(--gold)]" />
          <span>Poslat zákazníkovi e-mail s upravenou objednávkou (jinak se nic neodešle)</span>
        </label>
        <p className="text-xs text-muted">Změna zboží nebo dopravy vrátí balení na „čeká na kontrolu“. U zaplacené objednávky vyjde rozdíl jako doplatek nebo vratka.</p>

        {state?.error && <p role="alert" className="text-sm text-danger">{state.error}</p>}
        {state?.ok && <p role="status" className="text-sm text-ok">{state.ok}</p>}

        <div className="flex gap-2">
          <button type="button" onClick={() => setOpen(false)} className="border border-line px-4 py-2 hover:border-gold">
            Zavřít
          </button>
          <button disabled={pending} className="flex-1 bg-gold px-4 py-2 font-bold text-ink hover:bg-gold-light disabled:opacity-60">
            {pending ? "Ukládám…" : "Uložit úpravu"}
          </button>
        </div>
      </form>
    </section>
  );
}

/** Doplatek / vratka po úpravě zaplacené objednávky. */
export function BalancePanel(props: { orderId: number; balance: number; paymentMethod: "GOPAY" | "BANK_TRANSFER"; gopayOn: boolean; paidCzk: number; totalCzk: number }) {
  const [state, action, pending] = useActionState(balanceAction, undefined as ActionState);
  const [actor, setActor] = useState("");
  const more = props.balance > 0;
  return (
    <section className="space-y-3 border border-warn/70 bg-panel p-5 text-sm">
      <h2 className="font-serif text-lg font-bold text-warn">{more ? `Doplatek ${czk(props.balance)}` : `Přeplatek ${czk(-props.balance)}`}</h2>
      <p className="text-muted">
        Cena objednávky {czk(props.totalCzk)}, zaplaceno {czk(props.paidCzk)}.
        {more ? " Zákazník musí doplatit rozdíl." : " Rozdíl je třeba zákazníkovi vrátit."}
      </p>
      <form action={action} className="space-y-2">
        <input type="hidden" name="orderId" value={props.orderId} />
        <input type="hidden" name="actor" value={actor} />
        <label className="block text-xs text-muted">
          Vaše jméno nebo iniciály (nepovinné)
          <input value={actor} onChange={(e) => setActor(e.target.value)} maxLength={40} className={inputCls} />
        </label>
        {more && props.gopayOn && (
          <>
            <button name="action" value="supplement_mail" disabled={pending} className="w-full bg-gold px-4 py-2 font-bold text-ink disabled:opacity-60">
              Založit doplatek a poslat odkaz zákazníkovi
            </button>
            <button name="action" value="supplement" disabled={pending} className="w-full border border-gold px-4 py-2 font-semibold text-gold-light disabled:opacity-60">
              Jen založit doplatek (odkaz zobrazit zde)
            </button>
          </>
        )}
        {!more && props.paymentMethod === "GOPAY" && (
          <button
            name="action"
            value="refund"
            disabled={pending}
            onClick={(e) => {
              if (!window.confirm(`Opravdu vrátit ${czk(-props.balance)} zákazníkovi přes GoPay? Akci nelze vzít zpět.`)) e.preventDefault();
            }}
            className="w-full bg-gold px-4 py-2 font-bold text-ink disabled:opacity-60"
          >
            Vrátit {czk(-props.balance)} přes GoPay
          </button>
        )}
        <button
          name="action"
          value="settle"
          disabled={pending}
          onClick={(e) => {
            if (!window.confirm("Rozdíl byl vyrovnán mimo e-shop? Označí se jako vyrovnaný.")) e.preventDefault();
          }}
          className="w-full border border-line px-4 py-2 text-cream hover:border-gold disabled:opacity-60"
        >
          Vyrovnáno ručně (převod, hotovost, vratka v GoPay)
        </button>
      </form>
      {state?.error && <p role="alert" className="text-danger">{state.error}</p>}
      {state?.ok && <p role="status" className="break-words text-ok">{state.ok}</p>}
    </section>
  );
}
