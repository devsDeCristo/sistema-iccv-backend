-- Contas da igreja, extrato por arquivo (OFX e CSV), hora do lançamento e
-- confirmação do dízimo sugerido. Só acrescenta: nenhum dado existente muda,
-- e o que já está lançado como dízimo continua contando (`needsConfirmation`
-- nasce falso).

-- CreateEnum
CREATE TYPE "TimeSource" AS ENUM ('BANK', 'MANUAL');

-- CreateEnum
CREATE TYPE "BankAccountKind" AS ENUM ('CHECKING', 'CASH', 'SHARES');

-- CreateEnum
CREATE TYPE "StatementFormat" AS ENUM ('OFX', 'CSV');

-- AlterEnum
ALTER TYPE "FinancialEntrySource" ADD VALUE 'BANK_FILE';

-- CreateTable
CREATE TABLE "bank_accounts" (
    "id" TEXT NOT NULL,
    "churchId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "BankAccountKind" NOT NULL DEFAULT 'CHECKING',
    "bankCode" TEXT,
    "branch" TEXT,
    "number" TEXT,
    "treasury" "TreasuryAccount" NOT NULL DEFAULT 'ADMINISTRATIVE',
    "openingBalance" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "openingDate" DATE NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    "updatedById" TEXT,

    CONSTRAINT "bank_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_statement_imports" (
    "id" TEXT NOT NULL,
    "churchId" TEXT NOT NULL,
    "bankAccountId" TEXT NOT NULL,
    "format" "StatementFormat" NOT NULL,
    "fileName" TEXT NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "closingBalance" DECIMAL(12,2),
    "closingDate" DATE,
    "readCount" INTEGER NOT NULL,
    "createdCount" INTEGER NOT NULL,
    "existingCount" INTEGER NOT NULL,
    "enrichedCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "bank_statement_imports_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "financial_entries" ADD COLUMN     "bankAccountId" TEXT,
ADD COLUMN     "classifiedAt" TIMESTAMP(3),
ADD COLUMN     "classifiedById" TEXT,
ADD COLUMN     "contentKey" TEXT,
ADD COLUMN     "counterpartyDocument" TEXT,
ADD COLUMN     "importId" TEXT,
ADD COLUMN     "needsConfirmation" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "pixMessage" TEXT,
ADD COLUMN     "time" VARCHAR(5),
ADD COLUMN     "timeSetAt" TIMESTAMP(3),
ADD COLUMN     "timeSetById" TEXT,
ADD COLUMN     "timeSource" "TimeSource";

-- CreateIndex
CREATE UNIQUE INDEX "bank_accounts_churchId_bankCode_number_key" ON "bank_accounts"("churchId", "bankCode", "number");

-- CreateIndex
CREATE INDEX "bank_statement_imports_bankAccountId_periodEnd_idx" ON "bank_statement_imports"("bankAccountId", "periodEnd");

-- CreateIndex
CREATE INDEX "bank_statement_imports_churchId_createdAt_idx" ON "bank_statement_imports"("churchId", "createdAt");

-- CreateIndex
CREATE INDEX "financial_entries_bankAccountId_date_idx" ON "financial_entries"("bankAccountId", "date");

-- AddForeignKey
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_entries" ADD CONSTRAINT "financial_entries_importId_fkey" FOREIGN KEY ("importId") REFERENCES "bank_statement_imports"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_accounts" ADD CONSTRAINT "bank_accounts_churchId_fkey" FOREIGN KEY ("churchId") REFERENCES "churches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_statement_imports" ADD CONSTRAINT "bank_statement_imports_churchId_fkey" FOREIGN KEY ("churchId") REFERENCES "churches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_statement_imports" ADD CONSTRAINT "bank_statement_imports_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
