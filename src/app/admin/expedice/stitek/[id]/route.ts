import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getSettings } from "@/lib/settings";
import { packLabelPdf } from "@/lib/pdf";

/** Vlastní štítek Bělehrad na balík (osobní převzetí na FAČR, vlastní kurýr): číslo, jméno, telefon, obsah. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await getAdminSession())) return new NextResponse("Unauthorized", { status: 401 });
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return new NextResponse("Not found", { status: 404 });

  const order = await prisma.order.findUnique({ where: { id }, include: { items: true } });
  if (!order || order.anonymizedAt || order.deliveryMethod === "PACKETA" || order.status === "CANCELLED" || order.status === "PENDING") {
    return new NextResponse("Štítek k této objednávce nelze vytvořit.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  try {
    const pdf = await packLabelPdf(order, await getSettings());
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="stitek-${order.number}.pdf"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[admin] pack label failed", err);
    return new NextResponse("Štítek se nepodařilo vytvořit.", { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
}
