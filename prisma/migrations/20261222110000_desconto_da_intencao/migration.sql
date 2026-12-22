-- Voucher na inscrição só com pagamento: o desconto fica na intenção até ela
-- virar inscrição
ALTER TABLE "payments" ADD COLUMN "intentDiscountPercent" DOUBLE PRECISION;
