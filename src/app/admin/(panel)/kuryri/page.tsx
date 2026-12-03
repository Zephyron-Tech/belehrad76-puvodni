import Link from "next/link";
import { requireAdmin } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { listCouriers, warningRecipient } from "@/lib/orders/courier";
import { CourierAdmin } from "./CourierAdmin";

export const metadata = { title: "Kurýři" };
export const dynamic = "force-dynamic";

export default async function CouriersPage() {
  await requireAdmin();
  const [couriers, mail] = await Promise.all([listCouriers(), warningRecipient()]);
  return (
    <div>
      <h1 className="font-serif text-3xl font-bold text-gold">Kurýři</h1>
      <p className="mt-1 max-w-2xl text-sm text-muted">
        Kurýři mají vlastní přihlášení (jen heslem, bez 2FA, platí 30 dní) a vidí jen{" "}
        <Link href="/admin/kuryr" className="underline underline-offset-2">
          přehled zásilek v palírně
        </Link>
        . Zásilky na FAČR se automaticky přiřazují kurýrovi označenému „FAČR“ (Václav Tichý), balíky Zásilkovny kurýrovi označenému „Zásilkovna“ (Natálie). Zásilka v palírně déle než 2 dny bez kurýra spustí e-mailové varování
        na {mail} (každých 8 hodin).
      </p>
      <CourierAdmin
        rows={couriers.map((c) => ({
          id: c.id,
          name: c.displayName ?? c.email,
          login: c.email.replace(/@kuryr\.local$/, ""),
          active: c.active,
          autoFacr: c.autoFacr,
          autoPacketa: c.autoPacketa,
          lastLogin: c.lastLoginAt ? formatDateTime(c.lastLoginAt) : null,
        }))}
      />
    </div>
  );
}
