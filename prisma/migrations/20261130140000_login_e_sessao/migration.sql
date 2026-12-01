-- O login que deu certo aponta para a sessão que abriu (aba Logins → Sessão).
ALTER TABLE "login_attempts" ADD COLUMN "sessionId" TEXT;
ALTER TABLE "login_attempts" ADD CONSTRAINT "login_attempts_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "user_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
