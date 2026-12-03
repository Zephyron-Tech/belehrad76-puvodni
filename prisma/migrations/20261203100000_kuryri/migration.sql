-- Kurýři: role COURIER, údaje kurýra a přiřazení zásilky (jen přidává, nic nemění ani nemaže)
ALTER TYPE "AdminRole" ADD VALUE IF NOT EXISTS 'COURIER';

ALTER TABLE "AdminUser" ADD COLUMN "displayName" TEXT,
ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "autoFacr" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Order" ADD COLUMN "courierId" INTEGER,
ADD COLUMN "courierAssignedAt" TIMESTAMP(3),
ADD COLUMN "staleWarnedAt" TIMESTAMP(3);

ALTER TABLE "Order" ADD CONSTRAINT "Order_courierId_fkey" FOREIGN KEY ("courierId") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;
