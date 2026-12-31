# Eventos

O módulo de eventos é o CRUD central do sistema: cadastro do evento (nome,
datas, cores, módulos, termo), seus grupos de inscrição e a loja de produtos.
Ele decide também quem enxerga cada evento — catálogo público, painel do
admin ou ensaio de configuração.

Arquivos: `src/event/event.controller.ts`, `src/event/event.service.ts`,
`src/event/dto/event.dto.ts`, `src/event/event-visibility.ts`,
`src/event/event-modules.ts`, `src/event/event-quadrante.ts`,
`src/event/event-terms.ts`.

## Tipo do evento (`EventType`)

`CURSILHO`, `RETIRO` ou `OUTRO`. O backend não muda nada por tipo: ele só decide
o que o cadastro do front já traz pronto (Cursilho e Retiro nascem com os grupos
de inscrição de cada um; Outro nasce sem grupo nenhum) e o selo do evento. Tipo
fora da lista é `400` (`@IsEnum`), e não erro do banco.

## Status do evento (`EventStatus`)

| Status | Efeito |
| --- | --- |
| `ACTIVE` | Aberto ao público: aparece na área do usuário para qualquer inscrito. Padrão ao criar. |
| `INACTIVE` | Desligado: some da área do usuário para todo mundo. A loja de produtos do evento também fecha — comprar devolve `400` ("A loja deste evento está fechada"), mesmo com `data.publicStore` ligado. |
| `TEST` | Ensaio de configuração: só quem administra a igreja do evento (ou super admin) enxerga. Para os demais o evento simplesmente não existe (`404`). |

**Igreja em teste** (`ChurchStatus.TEST`, implantação) vale como ensaio para todos os eventos dela, inclusive os `ACTIVE`: só quem administra aquela igreja (ou super admin) vê na lista e abre o evento; para os demais ele some do catálogo e o detalhe responde `404`. A regra mora em `src/event/event-visibility.ts` (`filtroDeEventoEmTeste` na lista, `assertEventIsVisible` no detalhe). Antes só o filtro de igrejas da home escondia a igreja em teste, e os eventos dela seguiam aparecendo em "Todas".

O campo antigo `Event.isActive` continua no banco mas está `@ignore` no
Prisma: nada lê ou escreve nele hoje, quem manda é `status`.

Arquivo: `prisma/schema.prisma` (enum `EventStatus`).

### Igreja no detalhe do evento

