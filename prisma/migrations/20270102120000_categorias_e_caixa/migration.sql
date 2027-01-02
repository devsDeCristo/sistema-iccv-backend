-- Categorias cadastradas pela igreja, e a contagem do dinheiro em espécie.
-- Nenhuma linha é apagada. O que muda em dados que já existem está no fim.

-- CreateTable
CREATE TABLE "treasury_categories" (
    "id" TEXT NOT NULL,
    "churchId" TEXT NOT NULL,
    "type" "FinancialEntryType" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "group" TEXT,
    "reportLine" TEXT,
    "color" VARCHAR(7),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "system" "FinancialCategory",
    "inTotals" BOOLEAN NOT NULL DEFAULT true,
    "administrative" BOOLEAN NOT NULL DEFAULT true,
    "inRemittanceBase" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    "updatedById" TEXT,

    CONSTRAINT "treasury_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_counts" (
    "id" TEXT NOT NULL,
    "bankAccountId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "pieces" JSONB NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "systemBalance" DECIMAL(12,2) NOT NULL,
    "checkedBy" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "cash_counts_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "financial_entries" ADD COLUMN     "categoryId" TEXT,
ADD COLUMN     "checkedBy" TEXT,
ADD COLUMN     "customDescription" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "treasury_categories_churchId_type_name_key" ON "treasury_categories"("churchId", "type", "name");

-- CreateIndex
CREATE UNIQUE INDEX "treasury_categories_churchId_system_key" ON "treasury_categories"("churchId", "system");

-- CreateIndex
CREATE INDEX "cash_counts_bankAccountId_createdAt_idx" ON "cash_counts"("bankAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "financial_entries_categoryId_idx" ON "financial_entries"("categoryId");

-- AddForeignKey
ALTER TABLE "treasury_categories" ADD CONSTRAINT "treasury_categories_churchId_fkey" FOREIGN KEY ("churchId") REFERENCES "churches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_counts" ADD CONSTRAINT "cash_counts_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "treasury_categories"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- As categorias eram fixas. As que alguma igreja já usou viram categorias dela,
-- para nenhum lançamento perder a classificação; as que ninguém usou somem.
-- "Outra entrada" e "outra saída" queriam dizer "sem categoria", e é o que são.
INSERT INTO "treasury_categories" ("id", "churchId", "type", "name", "updatedAt")
SELECT md5(u."churchId" || ':' || u."category"), u."churchId", u."type", r."name", CURRENT_TIMESTAMP
FROM (SELECT DISTINCT "churchId", "type", "category"::text AS "category" FROM "financial_entries") u
JOIN (VALUES
    ('DONATION', 'Doação'),
    ('EVENT_INCOME', 'Evento'),
    ('UTILITIES', 'Água, luz e internet'),
    ('RENT', 'Aluguel'),
    ('MAINTENANCE', 'Manutenção'),
    ('SALARIES', 'Salários e ajudas de custo'),
    ('SUPPLIES', 'Materiais'),
    ('MISSIONS', 'Missões e ação social'),
    ('EVENT_EXPENSE', 'Evento'),
    ('BANK_FEES', 'Tarifas bancárias')
) AS r("category", "name") ON r."category" = u."category";

UPDATE "financial_entries" e
SET "categoryId" = c."id"
FROM "treasury_categories" c
WHERE c."id" = md5(e."churchId" || ':' || e."category"::text);

-- O lançamento manual em dinheiro nunca aparece no extrato: não fica pendente.
UPDATE "financial_entries"
SET "notInBankAt" = CURRENT_TIMESTAMP
WHERE "source" = 'MANUAL' AND "method" = 'CASH'
  AND "reconciledWithId" IS NULL AND "notInBankAt" IS NULL;
