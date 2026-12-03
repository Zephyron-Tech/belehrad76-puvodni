-- Kurýr pro automatické přiřazení balíků Zásilkovny (zvlášť od kurýra pro FAČR). Jen přidávací změna.
ALTER TABLE "AdminUser" ADD COLUMN "autoPacketa" BOOLEAN NOT NULL DEFAULT false;

-- Dosavadní kurýr s automatickým přiřazením vozil FAČR i Zásilkovnu: Zásilkovnu mu ponecháme.
UPDATE "AdminUser" SET "autoPacketa" = true WHERE "role" = 'COURIER' AND "autoFacr" = true;
