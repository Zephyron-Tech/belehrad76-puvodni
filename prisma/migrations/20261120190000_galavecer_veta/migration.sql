-- Galavečer: dvě úvodní věty spojeny do jedné
UPDATE "Page" SET "body" = replace("body", 'Edici představíme na galavečeru s hráči vítězného týmu. Večerem provede Jakub Kohák.', 'Edici představíme na galavečeru, kterým provede Jakub Kohák, společně s hráči vítězného týmu.') WHERE "slug" = 'vecer';
