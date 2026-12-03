-- Úprava objednávky v administraci: zaplacená částka (doplatek / vratka) a druh platby. Jen přidávací změny.
ALTER TABLE "Order" ADD COLUMN "paidCzk" INTEGER;
ALTER TABLE "Order" ADD COLUMN "editedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'ORDER';
ALTER TABLE "Payment" ADD COLUMN "refundedCzk" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Payment" ADD COLUMN "appliedAt" TIMESTAMP(3);

-- Dosud zaplacené objednávky: zaplaceno = celková cena v době platby
UPDATE "Order" SET "paidCzk" = "totalCzk" WHERE "paidAt" IS NOT NULL;
