# Logs e auditoria

O sistema audita as escritas do banco automaticamente, através de um
middleware do Prisma, e mantém três trilhas separadas: atividades gerais
(`Log`), tentativas de login (`LoginAttempt`) e o histórico do dinheiro
(`PaymentLog`, detalhado em `docs/pagamentos.md`).

## Contexto da requisição (`src/context`, `src/middleware`)

- **`RequestContextInterceptor`** (`src/middleware/request-context.middleware.ts`)
  roda em toda requisição HTTP e grava, num `AsyncLocalStorage`
  (`src/context/request.context.ts`):
  - `userId`: de `req.user`, já autenticado pelo guard;
  - `requestId`: um UUID novo por requisição — é o que amarra na tela de
    atividades as várias escritas de uma mesma ação (uma inscrição grava em
    inscrição, pagamento e vínculo de grupo, por exemplo);
  - `operation`: o molde da rota sem os ids, tipo `POST
    /events/:idEvent/users/:idUser` — vem dos metadados do Nest
    (`PATH_METADATA`), não de `req.route`;
  - `source`: `WEBHOOK` para rota `/webhooks/*`, `PANEL` quando há usuário
    autenticado, `SYSTEM` nas demais rotas públicas (ex.: inscrição pública que
    gera cobrança).
- **`runAsJob(nome, executar)`** (`src/context/request.context.ts`) cria o
  mesmo contexto para rotinas do `src/cron`: `requestId` novo,
  `operation = "CRON <nome>"`, `source: 'CRON'`. Sem isso, cada escrita de uma
  rotina apareceria solta no log, sem nome nem origem — e a reconciliação de
  pagamento, que muda status sem ninguém pedir, ficaria indistinguível de uma
  ação humana.

## Auditoria automática (`PrismaService`)

Arquivo: `src/prisma/prisma.service.ts`. Um middleware do Prisma (`$use`)
intercepta `create`, `update`, `delete`, `createMany`, `updateMany`,
`deleteMany` e `upsert` de qualquer model e grava uma linha em `logs` com
`model`, `action`, `entityId`, `before`, `after`, `userId`, `requestId`,
`operation` e `targetUserIds` (quem a ação atingiu).

### Sessão e origem de cada escrita (30/11/2026)

Cada linha grava `sessionId` (o `sid` do token) e `origin` (`LogOrigin`):

| Origem | Quando |
| --- | --- |
| `SESSION` | pessoa logada, dentro de uma sessão |
| `PUBLIC` | fluxo público previsto: `ESCRITAS_PUBLICAS` em `src/context/request.context.ts` (cadastro, login, Google, as três etapas do esqueci a senha) |
| `WEBHOOK` | `/webhooks/*` (gateways) |
| `CRON` | rotina (`runAsJob`) |
| `INTERNAL` | escrita sem contexto de requisição (tarefa em segundo plano) |
| `UNEXPECTED` | requisição HTTP sem sessão numa rota que não é fluxo público: rota sem proteção usada de fora, ou erro |

- **Classificação:** `origemDaRequisicao` (teste em `src/context/origem.spec.ts`),
  chamada pelo `RequestContextInterceptor`.
- **Login, Google e cadastro** escrevem antes de a sessão existir. Ao abrir a
  sessão, `abrirSessao` passa essas escritas da mesma requisição para ela
  (`sessionId`, `userId` e `origin: SESSION`): foi a pessoa entrando.
- **Rota pública nova que escreve** precisa entrar em `ESCRITAS_PUBLICAS`, de
  propósito: senão aparece como anomalia.
- **O registro de atividades** (`GET /logs`) mostra só `SESSION` e
  `UNEXPECTED` (marcada como `foraDeSessao`), mais o histórico anterior à
  coluna que tem autor. Rotina, webhook, fluxo público e tarefa interna são o
  sistema trabalhando e têm o lugar deles (o dinheiro em `PaymentLog`).
