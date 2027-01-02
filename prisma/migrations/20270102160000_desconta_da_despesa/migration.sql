-- AlterTable
ALTER TABLE "treasury_categories" ADD COLUMN     "deductsFromId" TEXT;

-- CreateIndex
CREATE INDEX "treasury_categories_deductsFromId_idx" ON "treasury_categories"("deductsFromId");

-- AddForeignKey
ALTER TABLE "treasury_categories" ADD CONSTRAINT "treasury_categories_deductsFromId_fkey" FOREIGN KEY ("deductsFromId") REFERENCES "treasury_categories"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

