-- Protokol odeslaných e-mailů pro administrátora. Jen přidávací změna.
CREATE TABLE "MailLog" (
    "id" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "orderId" INTEGER,
    "to" TEXT NOT NULL,
    "cc" TEXT,
    "subject" TEXT NOT NULL,
    "body" TEXT,
    "status" TEXT NOT NULL,
    "error" TEXT,

    CONSTRAINT "MailLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MailLog_orderId_createdAt_idx" ON "MailLog"("orderId", "createdAt");
CREATE INDEX "MailLog_createdAt_idx" ON "MailLog"("createdAt");

ALTER TABLE "MailLog" ADD CONSTRAINT "MailLog_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;
