-- "Administrativa" e "conta nos totais" diziam a mesma coisa. Fica só a
-- segunda: o que estava desligado em qualquer das duas continua fora dos totais.
UPDATE "treasury_categories" SET "inTotals" = false WHERE NOT "administrative";

-- AlterTable
ALTER TABLE "treasury_categories" DROP COLUMN "administrative";
