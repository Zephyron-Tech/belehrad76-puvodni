import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { expireStaleOrders, purgeMailBodies, retryPaidNotifications } from "@/lib/orders/expire";
import { warnStaleParcels } from "@/lib/orders/courier";
import { resendPendingVerifications } from "@/lib/orders/transfer-verify";

/**
 * Převod nezaplacených GoPay objednávek na platbu převodem / QR po lhůtě, dorovnání neodeslaných e-mailů po zaplacení
 * a opakování ověřovacích e-mailů plateb převodem (každých 24 h).
 * Volat pravidelně (např. každých 5 minut) s hlavičkou: Authorization: Bearer <CRON_SECRET>
 */
async function handle(req: Request) {
  const expected = env.cronSecret;
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const ok =
    expected.length > 0 &&
    given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) return new NextResponse("Unauthorized", { status: 401 });

  const switchedToTransfer = await expireStaleOrders();
  const notified = await retryPaidNotifications();
  const verifyMails = await resendPendingVerifications();
  const courierWarnings = await warnStaleParcels();
  const purgedMailBodies = await purgeMailBodies();
  return NextResponse.json({ switchedToTransfer, notified, verifyMails, courierWarnings, purgedMailBodies });
}

export const GET = handle;
export const POST = handle;
