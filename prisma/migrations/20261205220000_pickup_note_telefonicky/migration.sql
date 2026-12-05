-- Poznámka k osobnímu převzetí: v případě nutnosti telefonická domluva (5. 12. 2026). Jen je-li ve výchozím znění.
UPDATE "Setting"
SET "value" = 'V případě nutnosti je možné domluvit převzetí telefonicky. Při převzetí ověřujeme věk 18+.', "updatedAt" = NOW()
WHERE "key" = 'pickup.note' AND "value" = 'Termín převzetí s vámi domluvíme e-mailem nebo telefonicky. Při převzetí ověřujeme věk 18+.';
