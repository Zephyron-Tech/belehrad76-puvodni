import { requireStaff } from "@/lib/auth";
import { formatDateTime, formatDuration, formatZip } from "@/lib/format";
import { autoAssignFacr, listCouriers, packetaDropoff, parcelsAtDistillery, STALE_AFTER_MS } from "@/lib/orders/courier";
import { maybeExpireStaleOrders } from "@/lib/orders/expire";
import { MineFilter } from "./MineFilter";
import { ParcelCard, type Parcel } from "./ParcelCard";

export const dynamic = "force-dynamic";

export default async function KuryrPage() {
  const me = await requireStaff();
  maybeExpireStaleOrders();
  await autoAssignFacr();
  const [orders, couriers, dropoff] = await Promise.all([parcelsAtDistillery(), listCouriers(), packetaDropoff()]);
  const now = Date.now();

  const parcels: Parcel[] = orders.map((o) => ({
    id: o.id,
    number: o.number,
    kind: o.deliveryMethod === "PICKUP" ? "PICKUP" : o.deliveryMethod === "PACKETA" ? "PACKETA" : "SHIPPING",
    barcodes: o.packetaBarcodes,
    dropoff: o.deliveryMethod === "PACKETA" ? dropoff : null,
    customer: `${o.firstName} ${o.lastName}`,
    phone: o.phone,
    address: o.deliveryMethod === "SHIPPING" ? [o.street, [formatZip(o.zip), o.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") : null,
    items: o.items.map((i) => ({ name: i.name, quantity: i.quantity })),
    since: formatDateTime(o.shippedAt),
    waiting: formatDuration(o.shippedAt),
    stale: !!o.shippedAt && now - o.shippedAt.getTime() > STALE_AFTER_MS && !o.courierId,
    courierId: o.courier?.id ?? null,
    courierName: o.courier?.displayName ?? null,
    locked: !!o.handoverLockedAt,
    refused: !!o.handoverRefusedAt,
    hasPin: !!o.handoverPin,
    packeta: o.deliveryMethod === "PACKETA",
    pickedUp: !!o.courierPickedUpAt,
    pickedUpAt: o.courierPickedUpAt ? formatDateTime(o.courierPickedUpAt) : null,
  }));

  const mine = parcels.filter((p) => p.courierId === me.userId);
  const free = parcels.filter((p) => !p.courierId);
  const others = parcels.filter((p) => p.courierId && p.courierId !== me.userId);
  const isCourier = me.role === "COURIER";
  const section = (title: string, list: Parcel[], hint?: string) => (
    <section className="mt-5">
      <h2 className="font-serif text-base font-bold text-gold">
        {title} <span className="text-muted">({list.length})</span>
      </h2>
      {hint && <p className="text-xs text-muted">{hint}</p>}
      <div className="mt-2 space-y-2">
        {list.length === 0 && <p className="border border-line p-2 text-sm text-muted">Nic.</p>}
        {list.map((p) => (
          <ParcelCard key={p.id} parcel={p} isCourier={isCourier} meId={me.userId} couriers={couriers.filter((c) => c.active).map((c) => ({ id: c.id, name: c.displayName ?? c.email }))} />
        ))}
      </div>
    </section>
  );

  return (
    <div>
      <h1 className="font-serif text-xl font-bold text-gold">Zásilky v palírně</h1>
      <p className="mt-0.5 text-xs text-muted">Zásilky připravené na palírně: FAČR, rozvoz kurýrem a balíky na Zásilkovnu. Vezměte si ty, které vezete („Rozvážím já“).</p>
      <MineFilter>
      {section("Nepřiřazené", free, "Nikdo si je zatím nevzal.")}
      {isCourier ? section("Moje zásilky", mine) : null}
      {isCourier ? section("U ostatních kurýrů", others) : section("S kurýrem", [...mine, ...others])}
      </MineFilter>
    </div>
  );
}
