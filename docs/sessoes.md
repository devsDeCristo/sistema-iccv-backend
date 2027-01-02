# Sessões e controle de acesso

Cada login abre uma sessão: o aparelho/navegador que entrou, do login até o
logout, 2h sem uso, o fim do token (24h) ou alguém encerrar. Com isso a API sabe quem está
usando o sistema agora, de onde e com que aparelho, e consegue derrubar um
aparelho só (ou todos de uma pessoa) sem esperar o token vencer.

O desenho veio do monitor de sessões do sistema MW (sessão por aparelho,
encerrar uma ou todas, alertas, linha do tempo), juntado com o que o ICCV já
tinha: registro de tentativas de login, leitura do aparelho
(`src/logs/dispositivo.ts`), freio de senha errada e bloqueio de conta. Aqui
tudo mora no Postgres, sem Redis.

Tela: `ic-front`, `docs/controle-de-acesso.md`.

## A sessão (`UserSession`, tabela `user_sessions`)

| Campo | O que guarda |
| --- | --- |
| `id` | vai no JWT como `sid` |
| `method` | `PASSWORD`, `GOOGLE` ou `SIGNUP` (o cadastro já devolve a pessoa logada) |
| `createdAt`, `expiresAt` | o login e o vencimento: último uso + 2h, sem passar das 24h do token (ver "Inatividade") |
| `lastSeenAt` | último uso, gravado no máximo uma vez por minuto |
| `ip`, `userAgent` | de onde entrou |
| `lastIp`, `lastUserAgent` | por onde está sendo usada agora |
| `lastPath` | a última tela do site |
| `ips`, `userAgents` | tudo que a sessão já usou (até 20 IPs e 10 `User-Agent`) |
| `endedAt`, `endReason`, `endedById` | quando acabou, por quê (`LOGOUT`, `ADMIN`, `BLOCKED`, `PASSWORD_CHANGED`) e quem encerrou pelo painel |

As telas abertas ficam em `SessionPageView` (`session_page_views`), uma linha
quando a página muda, não uma por requisição.

As duas tabelas ficam fora da auditoria automática (`PrismaService`): o último
acesso é regravado a cada minuto de uso e cada tela é uma linha. Quem encerrou
o quê fica na própria sessão.

## Login → sessão

Toda sessão começa com uma entrada em `LoginAttempt`, que aponta para ela
(`sessionId`): login por senha e pelo Google (`registrarTentativa` devolve o
id, e `AuthService.login` liga os dois depois de `abrirSessao`) e a conta
nova do cadastro público (`method: SIGNUP`, gravada por `UserService.create`).
O cadastro pelo painel (`POST /users/panel`) não abre sessão nem grava
entrada.
`GET /logs/login-attempts` devolve `sessao` (`id`, `estado`: ativa,
encerrada ou expirada, `endReason`, `endedAt`). Logins anteriores a isso e
falhas ficam sem sessão.

## Abrir (`abrirSessao`, `src/auth/sessoes.ts`)

`AuthService.login` (CPF e senha, e o Google pelo `GoogleService`) e o cadastro
(`UserService.create`) criam a sessão e põem o `sid` no payload do JWT, junto
de `sub`, `username` e `role`.

## Conferir em toda requisição (`conferirSessao`)

O `JwtStrategy` (`passReqToCallback`) chama `conferirSessao` depois de validar
a assinatura. Token sem `sid` (emitido antes deste módulo) é recusado: a
pessoa entra de novo uma vez.

- **Custo:** o processo guarda em memória as sessões que já conferiu. A
  primeira requisição de uma sessão lê o banco; as seguintes, dentro do minuto,
  não. A cada minuto de uso há uma escrita (`updateMany` com `endedAt: null`),
  que é ao mesmo tempo o "último acesso" e a reconferência: se a sessão foi
  encerrada em outro processo, a escrita não casa e a requisição cai.
- **Volta à memória:** a sessão sai da memória depois de 10 min parada (e
  toda ela some quando a API reinicia). A leitura do banco parte do
  `lastSeenAt` gravado, não da hora da leitura, então a primeira requisição
  já grava o uso se ele tem mais de 1 minuto. Antes, só gravava se viesse
  outra requisição 1 minuto depois. No app quem usava menos que isso nunca
  aparecia online, e o "último acesso" ficava velho.
- **IP ou navegador novo** grava na hora, sem esperar o minuto: é o que os
  alertas leem.
- **Tela** (`X-Pagina`): o site manda o caminho da tela em todo pedido (os
  loaders mandam a de destino). Mudou, grava a tela sem segurar a resposta. Só
  o caminho, sem query, até 200 caracteres (`paginaValida`). O app não manda.
