-- Výdej proti PINu. Jen přidává (nové sloupce s výchozími hodnotami a nová tabulka) – existující data se nemění.
ALTER TABLE "Order"
  ADD COLUMN "handoverPin" TEXT,
  ADD COLUMN "handoverFailedAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "handoverLockedAt" TIMESTAMP(3),
  ADD COLUMN "handedOverAt" TIMESTAMP(3),
  ADD COLUMN "handoverRefusedAt" TIMESTAMP(3);

CREATE TABLE "HandoverAttempt" (
  "id" SERIAL NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "orderId" INTEGER,
  "numberTried" TEXT NOT NULL,
  "ip" TEXT,
  "result" TEXT NOT NULL,
  CONSTRAINT "HandoverAttempt_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "HandoverAttempt_createdAt_idx" ON "HandoverAttempt"("createdAt");
CREATE INDEX "HandoverAttempt_orderId_idx" ON "HandoverAttempt"("orderId");
