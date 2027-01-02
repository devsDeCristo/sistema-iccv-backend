-- O grupo das categorias era um texto solto em cada uma. Vira cadastro, e cada
-- categoria passa a apontar para o seu. Nenhuma categoria perde o grupo.

-- CreateTable
CREATE TABLE "treasury_groups" (
    "id" TEXT NOT NULL,
    "churchId" TEXT NOT NULL,
    "type" "FinancialEntryType" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    "updatedById" TEXT,

    CONSTRAINT "treasury_groups_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "treasury_categories" ADD COLUMN     "groupId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "treasury_groups_churchId_type_name_key" ON "treasury_groups"("churchId", "type", "name");

-- CreateIndex
CREATE INDEX "treasury_categories_groupId_idx" ON "treasury_categories"("groupId");

-- AddForeignKey
ALTER TABLE "treasury_categories" ADD CONSTRAINT "treasury_categories_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "treasury_groups"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "treasury_groups" ADD CONSTRAINT "treasury_groups_churchId_fkey" FOREIGN KEY ("churchId") REFERENCES "churches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Um grupo por texto diferente. O id sai do texto sem caixa nem espaço
-- repetido, e por isso "Despesas gerais" e "despesas  Gerais" viram um só.
INSERT INTO "treasury_groups" ("id", "churchId", "type", "name", "updatedAt")
SELECT md5("churchId" || ':grupo:' || "type"::text || ':' || lower(regexp_replace(btrim("group"), '\s+', ' ', 'g'))),
       "churchId",
       "type",
       min(regexp_replace(btrim("group"), '\s+', ' ', 'g')),
       CURRENT_TIMESTAMP
FROM "treasury_categories"
WHERE btrim("group") <> ''
GROUP BY "churchId", "type", lower(regexp_replace(btrim("group"), '\s+', ' ', 'g'));

UPDATE "treasury_categories"
SET "groupId" = md5("churchId" || ':grupo:' || "type"::text || ':' || lower(regexp_replace(btrim("group"), '\s+', ' ', 'g')))
WHERE btrim("group") <> '';

-- AlterTable
ALTER TABLE "treasury_categories" DROP COLUMN "group";
