"use client";

import { useState, type ReactNode } from "react";

// Filtr „Jen moje objednávky“: při každém otevření stránky je odškrtnutý (stav se neukládá).
export function MineFilter({ children }: { children: ReactNode }) {
  const [only, setOnly] = useState(false);
  return (
    <div data-only-mine={only ? "true" : "false"} className="[&[data-only-mine=true]_[data-mine=false]]:hidden">
      <label className="mt-3 flex min-h-10 cursor-pointer items-center gap-2 border border-line px-3 py-2 text-sm text-cream">
        <input type="checkbox" className="h-5 w-5 accent-[#c9a24a]" checked={only} onChange={(e) => setOnly(e.target.checked)} />
        Jen moje objednávky
      </label>
      {children}
    </div>
  );
}
