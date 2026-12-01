-- 9ª senha errada seguida: o login só volta com a senha redefinida ou com a
-- liberação pelo super admin. Vale enquanto for mais nova que
-- "passwordChangedAt" e "loginUnlockedAt".
ALTER TABLE "users" ADD COLUMN "passwordResetRequiredAt" TIMESTAMP(3);
