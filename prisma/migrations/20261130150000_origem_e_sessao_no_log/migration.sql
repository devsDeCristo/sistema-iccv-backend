-- Cada escrita do registro de atividades guarda a sessão em que aconteceu e
-- de onde partiu. Ver docs/logs-e-auditoria.md.
CREATE TYPE "LogOrigin" AS ENUM ('SESSION', 'PUBLIC', 'WEBHOOK', 'CRON', 'INTERNAL', 'UNEXPECTED');

ALTER TABLE "logs" ADD COLUMN "sessionId" TEXT,
ADD COLUMN "origin" "LogOrigin";

CREATE INDEX "logs_sessionId_idx" ON "logs"("sessionId");
CREATE INDEX "logs_origin_createdAt_idx" ON "logs"("origin", "createdAt" DESC);
