-- Galavečer 30. 11. 2026 proběhl: text o průběhu místo pozvánky, samostatný text o dražbě odpadá
UPDATE "Page" SET "body" = $text$Limitovanou sběratelskou edici jsme slavnostně představili 30. listopadu v Praze na galavečeru k 50. výročí bělehradského triumfu, kterým provázel Jakub Kohák. Pozvání přijalo sedm šampionů finálového utkání: Ivo Viktor, Karol Dobiaš, Antonín Panenka, Zdeněk Nehoda, Jozef Čapkovič, Ladislav Jurkemik a Ján Švehlík.

Vrcholem večera byla charitativní dražba prvního číslovaného boxu s číslem 1, který za symbolických 76 000 Kč získal podnikatel František Pivoda. Výtěžek z dražby putuje Nadaci fotbalových internacionálů na podporu bývalých reprezentantů a jejich rodin.

Zbývající číslované boxy z limitované edice 152 kusů jsou nyní v prodeji. Pořiďte si svůj kousek fotbalové historie.$text$ WHERE "slug" = 'vecer';
DELETE FROM "Page" WHERE "slug" = 'drazba';
