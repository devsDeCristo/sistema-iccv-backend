-- Data de entrada em cada grupo, para o relatório de inscrições. As que já
-- existiam herdam a data da inscrição no evento.
ALTER TABLE "EventOnUsersRolesRegistration" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "EventOnUsersRolesRegistration" AS r
SET "createdAt" = e."createdAt"
FROM "EventOnUsers" AS e
WHERE e."userId" = r."userId" AND e."eventId" = r."eventId";
