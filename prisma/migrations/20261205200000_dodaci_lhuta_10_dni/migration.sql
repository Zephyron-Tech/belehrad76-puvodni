-- Dodací lhůta 10 dní (5. 12. 2026). Mění jen texty, které mají ještě výchozí znění.
UPDATE "Setting"
SET "value" = 'Jednotlivé lahve připravujeme až na objednávku, dodací lhůta je 10 dní.', "updatedAt" = NOW()
WHERE "key" = 'bottle.lead_time' AND "value" = 'Jednotlivé lahve připravujeme až na objednávku, dodací lhůta je 8 dní.';

UPDATE "Setting"
SET "value" = 'Box doručujeme kurýrem, dodací lhůta je 10 dní.', "updatedAt" = NOW()
WHERE "key" = 'box.delivery' AND "value" = 'Box doručujeme kurýrem, dodací lhůta je 8 dní.';

UPDATE "Page"
SET "body" = REPLACE("body", 'do 8 pracovních dnů od přijetí platby', 'do 10 dnů od přijetí platby'), "updatedAt" = NOW()
WHERE "body" LIKE '%do 8 pracovních dnů od přijetí platby%';