- **Sessão de cada ação:** `GET /logs` e `GET /logs/:id` devolvem `sessionId` e
  `sessao` (`id`, `estado`: ativa, encerrada ou expirada, `endReason`,
  `endedAt`), o mesmo resumo da coluna Sessão de `GET /logs/login-attempts`
  (`resumoDaSessao`).
- **Alerta:** escrita `UNEXPECTED` nas últimas 24h vira o alerta alto
  `escrita_fora_de_sessao` no painel de sessões, por operação.

### Retenção e TimescaleDB

O registro de atividades e as tentativas de login são guardados por **1 ano**,
junto com as sessões (ver `docs/sessoes.md`, Retenção). O histórico do
dinheiro (`PaymentLog`) não entra.

`logs`, `login_attempts` e `session_page_views` são **hypertables** do
TimescaleDB (migração `20261130160000_logs_timescale`, mesmo modelo do
sistema MW):

| | Valor |
| --- | --- |
| Partes (chunks) | 7 dias, pela coluna `createdAt` |
| Chave primária | `(id, createdAt)` — o hypertable exige a coluna de tempo em toda chave única |
| Retenção | `add_retention_policy` de 1 ano: a parte inteira sai de uma vez |
| Compressão | depois de 7 dias, ordenada por `createdAt DESC`; segmentada por `origin` (logs), `success` (tentativas) e `userId` (telas) |

- **Chave composta no código:** essas tabelas não têm mais `findUnique` /
  `update` pelo id sozinho; use `findFirst` / `updateMany` com `{ id }`.
- **Linha comprimida aceita alteração** (Timescale 2.11+): é o que deixa a
  chave estrangeira `SetNull` funcionar quando uma conta antiga é apagada.
  Testado no banco local (2.24): a compressão levou a tabela de 24 MB para
  8,6 MB.
- **Sem a extensão** (o `docker-compose` local usa `postgres` puro), a
  migração aplica só a chave composta e os índices, e a rotina
  `purgarHistoricoDeAcesso` apaga em lotes. Com a extensão, a rotina pula as
  hypertables e cuida só de `user_sessions`, que é tabela comum (é atualizada
  a cada uso e outras tabelas apontam para ela).
- **Produção:** o banco precisa ter a extensão `timescaledb` disponível
  (imagem `timescale/timescaledb`) para virar hypertable; senão fica no modo
  sem extensão, que funciona, só sem a compressão.

### O que fica de fora

| Model | Motivo |
| --- | --- |
| `Log` | não se audita a própria auditoria |
| `PaymentLog` | é log também — auditar geraria linha genérica em dobro para a mesma escrita financeira |
| `WhatsappAuth` | são as chaves do Signal, reescritas a cada mensagem trocada; encheria a tabela e copiaria material criptográfico |
| `LoginAttempt` | é um registro por tentativa de entrada; auditar geraria uma linha de log por login, e o log de auditoria existe para contar o que as pessoas mudam, não quantas vezes entram |
| `UserSession`, `SessionPageView` | o registro de sessões: o último acesso é regravado a cada minuto de uso e cada tela aberta é uma linha. Quem encerrou o quê fica na própria sessão (`endedById`) — ver `docs/sessoes.md` |
| `Notification`, `NotificationRecipient` | uma notícia gera uma linha por membro, e ler é um clique no sininho — nada que alguém mudou |
| `AnnouncementView` | uma linha por pessoa que fecha um aviso do sistema; não é mudança feita por alguém |

### Campos ocultados dentro do que é auditado (`REDACTED_FIELDS`)

| Model | Campos escondidos |
| --- | --- |
| `User` | `password` |
| `UserToken` | `codeHash`, `ticketHash` |
| `PaymentProviderConfig` | `credentials`, `webhookSecretHash` |
| `EventProduct` | `images` (só volume: fotos em base64) |
| `OpportunityInterest` | `answers` (as respostas da candidatura: o caminho do currículo no bucket e dados pessoais; o log fica com quem se candidatou a qual vaga) |

Campo escondido não desaparece sem deixar rastro: quando muda, a linha grava
o marcador `(alterada)` no lugar do valor — assim uma troca de senha continua
aparecendo como evento, em vez de ser descartada como "nada mudou" por
comparar dois valores omitidos e iguais.

