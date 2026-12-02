import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { tokenMatches } from "@/lib/orders/handover";
import { VydejForm } from "./VydejForm";

export const metadata: Metadata = { title: "Výdej objednávky", robots: { index: false, follow: false }, referrer: "no-referrer" };
export const dynamic = "force-dynamic";

/**
 * Výdejní stránka (osobní převzetí na FAČR, vlastní kurýr). Bez přihlášení – přístup jen přes tajný dlouhý odkaz,
 * který administrace může kdykoli zneplatnit. Samotný odkaz nestačí: vydat jde jen s číslem objednávky a PINem zákazníka.
 */
export default async function VydejPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token) || !(await tokenMatches(token))) notFound();
  return (
    <main className="mx-auto min-h-screen w-full max-w-xl overflow-x-hidden bg-ink px-4 py-8 text-cream">
      <p className="text-xs uppercase tracking-[0.3em] text-gold">Mistři Evropy 1976</p>
      <h1 className="mt-2 font-serif text-3xl font-bold text-gold">Výdej objednávky</h1>
      <VydejForm token={token} />
    </main>
  );
}
