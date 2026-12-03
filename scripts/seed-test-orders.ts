/**
 * TESTOVACÍ DATA pro lokální vývoj (SEED_EMAIL=adresa nastaví všem zákazníkům jednu e-mailovou adresu): pár zaplacených objednávek (Zásilkovna / FAČR / kurýr), část rovnou ve stavu
 * „Připraveno na palírně“, aby byl kurýrní pohled naplněný. E-maily zákazníků jsou @example.com.
 *
 *   SEED_TEST_ORDERS=yes SENDING_EMAILS=false npx tsx scripts/seed-test-orders.ts
 *
 * Odmítne běžet bez SEED_TEST_ORDERS=yes, s odesíláním e-mailů nebo proti jiné než lokální databázi.
 */
import { prisma } from "../src/lib/db";
import { createOrder } from "../src/lib/orders/create";
import { markPaid, markShipped } from "../src/lib/orders/transitions";
import { takeParcel } from "../src/lib/orders/courier";

const ctx = { source: "admin" as const, actor: "seed", ip: null };

async function main() {
  if (process.env.SEED_TEST_ORDERS !== "yes") throw new Error("Nastavte SEED_TEST_ORDERS=yes.");
  if ((process.env.SENDING_EMAILS ?? "").toLowerCase() !== "false") throw new Error("Nastavte SENDING_EMAILS=false.");
  if (!/@(localhost|127\.0\.0\.1)(:\d+)?\//.test(process.env.DATABASE_URL ?? "")) throw new Error("DATABASE_URL musí mířit na localhost.");

  const bottle = await prisma.product.findFirstOrThrow({ where: { type: "BOTTLE" }, orderBy: { sortOrder: "asc" } });
  const box = await prisma.product.findFirstOrThrow({ where: { type: "BOX" }, orderBy: { sortOrder: "asc" } });
  const couriers = Object.fromEntries((await prisma.adminUser.findMany({ where: { role: "COURIER" } })).map((c) => [c.displayName, c.id]));

  const people: [string, string][] = [
    ["Marie", "Svobodová"], ["Tomáš", "Dvořák"], ["Lucie", "Horáková"], ["Karel", "Pospíšil"], ["Hana", "Marešová"],
    ["Ondřej", "Kratochvíl"], ["Zuzana", "Veselá"], ["Pavel", "Beneš"], ["Alena", "Fialová"],
  ];
  let i = 0;
  const make = async (kind: "PACKETA" | "PICKUP" | "SHIPPING", bottles: number, useBox = false) => {
    const [firstName, lastName] = people[i++];
    const order = await createOrder(
      {
        lines: [{ slug: useBox ? box.slug : bottle.slug, quantity: useBox ? 1 : bottles }],
        customer: { firstName, lastName, email: process.env.SEED_EMAIL?.trim() || `test${i}@example.com`, phone: `+420 777 000 ${String(100 + i)}` },
        deliveryMethod: kind,
        address: kind === "SHIPPING" ? { street: `Dlouhá ${i}`, city: "Praha", zip: "110 00" } : undefined,
        packetaPoint: kind === "PACKETA" ? { id: "12345", name: "Praha 6, Dejvická 1 (Trafika)", address: "Dejvická 1, 160 00 Praha" } : undefined,
        paymentMethod: "BANK_TRANSFER",
        eveningInterest: false,
        consents: { terms: true, age: true, privacy: true, marketing: false },
      },
      null,
    );
    await markPaid(order.id, ctx);
    return order;
  };
  const ship = (o: { id: number }, kind: string) => markShipped(o.id, kind === "SHIPPING" ? { carrier: "Kurýr" } : kind === "PACKETA" ? { carrier: "Zásilkovna", trackingNumber: `Z${Math.floor(1e9 + Math.random() * 9e9)}` } : {}, ctx);

  const out: string[] = [];
  // Připraveno na palírně (v kurýrním pohledu)
  const pk1 = await make("PACKETA", 2), pk2 = await make("PACKETA", 3);
  const pu1 = await make("PICKUP", 2), pu2 = await make("PICKUP", 1);
  const sh1 = await make("SHIPPING", 0, true), sh2 = await make("SHIPPING", 0, true), sh3 = await make("SHIPPING", 0, true);
  for (const [o, k] of [[pk1, "PACKETA"], [pk2, "PACKETA"], [pu1, "PICKUP"], [pu2, "PICKUP"], [sh1, "SHIPPING"], [sh2, "SHIPPING"], [sh3, "SHIPPING"]] as const) await ship(o, k);
  if (couriers["Kukula"]) await takeParcel(sh2.id, couriers["Kukula"], ctx);
  if (couriers["Honza"]) await takeParcel(sh3.id, couriers["Honza"], ctx);
  // sh1 zůstane nepřiřazená a „leží v palírně 3 dny“ (spustí varování – e-mail se jen zaloguje)
  await prisma.order.update({ where: { id: sh1.id }, data: { shippedAt: new Date(Date.now() - 3 * 86_400_000) } });
  out.push(`Připraveno na palírně: Zásilkovna ${pk1.number}, ${pk2.number}; FAČR ${pu1.number}, ${pu2.number}; kurýr ${sh1.number} (nepřiřazená, 3 dny), ${sh2.number} (Kukula), ${sh3.number} (Honza)`);

  // Jen zaplacené – k balení v Expedici
  const e1 = await make("PACKETA", 1), e2 = await make("PICKUP", 2);
  out.push(`Zaplaceno, k balení v Expedici: Zásilkovna ${e1.number}, FAČR ${e2.number}`);
  console.log(out.join("\n"));
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