### Regras de gravação

- **Sem alteração real, sem linha:** um `update` que não muda nada (salvar um
  formulário sem editar) não gera log. A comparação ignora `createdAt` /
  `updatedAt`.
- **`update`/`upsert` usam o próprio resultado como "depois"**, não uma
  releitura — dentro de transação interativa a releitura roda por fora dela e
  traria o estado antigo, fazendo a alteração sumir da auditoria.
- **Lote (`updateMany`/`createMany`/`deleteMany`) vira uma linha de log por
  registro afetado**, pareado por id — assim uma chamada da lista de espera
  que atualiza doze pagamentos gera doze linhas, cada uma com o que mudou
  naquele registro.
- **`updateMany` dentro de transação** calcula o "depois" aplicando os dados
  do próprio `update` sobre o "antes" (`applyUpdateData`), em vez de reler —
  mesmo motivo do `update` simples. Só desiste (log com "depois" nulo) quando o
  pedido usa operador de banco (`{ increment: 1 }` e afins), porque aí o
  resultado depende do estado real do banco.

## Trilha do dinheiro (`PaymentLog`)

Quando a escrita é em `Payment` ou `PaymentCheckout` (`Discounts` também
entrava, até a tabela sair em nov/2026 — ver `docs/pagamentos.md`)
(`FINANCE_MODELS`), o mesmo middleware grava **também** uma linha em
`PaymentLog`, em paralelo à linha genérica de `Log` (uma não substitui a
outra). Ela guarda `amountBefore/After`, `statusBefore/After`, `source`
(`PANEL`/`WEBHOOK`/`CRON`/`SYSTEM`), `actorId`, `operation`, `requestId` e o
restante das mudanças em `changes` (json de diffs, campo a campo). Campo
`payload` (retorno do gateway) é grande demais para copiar duas vezes e vira
o marcador `(atualizado)`. Consulta: `GET
/events/:idEvent/payments/logs` (rota `ADMIN_AREA_ROLES`, protegida por
`EventTenantGuard`, então cada igreja só vê o próprio caixa) — implementada em
`src/payment/payment.service.ts`.

**Quem deu baixa manual** também sai daqui, sem coluna própria em `Payment`:
`GET /events/:idEvent/payments` devolve `paidBy` (`{ id, fullName, at }`) nos
pagamentos `PAID` com `receivedFrom: EXTERNAL`, a partir da linha mais recente
em que o status **passou** para pago (`statusBefore` diferente de `PAID`). O
filtro importa: a entrega de produtos grava `PAID → PAID` com outra pessoa no
`actorId`. Baixa anterior ao `PaymentLog` volta `paidBy: null`. Teste:
`src/payment/quem-deu-baixa.spec.ts`. O detalhe da reconciliação com os gateways
(PagBank/Mercado Pago) está em `docs/pagamentos.md`.

## Log de atividades (`src/logs`)

- **Rota:** `GET /logs` (lista agrupada), `GET /logs/:id` (detalhe de uma
  ação), `GET /logs/operations` (catálogo de operações para o filtro),
  `GET /logs/login-attempts`.
  - **Atividades** (`/logs`, `/logs/:id`, `/logs/operations`): dev e super
    admin (`SUPER_ADMIN_ROLES`). O antes e o depois expõem dado pessoal de
    qualquer pessoa, de todas as igrejas, então só entra quem já atravessa
    todas elas. Admin de igreja não entra. Até 10/10/2026 era só o dev.
  - **Tentativas de login** (`/logs/login-attempts`): só o dev (`@Roles` na
    rota, que vence o da classe), porque documento, IP e aparelho de cada
    tentativa são investigação de segurança.
- **Agrupamento:** as linhas de uma mesma `requestId` (ou o próprio `id`, no
  histórico anterior à coluna) viram uma "ação" só na listagem, paginada por
  ação e não por linha — inscrever alguém não pode ser cortado ao meio entre
  duas páginas.