- **Encerrada:** `401` com `{ code: 'SESSAO_ENCERRADA', motivo }`. Se o motivo
  é bloqueio, o corpo é o do bloqueio (`CONTA_BLOQUEADA`), para o login dizer
  o motivo certo.
- **Encerrar vale na hora** neste processo: a memória da sessão é apagada e
  o `sid` entra em `encerradasAqui` (guardado 24h, o tempo de vida do token).
  Sem essa lista, uma requisição que leu a sessão aberta no banco um instante
  antes do encerramento gravava na memória a leitura velha, e a sessão
  encerrada seguia passando por até um minuto. A aba que conecta no meio do
  encerramento também é derrubada (`foiEncerrada`, depois de entrar na sala). Com
  mais de uma réplica da API, a outra percebe em até 1 minuto
  (`RECONFERIR_MS`).
- A sala do check-in (`CheckinGateway.handleConnection`) confere a sessão do
  mesmo jeito: token de sessão encerrada não abre o socket.

### Inatividade (`INATIVIDADE_MS`, 2h)

Em uso, a sessão dura as 24h do token. Parada por 2h, vence e a pessoa entra
de novo.

- **`expiresAt` anda com o uso:** é o último uso + 2h, nunca além de
  `createdAt` + 24h. O login grava agora + 2h. Assim "sessão aberta" continua
  sendo `endedAt` nulo e `expiresAt` no futuro, e a sessão parada some do
  painel e vira "expirada" no histórico sozinha, sem cron.
- **Uso é a pessoa mexer na tela, não a requisição:** o site consulta as
  notificações a cada minuto em toda tela, e isso seguraria a sessão para
  sempre. Por isso o site manda em todo pedido `X-Inativo`, os segundos desde
  o último toque, tecla, rolagem ou movimento do mouse naquela aba. O
  servidor considera o uso em `agora - X-Inativo`. Sem o cabeçalho (app,
  sockets, front antigo), a própria requisição conta como uso.
- **Várias abas:** vale o uso mais recente que qualquer aba informou; a aba
  parada não puxa o vencimento para trás. Vencida, nenhum pedido a revive.
- **Escrita:** o vencimento vai ao banco quando anda um minuto ou mais (junto
  com o "último acesso"), então o banco fica no máximo um minuto atrás do uso.
  A conferência do vencimento é pela memória do processo; o `updateMany` da
  reconferência confere só `endedAt`, porque o `expiresAt` gravado pode estar
  esse minuto atrás e derrubaria quem voltou a mexer no fim das 2h.
- **Resposta:** `401` com `{ code: 'SESSAO_ENCERRADA', motivo: 'INATIVIDADE' }`.
  `INATIVIDADE` não é um `SessionEndReason`: a sessão vencida não ganha
  `endedAt`, como a que chega às 24h. O motivo é deduzido de `expiresAt` antes
  de `createdAt` + 24h. Nas 24h, `motivo` é `null`.
- **Limite:** o cabeçalho vem do navegador; quem forjar `X-Inativo: 0` mantém
  a própria sessão viva, o mesmo que conseguiria mexendo o mouse.
  Com mais de uma réplica da API, cada uma vê o uso que passou por ela e a que
  escrever por último no banco vence; sem efeito hoje (uma réplica).

## Presença em tempo real (`src/auth/presenca.ts`, `presenca.gateway.ts`)

Como no monitor do MW: cada aba logada do site abre um socket no namespace
`/presenca` com o token. Online no site é ter aba aberta agora; fechou a aba,
o socket cai e a pessoa sai do online na hora. O app não abre socket: lá
online é ter feito requisição nos últimos 2 minutos.

- **Conexão:** o token passa por `conferirSessao` (sessão encerrada não
  conecta e recebe `sessao:recusada`). A aba entra na sala `sessao:<sid>` e
  guarda na memória do socket IP, `User-Agent`, quando abriu, a tela e desde
  quando está nela. As mensagens esperam a conferência terminar.
- **`pagina`:** a aba avisa cada troca de tela.
- **Fim do token:** o socket cai sozinho quando o token vence (24h), em vez de
  seguir conectado com a sessão já vencida.
