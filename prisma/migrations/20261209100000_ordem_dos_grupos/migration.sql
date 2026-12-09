-- Ordem dos grupos de inscrição, definida pelo admin. Os existentes ficam em 0
-- e seguem na ordem de antes até o evento ser salvo de novo.
ALTER TABLE "group_roles" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0;
