import { requireStaff } from "@/lib/auth";
import { logoutAction } from "../actions";

export const metadata = { title: "Kurýr" };

/** Kurýrní přehled je mimo skupinu (panel): kurýr nevidí nic jiného z administrace. */
export default async function KuryrLayout({ children }: { children: React.ReactNode }) {
  const session = await requireStaff();
  return (
    <>
      <header className="border-b border-line bg-panel">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-3 py-2">
          <span className="font-serif text-sm font-bold tracking-[0.1em] text-gold">KURÝR · {session.name}</span>
          <form action={logoutAction}>
            <button className="border border-line px-2.5 py-1 text-xs text-cream hover:border-gold">Odhlásit</button>
          </form>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-3 py-3">{children}</main>
    </>
  );
}
