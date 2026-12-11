-- Inscrição só com pagamento. Tudo nasce desligado ou nulo: nenhuma igreja,
-- inscrição ou pagamento existente muda de comportamento.
ALTER TABLE "churches" ADD COLUMN "paymentRequired" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "payments" ADD COLUMN "intentEventId" TEXT,
ADD COLUMN "intentRoleId" TEXT,
ADD COLUMN "intentTermsAccepted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "reviewRequired" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "payments_intentEventId_idx" ON "payments"("intentEventId");

ALTER TABLE "payments" ADD CONSTRAINT "payments_intentRoleId_fkey" FOREIGN KEY ("intentRoleId") REFERENCES "roles_registration_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;