- **`monitor:entrar`:** a tela do painel entra na sala do monitor (só o dev,
  lido do banco) e recebe `sessoes:mudou` a cada aba que abre, fecha ou troca
  de tela, a cada login (`abrirSessao`), tentativa de login gravada
  (`registrarTentativa`, alimenta os alertas), sessão encerrada e sessão
  vencida por inatividade. O aviso não leva dados: a tela busca de novo pela
  rota REST. O painel não consulta a API sozinho: só busca nesses avisos e
  quando o socket reconecta.
  A sessão parada há 2 min ou mais que volta a fazer requisição também avisa
  (`conferirSessao`): no app é isso que a põe online, e não há socket para
  avisar.
  O que muda só com o tempo não gera aviso: o app sair do "online" (2 min),
  "em uso" (15 min) e a sessão que vence sem fazer outra requisição. Esses estados
  aparecem na próxima busca, que vem com o próximo aviso de qualquer pessoa.
- **Encerrar** desconecta na hora as abas das sessões encerradas
  (`derrubarAbas`); o front então confere a sessão pela API e cai no login.
- **Painel:** `GET /sessions` lê as abas abertas (`fetchSockets`, memória do
  processo) e devolve `abas` (tela, desde quando, aberta desde, IP) em cada
  sessão. Aba aberta de uma rede que a sessão nunca usou nas requisições gera
  o alerta `aba_outra_rede` (médio).

### Para não pesar

- Abrir, fechar e trocar de tela é só memória do socket: nada vai ao banco
  (a conexão confere a sessão pelo cache de `conferirSessao`).
- Os avisos ao monitor são juntados em no máximo um a cada 2 s; sem ninguém no
  monitor, não vão a lugar nenhum.
- O painel é calculado no máximo uma vez a cada 2 s e dividido entre todas as
  telas abertas (só "esta é a sua sessão" muda por pedido); os alertas de
  login, que varrem 24h de tentativas, ficam 30 s em cache. Encerrar limpa o
  cache, e qualquer aviso ao monitor também o invalida (`versaoDaPresenca`):
  o painel lido no recarregar da tela, antes de a aba nova se identificar,
  ficava 2 s em cache e mostrava a própria pessoa offline.
- A tela do painel busca de novo quando `monitor:entrar` responde `ok`, não
  no `connect`: só aí a aba já se identificou e está na sala do monitor. E
  cada busca cancela a que estiver em andamento: o react-query 3 devolveria
  a que já saiu, de antes da mudança.
- Com mais de uma réplica da API, a presença precisaria de um adapter
  compartilhado (Redis) para o socket.io; hoje a API roda numa só.

## Encerrar (`encerrarSessoes`)

| Quando | O que cai | Motivo |
| --- | --- | --- |
| `POST /auth/logout` (Sair no site e no app) | só a sessão deste aparelho | `LOGOUT` |
| Painel de sessões | as escolhidas, ou todas de uma pessoa | `ADMIN` |
| Pânico no painel (`POST /sessions/end-all`) | toda sessão em uso, de todo mundo, menos a de quem pede | `ADMIN` |
| Bloqueio de conta (`PUT /users/:id/block`) | todas da pessoa | `BLOCKED` |
| Redefinição de senha (Esqueci a senha) | todas da pessoa | `PASSWORD_CHANGED` |
| Troca de senha pelo perfil | todas, menos a de quem trocou | `PASSWORD_CHANGED` |

Encerrar não bloqueia: a pessoa entra de novo com a senha. Para impedir, é o
bloqueio de conta (`docs/autenticacao.md`).

**Pânico** (`todas: true`): só as sessões em uso (`endedAt` nulo e
`expiresAt` no futuro). As vencidas também têm `endedAt` nulo e ficam um ano
na tabela. Sem esse recorte, o pânico as marcaria como encerradas pelo painel
e reescreveria o histórico desse ano. A rota exige
`{ confirmacao: 'ENCERRAR' }` (`PALAVRA_DO_PANICO`, `@Equals`): é a mesma
palavra que o painel pede para digitar, e uma chamada solta não derruba
ninguém.

## Painel (`src/logs/sessoes.controller.ts`, `sessoes.service.ts`)

Só o dev (`@Roles(Role.DEV)` na classe), como o registro de tentativas de
login: IP, aparelho e por onde cada pessoa andou são investigação de
segurança.

| Método | Rota | O que faz |
| --- | --- | --- |
| `GET` | `/sessions` | sessões abertas agrupadas por pessoa, com as abas abertas, resumo e alertas |
| `POST` | `/sessions/end` | `{ ids: [] }` (1 a 200): encerra essas sessões. A de quem pede nunca entra (`400`: use Sair) |
| `DELETE` | `/sessions/users/:userId` | encerra todas da pessoa; para quem pede, as outras dele |
| `POST` | `/sessions/end-all` | `{ confirmacao: 'ENCERRAR' }`: pânico, encerra toda sessão em uso menos a de quem pede (`400` sem a palavra) |
| `GET` | `/sessions/:id/history` | uma sessão só: aparelho, como entrou e terminou, telas abertas nela e as ações da pessoa entre o login e o fim |
| `GET` | `/sessions/users/:userId/timeline` | linha do tempo (`de`, `ate` ISO; `tipos=acessos,paginas,acoes`) |

