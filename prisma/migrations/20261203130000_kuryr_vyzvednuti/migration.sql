-- Kurýr potvrzuje fyzické vyzvednutí v palírně; dosavadním zásilkám, o kterých už zákazník e-mailem ví, se vyzvednutí zapíše zpětně
ALTER TABLE "Order" ADD COLUMN "courierPickedUpAt" TIMESTAMP(3);
UPDATE "Order" SET "courierPickedUpAt" = COALESCE("shippedAt", CURRENT_TIMESTAMP) WHERE "status" IN ('SHIPPED', 'COMPLETED') AND "shippedMailSentAt" IS NOT NULL;
