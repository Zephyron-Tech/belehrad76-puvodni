-- Maximální počet kusovek v jedné objednávce: 50 → 100
UPDATE "Setting" SET "value" = '100' WHERE "key" = 'order.max_bottles';