### `GET /sessions`

- **Sessões abertas:** `endedAt` nulo e `expiresAt` no futuro, até 5000 (teto
  marcado com `ponytail`). Cada uma traz o aparelho lido do `User-Agent`
  (`descreverDispositivo`), os navegadores que já usou, se está online (aba
  aberta agora; no app, requisição nos últimos 2 min), as abas e se é a
  sessão de quem vê (`minha`).
- **Por pessoa:** nome, foto, perfil, se a conta está bloqueada, online, último
  acesso, as sessões e os alertas dela.
- **Resumo:** pessoas online, sessões abertas, pessoas com sessão e alertas por
  nível.

### Alertas (`src/logs/alertas-de-sessao.ts`)

Regras puras, testadas em `alertas-de-sessao.spec.ts`. Os níveis foram
ajustados para quem usa o sistema aqui: muita gente no celular, trocando de
Wi-Fi para 4G no meio da sessão.

| Alerta | Nível | Regra |
| --- | --- | --- |
| `navegador_mudou` | alto | a mesma sessão usada por navegadores/sistemas diferentes (versão não conta): token copiado |
| `ip_novo` | médio | o login veio de uma rede que a pessoa nunca usou em 90 dias (só para quem já tinha login antes) |
| `uso_simultaneo` | médio | duas sessões da pessoa em uso nos últimos 15 min, de redes diferentes |
| `aba_outra_rede` | médio | aba aberta (socket) de uma rede que a sessão nunca usou nas requisições |
| `ip_mudou` | baixo | a sessão usou mais de uma rede |
| `senha_errada` | médio (3+) / alto (10+) | senhas erradas da pessoa em 24h |
| `ip_varias_contas` | médio (3+) / alto (10+) | um IP errou a senha de várias contas em 24h |
| `varredura_cpf` | alto | um IP tentou `CPFS_INEXISTENTES_PARA_CAPTCHA`+ documentos sem cadastro em 24h |
| `login_travado` | médio / alto | conta com o login bloqueado por tempo agora (médio) ou travada até redefinir a senha (alto) — `loginsBloqueados` |
| `bloqueada_tentou` | médio | conta bloqueada entrou com a senha certa em 24h |
| `captcha_desligado` | alto | produção sem `TURNSTILE_SECRET_KEY` |

Rede, para comparar IPs: IPv4 inteiro (sem `::ffff:`) e IPv6 pelo /64
(`redeDoIp`) — o IPv6 troca o final sozinho na mesma conexão.

Do monitor do MW ficaram de fora o "sessão longa" (aqui a sessão não passa de
24h) e o "fora do navegador" (o app manda o `User-Agent` do sistema, e todo
uso pelo app viraria alerta).

### Avisos no Discord (`src/common/discord.ts`)

Com `DISCORD_WEBHOOK_URL` preenchida, o sistema publica num canal do Discord.
É só saída: nada vem de lá para cá. O webhook é próprio, separado do da VM
(`docs/deploy.md`), para os avisos aparecerem com outro nome na conversa.

| Aviso | Quando | De onde sai |
| --- | --- | --- |
| 🔑 entrou no sistema | login de dev, super admin ou admin de igreja, por senha ou Google | `AuthService.login`, na hora |
| 🔒 login bloqueado | 3ª, 6ª e 9ª senha errada, de qualquer conta | `AuthService.conferirLogin`, na hora |
| 🔒 senha atual errada | 5º erro de quem já está logado (trocar senha ou e-mail, vincular Google): possível sessão roubada | `conferirSenhaAtual`, na hora |
| ⛔ conta bloqueada | bloqueio pelo painel; sem o motivo, que é interno | `UserService.bloquear`, na hora |
| 🚨 / ⚠️ anomalia | os alertas do painel acima | `AlertasNoDiscordService`, a cada minuto |

- **Quais alertas vão** (`vaiParaODiscord`): todos os altos; dos médios,
  `ip_novo`, `uso_simultaneo`, `aba_outra_rede` e `senha_errada` só de
  dev, super admin ou admin, porque no resto das pessoas são do dia a dia. Os
  baixos não vão, nem o `login_travado`, que o próprio login já avisou.
- **Repetição:** cada alerta avisa uma vez a cada 24h, e de novo se subir de
  nível. A memória é do processo: depois de um deploy, os ainda ativos voltam.
