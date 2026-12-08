-- 1. Diferença de troca de ingresso: cobrança ligada ao pagamento pago que
--    seguiu para o ingresso novo (ver `Payment.differenceOfId`).
ALTER TABLE "payments" ADD COLUMN "differenceOfId" TEXT;
CREATE INDEX "payments_differenceOfId_idx" ON "payments"("differenceOfId");
ALTER TABLE "payments" ADD CONSTRAINT "payments_differenceOfId_fkey" FOREIGN KEY ("differenceOfId") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 2. Um checkout ativo por pagamento: a trava do clique duplo em "Pagar".
--    Dois cliques juntos criavam duas cobranças no gateway, e quem pagasse as
--    duas pagava em dobro. Com o índice, o segundo a gravar é recusado pelo
--    banco e recebe o link do primeiro (`createCheckout`).
--
--    Antes, fecha os ativos repetidos que a corrida já deixou, ficando o mais
--    novo de cada pagamento. O retorno do gateway acha a cobrança pela
--    referência, ativa ou não: um link antigo pago ainda dá baixa.
UPDATE "payment_checkouts" pc
SET "status" = 'INACTIVE', "updatedAt" = NOW()
WHERE pc."status" = 'ACTIVE'
  AND EXISTS (
    SELECT 1 FROM "payment_checkouts" mais_novo
    WHERE mais_novo."paymentId" = pc."paymentId"
      AND mais_novo."status" = 'ACTIVE'
      AND (mais_novo."createdAt", mais_novo."id") > (pc."createdAt", pc."id")
  );

-- Criado à mão: o Prisma 4 não escreve índice parcial (ver o comentário em
-- `PaymentCheckout`, no schema)
CREATE UNIQUE INDEX "payment_checkouts_um_ativo_por_pagamento"
  ON "payment_checkouts"("paymentId")
  WHERE "status" = 'ACTIVE';
