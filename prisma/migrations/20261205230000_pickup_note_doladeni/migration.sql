-- Dolaďení textu poznámky k osobnímu převzetí (5. 12. 2026). Jen je-li ve znění z předchozí migrace.
UPDATE "Setting"
SET "value" = 'Při převzetí ověřujeme věk (18+). V případě nutnosti je možné převzetí domluvit telefonicky.', "updatedAt" = NOW()
WHERE "key" = 'pickup.note' AND "value" = 'V případě nutnosti je možné domluvit převzetí telefonicky. Při převzetí ověřujeme věk 18+.';
