-- Galavečer: bez místa a času konání; dražba boxu číslo 1/152
UPDATE "Page" SET "body" = replace("body", 'Začínáme ve 20:15 v salonku Trezor restaurace Červený Jelen v Praze, večerem provede Jakub Kohák.', 'Večerem provede Jakub Kohák.') WHERE "slug" = 'vecer';
UPDATE "Page" SET "body" = replace("body", 'Vrcholem večera bude dražba osmi boxů s čísly účastníků finále a galavečera.', 'Vrcholem večera bude dražba boxu číslo 1/152.') WHERE "slug" = 'drazba';