`GET /events/:id` traz da igreja `modulePayment` (o módulo Eventos do plano da igreja, que inclui a cobrança online — ver `docs/planos.md`), `name` (o cabeçalho das
planilhas exportadas da página do evento) e `chargesOnline` (módulo ligado e
gateway ativo, calculado por `igrejaCobraOnline`; o painel mostra "Conferir no
gateway" só com ele ligado).

### Contagens da lista do painel

A lista de eventos do painel devolve, por evento, `users`, `capacity` (soma das
vagas dos grupos), `waitlist`, `bedroom`, `team` e `transport` (contagem de
transportes, para a coluna Módulos), além do `data` com os módulos ligados.
Arquivo: `src/event/event.service.ts` (`handlerReturnAllEvents`).

### Status em massa (`PUT /events/status`)

O mesmo status para vários eventos de uma vez — a barra de seleção da lista de
eventos do painel.

- **Corpo:** `{ eventIds, status }`, até 200 eventos (`MAXIMO_DE_EVENTOS_EM_MASSA`).
- **Rota:** `@Roles(ADMIN_ROLES)`. Fica antes de `PUT :idEvent` no controller,
  senão o Nest casaria "status" como um id. Sem id na URL o `EventTenantGuard`
  deixa passar, e quem confere a igreja de cada evento é o serviço.
- **Por evento:** só admin da igreja dele, ou super admin (`assertChurchAccess`
  com `Role.ADMIN`, a mesma régua da edição). Tesouraria não muda status.
  Evento de igreja sem Eventos no plano volta em `falhas` ("O plano da igreja
  não inclui o módulo Eventos"); super admin e dev passam.
- **Gravação:** um `updateMany` só, com os que passaram. Trocar o status é só
  gravar o campo; a edição completa não faz nada além disso com ele.
- **Resposta:** `{ atualizados, falhas: [{ eventId, nome, motivo }] }`. Evento
  de outra igreja ou id que não existe volta em `falhas`, sem impedir os outros.

Arquivos: `src/event/event.service.ts` (`atualizarStatusEmMassa`),
`src/event/dto/status-em-massa.dto.ts`, `src/event/status-em-massa.spec.ts`.

## Equipe do evento: admins e tesoureiros(as)

Quem cuida de um evento sem ser admin da igreja. **Pode ser qualquer usuário do sistema**, membro da igreja ou não. Nenhum dos dois é perfil: não muda `User.role` nem `perfilEfetivo`, e quem só tem esses vínculos continua usuário comum fora do painel.

- **Onde se define:** no cadastro e na edição do evento (`POST /events` e `PUT /events/:idEvent`), pelos campos `adminIds: string[]` e `tesoureiros: { userId, kind }[]` (no multipart, JSON em texto). Omitido, nada muda; enviado, **vira a lista** (quem saiu perde o vínculo). Os tesoureiros também se alocam pela Tesouraria (`events/:idEvent/tesoureiros`, ver `docs/tesouraria.md`). Membros **não** mexe aqui: lá é só o perfil na igreja.
- **Quem define:** o admin da igreja do evento (e dev/super admin). O admin de evento edita o resto do evento, mas mandar `adminIds`/`tesoureiros` volta 403 — senão ele se daria tesoureiro(a) completo e chegaria à Tesouraria.
- **Qualquer perfil entra** — super admin, admin ou tesouraria da igreja também: o vínculo só soma, e vale o maior perfil. **A recusa (400) nunca conta o perfil de ninguém:** só quem não existe e a mesma pessoa duas vezes na lista. Até 13/10/2026 recusava por perfil com o nome e o perfil da pessoa na mensagem ("Fulana é super admin…") — um vazamento do perfil de terceiros. Tudo é conferido antes de qualquer escrita (`validarEquipe`); na edição a gravação é numa transação interativa à parte (`gravarEquipe`), porque `deleteMany` + escrita na forma em array perde as escritas no middleware de auditoria.
- **E-mail:** quem ganha o papel (ou troca de tipo de tesoureiro) recebe um aviso depois de gravar, sem a tela esperar por ele — ver "Acesso ao evento" em `docs/email.md`.
- **No detalhe:** `GET /events/:id?painel=true` devolve `admins: [{ user }]` e `treasurers: [{ kind, user }]` (id, nome, e-mail, foto), para o formulário vir preenchido. O catálogo não traz.

### Admin de evento (`EventAdmin`)

- **Modelo:** tabela `event_admins`, chave `(eventId, userId)`, `createdById`. Apagar o evento ou a pessoa apaga o vínculo; vínculo de igreja desativada não vale. Migration `20261013120000_admins_de_evento` (só cria a tabela). No log: "Admin do evento".
- **O que faz:** dentro do evento, vale como o admin da igreja — editar, inscritos (inclusive inscrever quem está no cadastro da igreja do evento), lista de espera, equipes, quartos, transporte, crachás, check-in, quadrante e **os pagamentos** (conferir, dar baixa, estornar, entrega de produtos). **Não** apaga o evento (rota só de dev), não cria eventos, não muda status em massa, não define a equipe do evento e **não vê a Tesouraria** (o módulo).
- **Fora do evento:** a lista de Membros da igreja do evento (sem os pedidos) e o cadastro das pessoas que a igreja alcança — ver e **editar o perfil**, com os dados sensíveis. Não troca e-mail nem CPF (com o e-mail trocado, o "esqueci a senha" daria a conta a ele) e não edita quem tem perfil de painel (`docs/usuarios.md`). Vê os pagamentos de uma pessoa só nos eventos das igrejas dele.
- **Como a rota o aceita** (`src/auth/admin-do-evento.ts`): `@AceitaAdminDoEvento()` na classe dos controllers do evento (eventos, pagamentos, quartos, equipes, transporte, crachás, check-in) no `GET churches/:churchId/membros` e no `GET /users` (recortado no service, ver `docs/usuarios.md`). Nas rotas do evento sem `@Roles` (inscrever outra pessoa, ver os pagamentos de um inscrito) o `EventTenantGuard` também aceita o admin deste evento, para quem tem perfil em outra igreja. Vale **só em rota cujo `@Roles` aceita admin** — rota só de dev continua fechada mesmo marcada. O `RolesGuard` deixa passar quem tem algum vínculo; o `EventTenantGuard` cobra que seja **deste** evento (rota sem evento, como criar evento, recusa); o `ChurchTenantGuard`, que seja de um evento **desta** igreja. O controller dos tesoureiros fica sem a marca de propósito.
- **No painel:** `GET /events?painel=true` traz os eventos dele (ensaio inclusive), e `GET /events/:id?painel=true` abre o evento dele.
- **Lista do painel (`findAll`):** o evento de que a pessoa é admin entra num `OR` com o filtro de ensaio dela. Para o super admin e o dev esse filtro é vazio (`{}`) e fica fora do `OR`, porque o Prisma descarta `{}` dentro de `OR`: o `OR` virava só "os eventos de que ele é admin". Foi o que, em 30/11/2026, fez o DEV que era admin do Evento Teste ver só esse evento no painel. Com teste em `event-visibility.spec.ts`.
- **Sessão:** `login`, `/auth/validate` e `/auth/admin/validate` mandam `eventAdmins` (`eventId`, `eventName`, `churchId`, `churchName`, `modulos`). O painel admite quem tem perfil de painel **ou** vínculo de tesoureiro **ou** de admin de evento.
- **Testes:** `event-tenant.guard.spec.ts`, `roles.guard.spec.ts`, `inscricao-de-terceiros.spec.ts`, `quadrante-acesso.spec.ts`, `event-equipe.spec.ts`.

## Visibilidade

- **Catálogo (área do usuário):** todo evento `ACTIVE`/`INACTIVE` aparece,
  de qualquer igreja — inclusive para quem administra. Evento `TEST` só
  aparece para quem administra aquela igreja específica.
- **Painel administrativo:** a lista já vem recortada pelas igrejas de quem
  pediu (`emPainel=true`); a regra de `TEST` se aplica em cima disso.
- **`filtroDeEventoEmTeste`** (filtro de listagem) e **`podeVerEventoEmTeste`**
  (caso a caso, em `findOne`/`assertEventIsVisible`) olham a igreja do evento,
  não o perfil efetivo do usuário: quem é admin numa igreja e tesouraria em
  outra não vê o ensaio da igreja onde só cuida da tesouraria. Super admin
  atravessa todas. Fora do alcance, o evento `TEST` devolve `404` como se não
  existisse.

Arquivos: `src/event/event-visibility.ts`, `src/event/event-visibility.spec.ts`.

### Página pública (`GET /public/events/:id`, sem login)

A página do evento abre sem login no site, e só a inscrição pede login ou
cadastro. Como a rota não tem autenticação, ela **não** usa o `findOne`, que
devolve o evento inteiro. A consulta e a resposta dela são próprias, e tudo é lista fechada:

- **Quem aparece:** só evento `ACTIVE`, de igreja `ACTIVE` com o módulo Eventos
  no plano. Evento em teste ou desligado, igreja em implantação, fora do ar ou fora do
  plano, id inexistente: todos respondem o mesmo `404`, para não revelar o que existe.
  Id que não é UUID responde `400` (`ParseUUIDPipe`).
- **`data`:** sai só `description`, `shortDescription`, `localName`, `address`,
  `neighborhood`, `city`, `state`, `zipCode`, `linkMaps`, `hideVacancies`,
  `logoUrl`/`coverUrl` (só http(s)) e `colors` (só hex `#rrggbb`). Chave nova
  em `data` não vaza: precisa entrar em `CHAVES_DE_TEXTO`.
- **Grupos:** só os ativos, campo a campo (`id`, `name`, `active`, `opensAt`,
  `closesAt`, `capacity`, `roles[].registered`). O `link` do WhatsApp não sai.
  Com `hideVacancies`, a capacidade sai nula e a contagem, vazia.
  No catálogo com login (`GET /events` e `GET /events/:id` sem `painel=true`)
  também não saem os números (`semVagas`): contagens nulas, e a capacidade
  nula ou `0` no grupo lotado, para a inscrição avisar da lista de espera.
- **Nunca sai:** equipe, igreja, preços, produtos, termos, módulos ou cobrança.
- **Só leitura:** inscrever-se, pagar e comprar continuam nas rotas autenticadas.

- **Imagens:** `logoUrl`/`coverUrl` também recusam aspas, parênteses, `;`, `\` e
  espaço. A capa vai para um `url(...)` do CSS, e esses caracteres fechariam o
  `url(...)` e abririam outra regra de CSS na página.
- **Freio por IP (`dentroDoLimite`):** até 600 requisições por minuto por IP; passou
  disso, `429`. O teto é folgado de propósito: depois de um aviso no culto, a
  igreja inteira abre o link pelo mesmo Wi-Fi, ou seja, pelo mesmo IP. O freio
  segura script em laço, não gente. O IP é o de quem chamou porque `trust proxy`
  está ligado. A contagem fica na memória do processo: com mais de uma instância
  da API, cada uma conta a sua, e aí o freio precisa ir para o proxy ou para um
  store compartilhado. O mapa guarda no máximo 10 mil IPs: chegou nisso, zera
  (12/2026). Antes ele só varria as janelas vencidas, e com 10 mil IPs vivos
  no mesmo minuto nada saía — o mapa crescia e cada pedido varria tudo.

Arquivos: `src/event/evento-publico.controller.ts`, `src/event/evento-publico.spec.ts`.

## Campos de `data` (JSON livre do evento)

`Event.data` é um JSON sem coluna própria, para não exigir migração a cada
configuração nova. Campos conhecidos:

| Campo | Tipo | Uso |
| --- | --- | --- |
| `modules` | `{ bedrooms, teams, transport: boolean }` | liga/desliga as abas de Quartos, Equipes e Transporte. Ausente equivale a **ligado** (eventos antigos não têm a chave). |
| `showQuadrante` | `boolean` | mostra o quadrante de equipes (e-mail, celular, nascimento). Ausente equivale a **desligado** — dado sensível não se abre por acidente. Só vale com `modules.teams` ligado. |
| `publicStore` | `boolean` | quem compra na loja de produtos: `true` libera qualquer cadastrado; ausente/`false` restringe a quem já tem inscrição confirmada no evento. |
| `colors` | objeto livre | paleta de cores do evento (tela do front). |
| `registrationTerm` | `string` (HTML) | termo de inscrição exigido na hora de se inscrever. Vazio de verdade (inclusive `<p><br></p>` do editor) conta como "sem termo" — ver `termoDeInscricao`/`exigeAceiteDeTermo`. |
| `coverUrl`, `logoUrl`, `logoUrlInverted` | `string` (URL Firebase) | gravados pelo serviço depois do upload, não vêm do corpo. |
| `minorTermUrl` | `string` (data URI base64) | termo de autorização para menores, salvo direto no banco. |
| `minorAgeLimit` | `16 \| 18` | até que idade (no primeiro dia do evento) o termo de autorização é exigido. Normalizado por `idadeDoTermo`: só `18` vale 18, o resto é 16. Ausente na edição mantém o atual; mudar com inscritos reclassifica — ver `docs/inscricoes.md`. |
| `logoBase64`, `coverBase64` | `string` (data URI) | só aparecem na resposta quando `embedImages=true` é pedido; nunca gravados. |

Na edição (`update`), `data` é gravado por inteiro — o que não vem no corpo
some. Para não apagar configuração por omissão, o serviço preserva
explicitamente `modules`, `colors`, `showQuadrante`, `publicStore` e `minorAgeLimit` quando
ausentes no corpo (herdam o valor atual do evento). Os demais campos de
`data` seguem a regra geral: ausente é apagado.

Arquivos: `src/event/event.service.ts` (bloco de `update`, em torno da
gravação de `safeData`), `src/event/dto/event.dto.ts`.

## Módulos do evento

Mora em `data.modules`, com três chaves conhecidas: `bedrooms`, `teams`,
`transport`. Controla se a aba correspondente aparece no painel.

- **`modulosDoEvento`/`moduloAtivo`:** leem o estado atual; ausência vale
  ligado.
- **`normalizarModulos`:** reduz o que veio do corpo às três chaves
  conhecidas e a booleano — um valor não-booleano (ex.: string) não liga
  módulo por engano.
- **`modulosDesligados`:** compara antes/depois e devolve só os módulos que
  estavam ligados e passaram a desligado nesta edição.
- **Trava ao desligar:** `assertModulosPodemDesligar` impede desligar um
  módulo que já tem cadastro (quartos, equipes ou transporte existentes) —
  devolve `400` pedindo para apagar os registros antes.

Arquivos: `src/event/event-modules.ts`, `src/event/event-modules.spec.ts`.

## Certificado de participação

Também vem no cadastro e na edição do evento: o campo `certificate` do
multipart (JSON em texto — `{ enabled, workload, signers }`), gravado em
`event_certificates` na mesma transação. Omitido, nada muda. Fica fora de
`data`, que é público, porque leva a imagem da assinatura de gente. Regras,
geração e verificação em `docs/certificados.md`.

## Quadrante de equipes

`showQuadrante` (em `data`) libera a lista de e-mail, celular e data de
nascimento da equipe. Ao contrário dos módulos, **ausente é desligado** —
dado sensível exige decisão explícita de quem organiza. Mesmo ligado, sem o
módulo `teams` o quadrante não existe (não há equipe para mostrar).

Arquivo: `src/event/event-quadrante.ts`.

## Imagens (capa e logo)

- **Upload:** capa e logo chegam como arquivo multipart (`coverFile`,
  `logoFile`) na criação e edição, e sobem ao Firebase Storage
  (`uploadImgFirebase`) em `events/{eventId}/cover/...` e
  `events/{eventId}/logo/...`. As URLs voltam para `data.coverUrl` e
  `data.logoUrl`. Na edição, trocar a logo também gera uma versão preta
  sobre fundo transparente (`sharp`) em `data.logoUrlInverted`.
- **Termo de menor:** o arquivo (`termFile`) não sobe ao Storage — fica
  salvo como data URI base64 direto em `data.minorTermUrl`.
- **Cache de imagem embutida (PDF):** `findOne` aceita `?embedImages=true`,
  usado só pela geração de crachá/PDF (custa ~1,5s por imagem em cache frio,
  porque o `?alt=media` do Firebase Storage tem TTFB alto mesmo para
  arquivos pequenos). `getLogoImgFromUrl` baixa a imagem pela mesma
  allowlist do PDF (`buscarImagem`, em `src/common/imagem-externa.ts`, que
  confere cada redirect antes de segui-lo), valida tipo/tamanho e guarda o resultado num cache em memória (`imageCache`,
  até 50 entradas, TTL de 24h; erro de download cacheia por só 30s). A chave
  muda a cada edição do evento (`updateAt`), invalidando o cache sozinha ao
  trocar logo/capa. `buildEmbeddedImages` baixa logo e capa em paralelo e
  popula `data.logoBase64`/`data.coverBase64` na resposta.

Arquivos: `src/event/event.service.ts` (funções `getLogoImgFromUrl`,
`buildEmbeddedImages`, `imageCacheKey`, `setCachedImage`/`getCachedImage`),
`src/utils/uploadImgFirebase.ts`.

## Grupos e regras de inscrição

Grupos (`GroupRoles`) e suas regras de valor (`RolesRegistration`) são
editados junto do evento, no `create`/`update` (array `groupRoles` do DTO).
A janela de abertura/fechamento de cada grupo (`active`, `opensAt`,
`closesAt`) já está documentada em `docs/inscricao-em-grupos.md` — não é
repetida aqui.

**Ordem (`position`):** a posição do grupo no array `groupRoles` salvo vira a
`position` dele, no `create` e no `update`. `findOne`, `findOneClear` e o
`clonar` devolvem os grupos por `position` e, na mesma posição, pelo nome em
ordem alfabética. É essa a ordem da tela de edição e da página do evento.
Grupos de antes da migration `20261209100000_ordem_dos_grupos` ficam todos em
0, então saem em ordem alfabética até o evento ser salvo de novo.

## Clonar evento (`POST /events/:idEvent/clonar`)

Cria um evento novo com as configurações de outro. O corpo traz só o que não
pode repetir: `name`, `startDate` e `endDate`.

| Vai para a cópia | Fica no original |
| --- | --- |
| Tipo, `groupLink` e todo o `data` (textos, local, cores, módulos, termo de inscrição, loja pública...) | Inscrições (`EventOnUsers`) |
| Grupos e regras de inscrição (valores, vagas, link, ligado/desligado) | Lista de espera |
| Produtos da loja, com fotos e variantes (o estoque recomeça: o vendido sai dos pagamentos, e o evento novo não tem nenhum) | Pagamentos e checkouts |
| Certificado (ligado, carga horária, quem assina) | Check-ins |
| Quartos, equipes e transportes — só a estrutura (nome, vagas, observação, tags), sem ninguém dentro | Notícias |
| Capa, logo e logo invertida — copiadas no Storage para `events/<id novo>/` | Tesouraria |
| Termo de autorização de menores (`minorTermUrl`, base64 no banco) | Equipe do evento (admins e tesoureiros): entrar nela dispara e-mail de acesso, e clonar não avisa ninguém |

- **Passa pelo `create`:** as mesmas travas do cadastro — só quem administra a
  igreja do original (ou super admin/dev) clona; o admin só daquele evento
  passa pelo `EventTenantGuard`, mas o `create` recusa. O plano da igreja
  precisa ter Eventos, e o nome não pode repetir (`409`).
- **Nasce `INACTIVE`:** ninguém é notificado de um evento que o admin ainda vai
  revisar.
- **Janelas dos grupos:** `opensAt` e `closesAt` andam a mesma distância que o
  início do evento (o lote que abria 30 dias antes continua abrindo 30 dias
  antes).
- **Imagens copiadas, não compartilhadas:** o caminho no Storage é fixo por
  evento e sobrescrito a cada upload; com a mesma URL, trocar a capa de um
  trocaria a do outro. Se a cópia falhar, fica a URL do original
  (`copiarNoStorage`, em `src/utils/uploadImgFirebase.ts`).
- **Links de WhatsApp vão junto** (do evento e de cada grupo): o admin revisa
  na edição se o grupo da edição passada não deve ser reaproveitado.

Arquivos: `src/event/event.service.ts` (método `clonar`),
`src/event/clonar-evento.spec.ts`, `ClonarEventoDto` em
`src/event/dto/event.dto.ts`.

## Relatório de inscrições (`GET /events/:idEvent/relatorio-de-inscricoes`)

Devolve um PDF com os picos de inscrição e o tempo até esgotar de cada grupo.
`?grupos=id1,id2` escolhe os grupos (ausente: todos); id de grupo de outro
evento é ignorado, e nenhum grupo válido é `400`. `ADMIN_ROLES` mais o admin
do evento, com a igreja conferida pelo `EventTenantGuard`. Passa pela fila de
PDFs (`naFilaDaRequisicao`, ver `docs/crachas-e-pdf.md`).

O PDF (A4, no desenho do Purim: `documentoPurim`, letra Outfit embutida):

- **Faixa do alto em toda página:** marca Purim, nome do evento, período e
  "Inscrições". É um PDF de uma página só (`htmlDaFaixa`), posto por baixo de
  cada folha do relatório por `juntarSobreFundo`. O número da página fica no
  pé, à direita.
- **Abertura:** título, grupos escolhidos e quando foi gerado. Não há visão
  geral do evento: o relatório é por grupo.
- **Uma seção por grupo, cada uma numa página:** ficha, com inscritos,
  ocupação, tempo até esgotar e reposições em destaque (inscritos e vagas,
  ocupação, abertura, encerramento, primeira e última inscrição, quando
  esgotou, tempo até esgotar, pico, reposições da espera e quantos ainda
  esperam) e os gráficos:
  - **Ritmo das inscrições:** total acumulado de inscrições diretas do início
    ao fim, com a linha de vagas, o pico demarcado (faixa laranja, com
    largura mínima para não sumir num período de semanas) e as linhas de
    início (abertura do grupo, ou a primeira inscrição se veio antes) e de fim
    ("Esgotou", ou a última inscrição). A ponta da curva diz quantas são
    diretas e quantas vieram da espera;
  - **Inscrições a cada X**, com a coluna de pico em laranja. A escala muda
    com o período do grupo (`emBaldes`): o menor passo entre 1, 2, 5, 10, 15
    e 30 min, 1, 2, 3, 6 e 12 h, 1 e 2 dias e 1 semana que cubra do início ao
    fim em até 36 colunas. Um grupo que esgota em 1 h sai de 2 em 2 min; um
    aberto por um mês, de dia em dia. As colunas começam em minuto, hora, dia
    ou semana (segunda-feira) redondos de Brasília;
  - **Zoom no pico**, só quando a coluna passa de 10 min: a coluna de pico
    aberta em colunas menores, para uma largada de minutos não sumir num
    período de semanas.
- **Pico** (ficha e ritmo): a coluna de pico mais fina desenhada, a do zoom
  quando há zoom.
- Uma nota no fim explica reposição, "esgotou em" e horários.

Regras:

- **Data da entrada no grupo:** `EventOnUsersRolesRegistration.createdAt`
  (migration `20261209110000_data_da_inscricao_no_grupo`). As linhas antigas
  herdaram a data da inscrição no evento (`EventOnUsers.createdAt`). Não dá
  para usar só essa: quem entra num segundo grupo dias depois contaria na data
  do primeiro. A troca de grupo pelo admin mantém a data.
- **Reposição de vaga:** quando alguém desiste e a lista de espera anda, quem
  entra fica com a data da promoção, às vezes meses depois. Isso não é procura
  nova, e contado como inscrição empurrava o "esgotou em" e a "última
  inscrição" para meses depois. Por isso:
  - `movedUserFromWaitlistToEvent` grava em `waitlistedAt` quando a pessoa
    entrou na espera (migration `20261209120000_inscricao_vinda_da_espera`);
  - é reposição quem tem `waitlistedAt` ou entrou depois de o grupo esgotar
    (as promoções anteriores a 09/12/2026, que não têm a marca);
  - picos, ritmo, primeira e última inscrição contam só as diretas. Inscritos
    e ocupação contam todas.
- **Esgotou em:** o que vier primeiro: a inscrição direta de número
  `capacity`, ou a primeira pessoa na lista de espera do grupo (as que ainda
  esperam e o `waitlistedAt` de quem já foi promovido). A lista de espera só
  recebe gente com o grupo cheio.
- **Tempo até esgotar:** de `opensAt` do grupo até `esgotouEm`; sem
  `opensAt`, da primeira inscrição do grupo.
- **Dias e horas:** em Brasília (`America/Sao_Paulo`). As colunas não pulam
  intervalo sem inscrição. O alinhamento das colunas usa o fuso fixo -03:00
  (sem horário de verão desde 2019).

Arquivos: `src/event/relatorio-de-inscricoes.ts` (`montarRelatorio` e
`emBaldes`, as contas), `src/event/relatorio-de-inscricoes-pdf.ts` (HTML e gráficos SVG),
`src/event/relatorio-de-inscricoes.spec.ts`, métodos `relatorioDeInscricoes`
e `relatorioDeInscricoesPdf` em `src/event/event.service.ts`. A fonte vem de
`src/quadrante/quadrante-pdf.ts`.

## Exclusão do evento

| Quem pode | Bloqueios |
| --- | --- |
| Só perfil `DEV` (`@Roles(Role.DEV)`), e só administrando a igreja do evento | Evento com pelo menos 1 inscrito não pode ser apagado (`400`, mensagem com a contagem). Evento com compra na loja paga ou aguardando pagamento também não pode (`400`, mensagem com a contagem). |

A checagem de perfil é feita de novo dentro do serviço, lendo o banco (não
o token) — um usuário rebaixado de `DEV` não apaga nada mesmo com token
antigo ainda válido. Passando pelas travas, a exclusão roda numa transação
que remove em cascata: pagamentos e checkouts, quartos/equipes/transporte e
seus vínculos, lista de espera, check-ins, inscrições e por fim grupos,
regras e o próprio evento.

Arquivo: `src/event/event.service.ts` (método `remove`), rota
`DELETE /events/:idEvent` em `src/event/event.controller.ts`.

## Rotas principais

| Método | Caminho | Quem pode | Observação |
| --- | --- | --- | --- |
| `POST` | `/events` | `ADMIN_ROLES` (admin, super admin, dev) | Cria evento; igreja vem do vínculo de quem cria (super admin escolhe via `churchId`). |
| `GET` | `/events` | Qualquer autenticado | `?painel=true` traz a lista recortada pelas igrejas administradas por quem pediu; sem o parâmetro é o catálogo completo (todas as igrejas), igual para admin e inscrito. |
| `GET` | `/events/insights` | `ADMIN_AREA_ROLES` (+ tesouraria) | Números agregados, recortados pelas igrejas de quem pediu. |
| `GET` | `/public/events/:id` | **Sem login** | Página pública do evento; ver "Página pública". Fora do `EventTenantGuard`. |
| `GET` | `/events/:id` | Qualquer autenticado | `?painel=true` restringe às igrejas administradas (fora disso, `404`); `?embedImages=true` inclui `logoBase64`/`coverBase64`, só para geração de PDF. |
| `PUT` | `/events/:idEvent` | `ADMIN_ROLES` | Edita evento, grupos, produtos e imagens; só admin da igreja do evento (ou super admin, que também pode mover o evento de igreja; a tesouraria do evento vai junto, e com movimento do banco alocado nela a mudança é recusada com `409`). |
| `POST` | `/events/:idEvent/clonar` | `ADMIN_ROLES` | Ver seção "Clonar evento". |
| `GET` | `/events/:idEvent/relatorio-de-inscricoes` | `ADMIN_ROLES` (+ admin do evento) | PDF; ver seção "Relatório de inscrições". |
| `DELETE` | `/events/:idEvent` | `Role.DEV` | Ver seção "Exclusão do evento". |

Todas as rotas de `/events` passam por `EventTenantGuard`, que resolve a igreja do
evento pela URL antes da checagem de perfil.

## Catálogo x painel (tenant)

- **Catálogo:** sem `painel=true`, qualquer autenticado navega por todos os
  eventos `ACTIVE`/`INACTIVE` de todas as igrejas — o admin, aqui, é
  tratado como um inscrito comum.
- **Painel:** com `painel=true`, a lista (e a abertura de um evento
  específico) é recortada por `tenantChurchIds`, que devolve as igrejas
  onde o requisitante tem perfil em `ADMIN_AREA_ROLES` (admin, super admin,
  dev, tesouraria). Super admin recebe `null` do `tenantChurchIds` e por
  isso não é filtrado — vê tudo.
- Abrir um evento pelo painel que não é de nenhuma igreja administrada
  devolve `404`, mesmo que o evento exista.

Arquivos: `src/event/event.service.ts` (`findAll`, `findOne`),
`src/auth/tenant.ts` (`isSuperAdmin`, `tenantChurchIds`,
`churchIdsComPerfil`).

## Notificação

O evento que vira `ACTIVE` pela primeira vez (na criação, na edição ou no
status em massa) avisa os membros da igreja, uma vez só. Em igreja em
implantação o aviso espera ela sair do teste. Ver
[notificacoes.md](notificacoes.md).

## Tela correspondente

ic-front, `docs/admin-eventos.md`.

## Detalhe do evento no painel (30/11/2026)

`GET /events/:id?painel=true` só vale como painel para quem entra no painel
(perfil de área administrativa, ou tesoureiro/admin deste evento). Para os
outros, o parâmetro é ignorado e a resposta é a do catálogo: sem a equipe do
evento (com os e-mails) e com os grupos sem o `link` do WhatsApp. A página do
evento lê o link dos grupos do próprio inscrito, por outra rota.
