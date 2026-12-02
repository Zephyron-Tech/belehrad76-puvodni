-- Expedice: kroky balení a odeslání, role administrátora
CREATE TYPE "PackStatus" AS ENUM ('NEW', 'CHECKED', 'CREATING', 'UNCERTAIN', 'CREATED', 'LABEL_PRINTED', 'HANDED_OVER');
CREATE TYPE "AdminRole" AS ENUM ('ADMIN', 'WAREHOUSE');

ALTER TABLE "Order"
  ADD COLUMN "packStatus" "PackStatus" NOT NULL DEFAULT 'NEW',
  ADD COLUMN "packCheckedAt" TIMESTAMP(3),
  ADD COLUMN "packLabelAt" TIMESTAMP(3);
ALTER TABLE "AdminUser" ADD COLUMN "role" "AdminRole" NOT NULL DEFAULT 'ADMIN';

-- Stávající objednávky: už založená zásilka / odeslání se do nového průchodu nevrací
UPDATE "Order" SET "packStatus" = 'CREATED' WHERE cardinality("packetaPacketIds") > 0;
UPDATE "Order" SET "packStatus" = 'HANDED_OVER' WHERE "status" IN ('SHIPPED', 'COMPLETED');

CREATE INDEX "Order_status_packStatus_idx" ON "Order"("status", "packStatus");
