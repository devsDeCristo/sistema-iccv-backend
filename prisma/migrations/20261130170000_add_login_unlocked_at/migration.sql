-- Liberação do login travado por senha errada, feita pelo super admin na tela
-- de Usuários. As falhas de antes desta data deixam de contar.
ALTER TABLE "users" ADD COLUMN "loginUnlockedAt" TIMESTAMP(3);
