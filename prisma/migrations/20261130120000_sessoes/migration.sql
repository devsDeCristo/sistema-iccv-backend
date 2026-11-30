-- Controle de sessões: uma linha por login, encerrável pelo servidor, e as
-- telas abertas em cada uma. Ver docs/sessoes.md.
ALTER TYPE "LoginMethod" ADD VALUE 'SIGNUP';

CREATE TYPE "SessionEndReason" AS ENUM ('LOGOUT', 'ADMIN', 'BLOCKED', 'PASSWORD_CHANGED');

CREATE TABLE "user_sessions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "method" "LoginMethod" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip" TEXT,
    "userAgent" TEXT,
    "lastIp" TEXT,
    "lastUserAgent" TEXT,
    "lastPath" TEXT,
    "ips" TEXT[],
    "userAgents" TEXT[],
    "endedAt" TIMESTAMP(3),
    "endReason" "SessionEndReason",
    "endedById" TEXT,

    CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "session_page_views" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_page_views_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "user_sessions_userId_createdAt_idx" ON "user_sessions"("userId", "createdAt" DESC);
CREATE INDEX "user_sessions_endedAt_expiresAt_idx" ON "user_sessions"("endedAt", "expiresAt");
CREATE INDEX "session_page_views_userId_createdAt_idx" ON "session_page_views"("userId", "createdAt" DESC);
CREATE INDEX "session_page_views_createdAt_idx" ON "session_page_views"("createdAt");

ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_endedById_fkey" FOREIGN KEY ("endedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "session_page_views" ADD CONSTRAINT "session_page_views_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "user_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
