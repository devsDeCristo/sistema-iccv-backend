-- Registros de acesso e atividade em hypertables do TimescaleDB, no mesmo
-- modelo do sistema MW: partes (chunks) de 7 dias, retenção de 1 ano (Marco
-- Civil, art. 15: mínimo de 6 meses; ver docs/sessoes.md, Retenção) e
-- compressão das partes com mais de 7 dias.
--
-- Condicional: num Postgres sem a extensão (o docker-compose local usa o
-- postgres puro) aplica só a chave composta e os índices, e a limpeza diária
-- (`purgarHistoricoDeAcesso`) cuida da retenção.

-- 1. Chave primária com a coluna de tempo: o hypertable exige que toda chave
--    única inclua a coluna que particiona. Vale com ou sem Timescale.
ALTER TABLE "logs" DROP CONSTRAINT "logs_pkey";
ALTER TABLE "logs" ADD CONSTRAINT "logs_pkey" PRIMARY KEY ("id", "createdAt");
ALTER TABLE "login_attempts" DROP CONSTRAINT "login_attempts_pkey";
ALTER TABLE "login_attempts" ADD CONSTRAINT "login_attempts_pkey" PRIMARY KEY ("id", "createdAt");
ALTER TABLE "session_page_views" DROP CONSTRAINT "session_page_views_pkey";
ALTER TABLE "session_page_views" ADD CONSTRAINT "session_page_views_pkey" PRIMARY KEY ("id", "createdAt");

-- 2. Índices que faltavam para as consultas do painel
CREATE INDEX "login_attempts_ip_createdAt_idx" ON "login_attempts"("ip", "createdAt" DESC);
CREATE INDEX "login_attempts_sessionId_idx" ON "login_attempts"("sessionId");
CREATE INDEX "session_page_views_sessionId_createdAt_idx" ON "session_page_views"("sessionId", "createdAt" DESC);

-- 3. Hypertables, retenção e compressão, só com a extensão disponível
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb;

    -- create_default_indexes => false: os índices de tempo já existem (o
    -- padrão do Timescale criaria outros, e o Prisma veria diferença)
    PERFORM create_hypertable('logs', 'createdAt',
      chunk_time_interval => INTERVAL '7 days', migrate_data => TRUE,
      create_default_indexes => FALSE, if_not_exists => TRUE);
    PERFORM create_hypertable('login_attempts', 'createdAt',
      chunk_time_interval => INTERVAL '7 days', migrate_data => TRUE,
      create_default_indexes => FALSE, if_not_exists => TRUE);
    PERFORM create_hypertable('session_page_views', 'createdAt',
      chunk_time_interval => INTERVAL '7 days', migrate_data => TRUE,
      create_default_indexes => FALSE, if_not_exists => TRUE);

    -- retenção: a parte inteira com mais de 1 ano sai de uma vez
    PERFORM add_retention_policy('logs', INTERVAL '1 year', if_not_exists => TRUE);
    PERFORM add_retention_policy('login_attempts', INTERVAL '1 year', if_not_exists => TRUE);
    PERFORM add_retention_policy('session_page_views', INTERVAL '1 year', if_not_exists => TRUE);

    -- compressão depois de 7 dias: as escritas tardias (a tentativa ligada à
    -- sessão, as escritas do login passadas para a sessão) acontecem na mesma
    -- requisição, e os alertas leem as últimas 24h sem descomprimir
    ALTER TABLE "logs" SET (timescaledb.compress,
      timescaledb.compress_orderby = '"createdAt" DESC',
      timescaledb.compress_segmentby = '"origin"');
    ALTER TABLE "login_attempts" SET (timescaledb.compress,
      timescaledb.compress_orderby = '"createdAt" DESC',
      timescaledb.compress_segmentby = '"success"');
    ALTER TABLE "session_page_views" SET (timescaledb.compress,
      timescaledb.compress_orderby = '"createdAt" DESC',
      timescaledb.compress_segmentby = '"userId"');

    PERFORM add_compression_policy('logs', compress_after => INTERVAL '7 days', if_not_exists => TRUE);
    PERFORM add_compression_policy('login_attempts', compress_after => INTERVAL '7 days', if_not_exists => TRUE);
    PERFORM add_compression_policy('session_page_views', compress_after => INTERVAL '7 days', if_not_exists => TRUE);
  END IF;
END $$;
