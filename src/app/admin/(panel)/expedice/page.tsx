import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { maybeExpireStaleOrders } from "@/lib/orders/expire";
import { effectivePackStatus } from "@/lib/orders/fulfillment";
import { packetDraft } from "@/lib/packeta";
import { getSettings } from "@/lib/settings";
import { env } from "@/lib/env";
import { formatDateTime } from "@/lib/format";
import { PackCard, ActorInput, type PackCardOrder } from "./PackCard";

export const metadata = { title: "Expedice" };
export const dynamic = "force-dynamic";

export default async function ExpedicePage() {
  await requireAdmin();
  maybeExpireStaleOrders();
  const settings = await getSettings();

  const [queue, sent] = await Promise.all([
    prisma.order.findMany({
      where: { status: "PAID", deliveryMethod: { in: ["PACKETA", "SHIPPING", "PICKUP"] }, anonymizedAt: null },
      include: { items: true },
      orderBy: { paidAt: "asc" },
    }),
    prisma.order.findMany({
      where: { status: "SHIPPED", shippedAt: { gte: new Date(Date.now() - 7 * 24 * 3_600_000) }, deliveryMethod: { in: ["PACKETA", "SHIPPING", "PICKUP"] } },
      select: { id: true, number: true, firstName: true, lastName: true, shippedAt: true, deliveryMethod: true, packetaBarcodes: true, trackingNumber: true },
      orderBy: { shippedAt: "desc" },
      take: 30,
    }),
  ]);

  const cards: PackCardOrder[] = queue.map((o) => ({
    id: o.id,
    number: o.number,
    customer: `${o.firstName} ${o.lastName}`,
    delivery: o.deliveryMethod as "PACKETA" | "SHIPPING" | "PICKUP",
    phone: o.phone,
    destination:
      o.deliveryMethod === "PACKETA"
        ? [o.packetaPointName, o.packetaPointAddress].filter(Boolean).join(", ")
        : o.deliveryMethod === "PICKUP"
          ? `Osobní převzetí – ${settings.str("pickup.address")}`
          : [o.street, `${o.zip ?? ""} ${o.city ?? ""}`.trim()].filter(Boolean).join(", "),
    items: o.items.map((i) => ({ name: i.name, quantity: i.quantity, type: i.type })),
    note: o.note,
    status: effectivePackStatus(o),
    barcodes: o.packetaBarcodes,
    carrier: o.carrier,
    trackingNumber: o.trackingNumber,
    parcels: o.deliveryMethod === "PACKETA" ? packetDraft(o, settings).totalParcels : 1,
    missingParcels: o.deliveryMethod === "PACKETA" ? packetDraft(o, settings).parcels.length : 0,
    paidAt: o.paidAt ? formatDateTime(o.paidAt) : "",
  }));

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-3xl font-bold text-gold">Expedice</h1>
          <p className="mt-1 text-sm text-muted">Zaplacené objednávky k odeslání, nejstarší nahoře. Každá jde po krocích 1 → 4.</p>
        </div>
        <ActorInput />
      </div>

      {!env.packetaApiPassword && (
        <p className="mt-4 border border-warn/60 p-3 text-sm text-warn">
          API Zásilkovny není nastavené (PACKETA_API_PASSWORD) – zásilky půjde založit jen ručně v klientské sekci.
        </p>
      )}

      <p className="mt-6 text-sm text-muted">K odeslání: <strong className="text-cream">{cards.length}</strong></p>
      <div className="mt-3 grid gap-4 lg:grid-cols-2">
        {cards.length === 0 && <p className="border border-line p-8 text-center text-muted lg:col-span-2">Nic k odeslání. 🎉</p>}
        {cards.map((o) => (
          <PackCard key={`${o.id}-${o.status}`} order={o} apiReady={!!env.packetaApiPassword} />
        ))}
      </div>

      <details className="mt-10">
        <summary className="cursor-pointer text-sm text-muted">Odesláno za posledních 7 dní ({sent.length})</summary>
        <ul className="mt-3 divide-y divide-line border border-line text-sm">
          {sent.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <span>
                <Link href={`/admin/objednavky/${o.id}`} className="font-semibold text-gold-light underline underline-offset-2">
                  {o.number}
                </Link>{" "}
                {o.firstName} {o.lastName} <span className="text-muted">· {o.shippedAt ? formatDateTime(o.shippedAt) : ""}</span>
              </span>
              <span className="flex items-center gap-3">
                <span className="font-mono text-xs text-muted">{o.deliveryMethod === "PACKETA" ? o.packetaBarcodes.join(", ") : o.deliveryMethod === "PICKUP" ? "FAČR" : (o.trackingNumber ?? "Kurýr")}</span>
                {(o.deliveryMethod !== "PACKETA" || o.packetaBarcodes.length > 0) && (
                  <a
                    href={o.deliveryMethod === "PACKETA" ? `/admin/zasilkovna/stitek/${o.id}` : `/admin/expedice/stitek/${o.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-gold-light underline underline-offset-2"
                  >
                    štítek
                  </a>
                )}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