- **Linha principal do grupo:** entre as tabelas tocadas pela mesma ação,
  ganha a que representa algo no mundo (`MAIN_MODELS`: `User`, `Payment`,
  `Event`, `Team`, `Bedrooms`, `News`, `GroupRoles`, `RolesRegistration`,
  `Discounts`, `Checkin`, `Waitlist`, `Church`) sobre uma tabela de vínculo;
  empatado nisso, ganha quem teve mais campos alterados.
- **Rótulos legíveis:** `src/logs/log-labels.ts` traduz nome de tabela, verbo
  do Prisma e o molde de rota (`operation`) para português; `src/logs/log-diff.ts`
  formata os valores (moeda, data, enum, papel) e trata campos de vínculo
  (`*Id`) mostrando só "definido"/"—", nunca o uuid.
- **Dispositivo do login:** `src/logs/dispositivo.ts` deriva tipo de aparelho,
  sistema operacional, navegador e motor a partir do `User-Agent`, sem afirmar
  o que o texto não garante (ex.: iPad em modo desktop se apresenta como Mac e
  fica indistinguível).
- **Filtros (`ListLogsDto`):** período (`from`/`to`, padrão últimas 24h),
  `userId` ("envolvido": traz o que a pessoa fez e o que fizeram com ela),
  `model`, `action`, `operation`, paginação (`page`, `limit`, teto 100).

## Tentativas de login

Gravadas em `LoginAttempt` (fora do middleware de auditoria — ver acima),
com `document`, `userId` (nulo quando o documento não bate com ninguém),
`success`, `reason` (só nas falhas: `WRONG_PASSWORD`, `USER_NOT_FOUND` ou
`BLOCKED` — senha certa, conta bloqueada; ver `docs/autenticacao.md`), `method` (`PASSWORD` ou `GOOGLE`; no Google, `document` é o
e-mail da conta Google), `ip` e `userAgent`. Senha nunca é gravada, nem em claro nem em
hash. Consulta: `GET /logs/login-attempts`, mesmo filtro de período e
paginação do log de atividades, com resumo de sucesso/falha.

## Quem consulta

| Trilha | Rota | Quem pode |
| --- | --- | --- |
| Atividades gerais | `GET /logs`, `/logs/:id`, `/logs/operations` | dev e super admin |
| Tentativas de login | `GET /logs/login-attempts` | `Role.DEV` |
| Sessões, alertas e linha do tempo | `GET /sessions`, `/sessions/users/:userId/timeline` | `Role.DEV` (ver `docs/sessoes.md`) |
| Dinheiro do evento | `GET /events/:idEvent/payments/logs` | `ADMIN_AREA_ROLES`, restrito à própria igreja |

Tela correspondente: `ic-front/docs/logs-e-logins.md` (atividades e login) e
`ic-front/docs/admin-pagamentos.md` (histórico tesouraria do evento).

## Testes

`src/logs/dispositivo.spec.ts` cobre a leitura do `User-Agent` (iPhone, iPad
em modo desktop, Android disfarçado de "K", Windows, macOS, navegadores e
apps embutidos). Não há spec para o middleware de auditoria em si
(`prisma.service.ts`) nem para `logs.service.ts`.

## O que não entra no log (30/11/2026)

`REDACTED_FIELDS` (`src/prisma/prisma.service.ts`) passou a tirar também
saúde, religião e o dízimo do `User`, e o `payload` do `Payment`. O log guarda
que mudou, sem o valor. Revogar o consentimento apaga esses dados, e uma cópia
eterna em `logs` desfazia isso. Os logs gravados antes continuam com os
valores: limpá-los é uma operação à parte no banco.

## Escrita sem auditoria (10/12/2026)

`RequestContext.semAuditoria` faz o middleware deixar a escrita passar sem
log. Existe só para a simulação de `InscricaoPagaService.conferirAntesDeCobrar`
(inscrição só com pagamento): as escritas dela são sempre desfeitas, mas o log
é gravado fora da transação e sobreviveria ao rollback. Não usar para
esconder escrita que fica.
