-- Kurýr odváží i zásilky Zásilkovny na podací místo; dosavadní odeslané zásilky Zásilkovny se berou jako už odvezené
ALTER TABLE "Order" ADD COLUMN "handedToCarrierAt" TIMESTAMP(3);
UPDATE "Order" SET "handedToCarrierAt" = COALESCE("shippedAt", CURRENT_TIMESTAMP) WHERE "deliveryMethod" = 'PACKETA' AND "status" IN ('SHIPPED', 'COMPLETED');