- **Fila:** ninguém espera o Discord. Os avisos passam por uma fila na memória
  e o que se acumula vai junto numa mensagem, porque o Discord limita as
  mensagens por minuto: sem isso, uma rajada de bloqueios provocada de
  propósito esconderia um admin entrando. Discord fora do ar: tenta de novo a
  cada minuto (a hora no texto é a do fato). Reiniciar a API perde o que
  estava na fila.
- **Nomes** passam por `limpo`: o cadastro é público, e o nome poderia trazer
  link, convite ou menção.
- **Testes** nunca publicam: `test/sem-discord.ts` esvazia a variável, que o
  `@prisma/client` carregaria do `.env`.
- **Privacidade:** vão nome, perfil, igreja, IP e navegador. CPF, e-mail e
  motivo do bloqueio, não. O canal deve ser privado.
- Tesouraria e admin de evento (`EventAdmin`) não geram aviso de entrada.

### Linha do tempo

Junta, num período (padrão 24h, máximo 31 dias):

- **acessos:** tentativas de login da pessoa (`LoginAttempt`) e o fim de cada
  sessão (saiu, encerrada pelo painel e por quem, bloqueio, troca de senha);
- **paginas:** as telas abertas (`SessionPageView`);
- **acoes:** o que ela mudou (`Log` com ela como autora), uma linha por
  requisição, com o nome da operação (`operationLabel`).

O histórico de uma sessão (`GET /sessions/:id/history`) pega as ações pelo
`sessionId` gravado em cada escrita (ver `docs/logs-e-auditoria.md`); só o
histórico anterior a essa coluna entra pela pessoa e pelo horário.

Cada fonte traz até 200 eventos. Se alguma bateu no limite, o que é mais
antigo que o último evento dela fica para a próxima página (`juntarFontes`) e
a resposta traz `cursor`; a próxima página pede `ate = cursor` e o front
descarta os repetidos pelo `id`.

Requisições de leitura e erros não entram: o ICCV não grava requisições no
banco (só no log do processo).

## Retenção

**1 ano**, para as quatro partes juntas: sessões, telas abertas, tentativas
de login (entradas) e registro de atividades. São ligadas entre si (a entrada
abre a sessão, a atividade aponta para a sessão em que foi feita), e prazos
diferentes quebrariam esse vínculo.

- **Por que 1 ano:** o Marco Civil da Internet (Lei 12.965/2014, art. 15)
  obriga o provedor de aplicação a guardar os registros de acesso (data, hora
  e IP) por pelo menos 6 meses, sob sigilo; 1 ano dá folga. A LGPD (art. 6º,
  III, e art. 16) pede que não fiquem para sempre. Decisão de 30/11/2026.
- **TimescaleDB:** atividades, entradas e telas são hypertables com
  retenção de 1 ano no próprio banco (ver `docs/logs-e-auditoria.md`,
  Retenção e TimescaleDB).
- **Rotina:** `CronService.purgarHistoricoDeAcesso`, todo dia às 4h
  (`RETENCAO_DO_ACESSO_DIAS = 365`). Atividades e entradas saem em lotes de
  5000 (na primeira vez a tabela de atividades pode ter anos de registro);
  telas por data; sessões só as que acabaram ou venceram há mais de 1 ano
  (aberta não sai).
- **Fora:** o histórico do dinheiro (`PaymentLog`) tem prazo próprio (fiscal)
  e não é apagado por esta rotina.
- **Ordem judicial** pode pedir guarda por mais tempo de um caso (Marco Civil,
  art. 15, §2º): aí os registros daquele caso precisam ser separados antes da
  limpeza. Até 30/11/2026 as sessões saíam com 90 dias (abaixo do mínimo
  legal) e entradas e atividades nunca saíam.

## Testes

- `src/auth/sessoes.spec.ts`: memória e reconferência por minuto, último
  acesso gravado na volta à memória, IP novo
  gravado na hora, token com `sid` de outra pessoa, encerrar neste processo e
  em outro, troca de senha mantendo a sessão de quem trocou, `paginaValida`.
- `src/auth/jwt.strategy/jwt.strategy.spec.ts`: token sem `sid` não vale.
- `src/logs/alertas-de-sessao.spec.ts`: cada regra de alerta e `juntarFontes`.
- `src/logs/logs-acesso.spec.ts`: o painel é só do dev.
- `src/logs/alertas-no-discord.spec.ts`: o que vai para o Discord, sem repetir.
- `src/common/discord.spec.ts`: a fila (rajada, limite, Discord fora do ar) e a limpeza dos nomes.
