-- O valor do pagamento passa a ser com o desconto da inscrição (ver
-- `Payment.amount` e `valorDoIngresso`). Até aqui era cheio, e só a cobrança
-- abatia o desconto: o painel financeiro, os cards, o dashboard e a
-- tesouraria mostravam o valor sem ele.
--
-- Abate do `amount` gravado o desconto sobre o preço da regra, a mesma conta
-- que Minhas Inscrições fazia na resposta (o desconto não vale para os
-- produtos). Todos os status: no pago, é o que de fato entrou.
--
-- SQL direto: esta escrita não aparece na trilha de auditoria de cada
-- pagamento.
UPDATE "payments" p
SET "amount" = GREATEST(
      0,
      ROUND(p."amount" * 100) - ROUND(r."price" * rr."discountPercent")
    ) / 100.0,
    "updatedAt" = NOW()
FROM "EventOnUsersRolesRegistration" rr
JOIN "roles_registration_types" r ON r."id" = rr."roleRegistrationId"
WHERE rr."userId" = p."userId"
  AND rr."eventId" = p."eventId"
  AND rr."roleRegistrationId" = p."roleRegistrationId"
  AND rr."discountPercent" > 0;
