import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { courierParcelsCsv } from "@/lib/exports";
import { audit } from "@/lib/audit";
import { ipFromHeaders } from "@/lib/request";

export async function GET(req: Request) {
  if (!(await getAdminSession())) return new NextResponse("Unauthorized", { status: 401 });

  const v = new URL(req.url).searchParams.get("instituce");
  const only = v === "PICKUP" || v === "PACKETA" || v === "SHIPPING" ? v : undefined;
  const { csv, count } = await courierParcelsCsv(only);
  await audit({ action: "export_courier_parcels", detail: `${count} zásilek${only ? `, ${only}` : ""}` }, { source: "admin", ip: ipFromHeaders(req.headers) });

  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="zasilky-pro-kuryry${only ? `-${only.toLowerCase()}` : ""}-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
