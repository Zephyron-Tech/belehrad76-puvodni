"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

/** Živý přehled: stránka se sama obnovuje každých 10 s (jde vypnout). */
export function AutoRefresh() {
  const router = useRouter();
  const [on, setOn] = useState(true);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => router.refresh(), 10_000);
    return () => clearInterval(t);
  }, [on, router]);
  return (
    <label className="flex items-center gap-2 text-sm text-muted">
      <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="accent-[var(--gold)]" />
      Živě (obnova po 10 s)
    </label>
  );
}
