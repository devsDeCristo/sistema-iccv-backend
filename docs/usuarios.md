# Usuários

Cadastro, perfil e edição de pessoas do sistema. Cobre o cadastro público, a
tela "meu perfil" (`/users/me`), os campos do formulário, dados sensíveis com
consentimento (LGPD) e o que o admin pode editar de outra pessoa. Tela
correspondente no `ic-front`: `docs/login-e-cadastro.md`, `docs/perfil.md` e
`docs/usuarios.md` (painel de gestão).

## Cadastro

- **Rota:** `POST /users`, pública. A conta nova já entra: abre sessão
  (`SIGNUP`), grava a entrada em `LoginAttempt` (`method: SIGNUP`, ligada à
  sessão) e devolve o token.
- **Pelo painel:** `POST /users/panel` (super admin e dev), mesmo cadastro,
  mas **sem sessão, sem entrada e sem token** — quem foi cadastrado não
  entrou. Até 30/11/2026 o painel usava a rota pública, e cada conta criada
  pelo admin abria uma sessão no nome da pessoa e mandava o token dela ao
  navegador do admin.
- **Perfil e igreja nunca vêm do corpo:** quem se cadastra sozinho nasce
  `Role.USER` (5) e sem vínculo de igreja, mesmo que o corpo mande `role` ou
  `churchRoles` — esses campos são descartados antes de gravar. Promoção de
  perfil só acontece pelo painel (`PUT /users/:id`, por admin).
- **Igreja escolhida na inscrição:** `requestedChurchId` (uma igreja ativa) vira um **pedido de membro**, que a igreja aceita em Membros; ou `otherChurchName`, o nome livre de "Outra". Não torna ninguém membro, e a edição do cadastro (painel ou perfil) descarta os dois campos. Ver `docs/membros.md`.
- **Senha no cadastro:** se a pessoa escolheu uma senha, ela vai com hash
  bcrypt; se não veio, o cadastro fica com a senha padrão fixa do sistema
  (usada nos cadastros feitos pelo painel, até a pessoa redefinir).
- **Aceite dos termos:** `acceptedTerms: true` no corpo grava o aceite da
  versão vigente dos Termos de Uso, com IP e aparelho de quem cadastrou. Ver
  `docs/termos.md`.
- **CPF único:** CPF repetido responde `409 Conflict`.
- **E-mail obrigatório no cadastro:** sem e-mail responde `400`. O `UserDTO`
  deixa o campo opcional por causa da edição; a regra fica em
  `UserService.create`.
- **E-mail sem repetido novo:** guardado sempre em minúsculas e sem espaço
  nas pontas (`normalizarEmail`, aplicado no `UserDTO`, que serve ao cadastro,
  à edição pelo painel e ao `PUT /users/me`). Cadastrar ou **trocar para** um
  e-mail que já é de outro cadastro responde `409` com `EMAIL_EM_USO`
  (`emailEmUso`).
  - **Só no código, por enquanto:** há e-mails repetidos antigos em produção,
    então o banco não tem índice único (só um índice comum, para a busca). A
    migração `20261010120000_google_login` só passa os e-mails existentes para
    minúsculas. Duas gravações no mesmo instante com o mesmo e-mail passam; o
    índice único entra quando os repetidos antigos forem resolvidos. Para
    listá-los: `SELECT email, count(*) FROM users GROUP BY 1 HAVING count(*) > 1;`
  - **Quem já divide o e-mail** com outro cadastro continua salvando o resto
    dos dados: a checagem só vale quando o e-mail muda.
  - O login com Google não entra pelo e-mail quando ele é de mais de um
    cadastro (ver `docs/autenticacao.md`).
- **Retorno:** `access_token` (login automático) e o usuário sem o hash da
  senha.

Arquivos: `src/user/user.controller.ts`, `src/user/user.service.ts`,
`src/user/dto/user.dto.ts`.

## `/users/me` — o próprio cadastro

| Método | Rota | O que faz |
| --- | --- | --- |
| `GET` | `/users/me` | o próprio cadastro completo |
| `PUT` | `/users/me` | edita o próprio cadastro |
| `POST` | `/users/me/profile-photo` | troca a própria foto |

`GET`/`PUT /users/me` sempre agem sobre o id do token — não há parâmetro na
rota para ler ou editar outra pessoa por aqui.

### O que `PUT /users/me` recusa

- **`role` e `churchRoles`:** ignorados. Perfil de acesso só muda pelo painel.
- **`churchId`:** ignorado (é só a lente de filtro da listagem de admin).
- **`password`:** ignorado. Senha tem rota própria
  (`POST /auth/password/change`), que confere a atual antes.
- **`acceptedTerms`:** ignorado. Aceite é gravado por `POST /terms/accept`.
- **`cpf`:** não pode ser trocado por aqui — é a identidade de login. Corpo
  com CPF diferente do gravado responde `403` pedindo para falar com a
  organização.
- **`email`:** trocar exige `currentPassword` no corpo (mesma trava de 5
  erros/15 min de `conferirSenhaAtual`, ver `docs/autenticacao.md`). Sem a
  senha atual, `400`. É por este e-mail que chega a redefinição de senha —
  trocá-lo sem confirmar a senha abriria uma porta para tomar a conta a
  partir de um navegador esquecido aberto.

## Campos do cadastro

| Campo | Tipo | Observação |
| --- | --- | --- |
| `fullName`, `email`, `cpf`, `birthday`, `cellphone` | obrigatórios | CPF é único; e-mail em minúsculas e sem repetido novo (ver Cadastro) |
| `city`, `state`, `neighborhood`, `profession`, `worker` | obrigatórios | — |
| `street`, `number`, `zipCode` | opcionais | endereço; nasceram depois de cadastros já em produção |
| `congregation` | opcional, texto livre | igreja que a pessoa frequenta — **não** é uma `Church` cadastrada no sistema |
| `pastorName` | opcional, texto livre | pastor da congregação da pessoa |
| `guardianName` | opcional | nome do responsável, para menor de 18 anos; o telefone do responsável usa o mesmo campo `emergencyContact` |
| `emergencyContact` | opcional | contato de emergência (ou telefone do responsável, se menor) |
| `leadershipPosition`, `indicatedBy`, `badgeName`, `notes` | opcionais | — |
| `religion`, `diabetes`, `hypertensive` | opcionais, **sensíveis** | ver seção abaixo |

Arquivo: `prisma/schema.prisma` (`model User`), `src/user/dto/user.dto.ts`.

## Dados sensíveis e consentimento

`src/user/dados-sensiveis.ts`. Saúde (`diabetes`, `hypertensive`) e religião
(`religion`) são dados sensíveis pela LGPD (art. 11) e só existem no banco com
o consentimento específico e destacado do titular — o aceite geral dos Termos
de Uso não basta.

- **`sensitiveDataConsent: true`:** grava o que veio no corpo e marca
  `sensitiveConsentAt` (mantém a data original se já havia consentimento).
- **`sensitiveDataConsent: false`:** revoga — apaga `religion`, `diabetes`,
  `hypertensive` e `sensitiveConsentAt`, mesmo que o corpo também mande
  valores novos para esses campos.
- **Omitido:** o consentimento não é mexido. Se já havia consentido, grava o
  que veio no corpo; se nunca consentiu, os três campos são descartados
  silenciosamente (não gravam).
- Texto vazio em `religion` vira `null` ("não informado").
- A mesma regra vale nos três caminhos que tocam esses campos: cadastro,
  edição (`PUT /users/:id`, `PUT /users/me`) e aceite dos termos
  (`POST /terms/accept`, que pode carregar a decisão junto).
- **Cadastros antigos:** quem já tinha saúde/religião gravada antes de o
  consentimento existir não teve nada apagado pela migração —
  `GET /terms/status` sinaliza `precisaDecidirDadosSensiveis` para essas
  pessoas decidirem.

## Vínculos por igreja (`churchRoles`)

Só admin edita. Regras em `UserService.resolveVinculos`:

- Cada vínculo é `{ churchId, role }`, com `role` limitado a `ADMIN` (2) ou
  `FINANCE` (3) — outro valor responde `400`.
- Uma igreja não pode aparecer duas vezes na lista (`400` se repetida).
- Toda igreja citada precisa existir (`400` senão).
- **Super admin:** define a lista inteira, substituindo os vínculos atuais.
- **Admin comum:** só mexe nas igrejas que ele próprio administra. Vínculos da
  pessoa em igrejas fora do seu alcance são preservados como estavam — um
  admin de uma igreja não apaga, mesmo sem querer, a permissão que alguém tem
  na igreja vizinha. Admin sem nenhuma igreja administrada responde `403` ao
  tentar dar permissão.
- **O líder espiritual segue admin da igreja que lidera**
  (`assertLiderSegueAdmin`): tirar o admin dele nessa igreja — ou trocar por
  tesouraria — responde `409` ("É o líder espiritual de …: troque o líder em
  Igrejas antes"). É por esse vínculo que o pastor entra no painel e dá a
  confirmação dele nas Solicitações; sem ele, as solicitações da igreja ficam
  presas em "aguardando pastor". Vale para a edição individual e a em massa
  (que volta a pessoa em `falhas`, com o motivo). Só barra a **perda**: o
  líder que já estava sem o vínculo (dado antigo) não trava outras edições do
  cadastro dele. Desde 07/11/2026; teste em `lider-segue-admin.spec.ts`.
- Gravar `churchRoles` recalcula `User.role` (o perfil efetivo) na mesma
  transação.

## O que o admin pode editar

`PUT /users/:id`, autenticado (`JwtAuthGuard`), regra no service:

- **Usuário comum:** só edita o próprio cadastro (id do token = `:id`), e só
  pela tela de perfil (`PUT /users/me`) — usar `PUT /users/:id` diretamente
  para o próprio id responde `403` pedindo para usar a tela de perfil (evita
  trocar CPF/e-mail sem a validação de `updateMe`).
- **Quem a igreja alcança (`userChurchScope`):** quem tem vínculo de painel com ela, quem está inscrito ou na lista de espera de um evento dela, **os membros dela e quem pediu para ser membro** (`memberChurchId`/`requestedChurchId`). Os dois últimos entraram quando a tela de Usuários passou a ser só do super admin: a igreja chega numa pessoa pelos inscritos do evento e por Membros, e um membro que nunca se inscreveu em evento precisa abrir o cadastro. Vale para ler, alterar e para a lista `GET /users` (que as telas de evento usam).
- **Quem alcança o cadastro de quem (`assertUserInScope`, `assertCanReachUser`):**
  - **ler** (`GET /users/:id`, `/users/:id/groups`): admin e tesouraria das
    igrejas da pessoa. A tesouraria **não recebe a ficha** (`CAMPOS_DA_FICHA`:
    saúde e religião, LGPD art. 11, contato de emergência, observações e
    responsável); só quem é admin de uma igreja da pessoa, o super admin/dev
    ou o próprio titular recebem. Os campos da conta (`CAMPOS_DA_CONTA`, com
    o **valor do dízimo**) não saem para ninguém por aqui: a pessoa pode ser
    membro de outra igreja. A exceção é `sensitiveConsentAt`, que vai junto
    com a ficha porque o formulário de edição depende dela;
  - **alterar** (`PUT /users/:id`, foto): só quem é **admin** de uma igreja
    da pessoa. Quem é admin na A e tesouraria na B não edita quem só tem
    relação com a B. Até 09/10/2026 o escopo de edição e da foto incluía as
    igrejas onde ele era só tesouraria;
  - fora disso, `403` ("Este usuário é de outra igreja").
- **Grupos da pessoa (`GET /users/:id/groups`):** para o painel, só os de
  eventos das igrejas de quem pede (antes vinham os de todas, com o link do
  WhatsApp). O link nunca sai nos grupos da lista de espera.
- **Campo `role` só é considerado se quem edita for admin.** Para os demais,
  `role` e `churchRoles` são descartados do corpo antes de gravar (o
  formulário de perfil manda o objeto inteiro de volta).
- **Conta Dev:** só outro Dev mexe nela — em qualquer campo, não só `role`.
  Vale para editar dados, trocar foto e mudar permissão; protege contra tomar
  a conta trocando e-mail e pedindo redefinição de senha por fora da trava de
  perfil.
- **E-mail e CPF de quem tem painel em outra igreja:** quem não é super admin
  só troca o e-mail ou o CPF de outra pessoa com vínculo de painel
  (admin/tesouraria) se administrar **todas** as igrejas dela
  (`assertAdministraTodasAsIgrejasDe`); senão, `403`. Os outros campos
  continuam editáveis dentro do escopo.
  - **Por quê (09/10/2026):** estar no escopo basta para ter a pessoa inscrita
    num evento da igreja, e o próprio admin pode inscrever alguém pelo id. O
    admin da igreja A trocava o e-mail de um admin da igreja B, pedia
    "esqueci a senha" e assumia a conta: o código ia para o endereço novo.
- **Troca de e-mail feita por outra pessoa avisa o endereço antigo** (modelo
  `email-changed`, com o endereço novo mascarado: `fu***@gmail.com`). Vale
  para qualquer conta, inclusive de usuário comum. Falha de envio não desfaz a
  troca; fica no log.
- **Super admin só é alterado pelo Dev ou por ele mesmo.** Dev e super admin
  são soberanos, e só o Dev está acima do super admin: outro super admin não o
  edita nem o rebaixa, e admin não troca nem a foto dele (o admin alcançava o
  super admin inscrito num evento da igreja). A trava é a mesma da conta Dev
  (`assertDevAccountIsUntouchable`), com teste em `conta-soberana.spec.ts`.
  Até 30/11/2026 qualquer super admin editava outro.
- **Conceder Super Admin:** só quem já é super admin concede.
- **Conceder Dev:** só quem já é Dev concede (super admin não pode criar Dev).
- **`role`** só aceita `DEV`, `SUPER_ADMIN` ou `USER` nesta rota — Admin e
  Tesouraria são definidos por igreja em `churchRoles`, não pelo perfil
  global.

### O admin de evento

Quem é admin de um evento (`EventAdmin`, ver `docs/eventos.md`) alcança as pessoas da igreja dos eventos dele — a mesma regra de `userChurchScope`, por `pessoasDasIgrejas` — e só elas. Vale também para quem tem perfil em outra igreja (admin da B e admin de um evento da A alcança as pessoas das duas):

- `GET /users` (a lista do "adicionar inscrito" do evento, com `@AceitaAdminDoEvento()`): as pessoas das igrejas dos eventos dele, somadas às da igreja que administra, se administrar alguma. Sem igreja de admin nem evento, a lista vem vazia — e não o sistema inteiro, que é o que o `userChurchScope` de quem não tem perfil devolveria;
- `GET /users/:id` e `GET /users/:id/groups` (os grupos, só dos eventos das igrejas dele), com os dados sensíveis;
- `PUT /users/:id`: edita **o perfil**. Permissão (`role`, `churchRoles`) é descartada como para qualquer não admin; e-mail e CPF diferentes do atual voltam 403 (com o e-mail trocado, o "esqueci a senha" daria a conta a ele); quem tem perfil de painel em alguma igreja, ou é super admin/dev, volta 403 — é assunto do admin da igreja.

### Mensagens de recusa não contam o perfil de ninguém

Quando a recusa é por causa de quem está **do outro lado** (conta Dev, super admin, alguém com perfil de painel), a mensagem é genérica: "Você não tem permissão para alterar o cadastro desta pessoa" — e, na permissão em massa, "Não é possível mudar a permissão desta pessoa". Até 13/10/2026 elas diziam o perfil ("Somente o perfil Dev pode alterar uma conta Dev", "Somente o super admin edita outro super admin", "Super admin e dev não têm perfil por igreja"), e qualquer admin descobria assim quem é dev ou super admin. Mensagem que fala do **próprio** pedido (conceder super admin, conceder Dev) continua dizendo o perfil: aí não há terceiro exposto.

## Permissão em massa (`PUT /users/permissions`)

O mesmo perfil, numa igreja, para várias pessoas de uma vez — a barra de
seleção da tela de usuários.

- **Corpo:** `{ userIds, churchId, role }`. `role` é admin (2) ou tesouraria
  (3); `null` tira o perfil da pessoa naquela igreja. Até 200 pessoas por
  pedido (`MAXIMO_EM_MASSA`).
- **Antes de tudo:** quem pede precisa ser admin (perfil efetivo) — a edição
  individual descarta os vínculos de quem não é, sem erro, e aqui isso
  contaria como "atualizado". A igreja precisa existir e, para quem não é
  super admin, ser uma que ele administra (`403`).
- **Por pessoa, a edição individual:** cada uma passa pelo mesmo
  `UserService.update`, com a lista de vínculos que resulta da troca (os
  vínculos que quem pede gerencia, com a igreja escolhida trocada ou
  removida). Valem todas as travas de lá: conta dev, super admin, escopo do
  admin, vínculos das outras igrejas preservados, perfil efetivo recalculado.
- **Ficam de fora, com o motivo:** a própria conta de quem pede (um clique a
  mais tirava o admin do próprio painel), super admin e dev (não são de
  igreja), id que não existe, e quem o `update` recusar.
- **Resposta:** `{ atualizados, falhas: [{ userId, nome, motivo }] }`. Uma
  recusa não desfaz nem bloqueia as outras.
- **Rota antes de `PUT :id`** no controller: depois dela o Nest casaria
  "permissions" como um id.

Arquivos: `src/user/user.service.ts` (`atualizarPermissoesEmMassa`),
`src/user/dto/permissoes-em-massa.dto.ts`, `src/user/permissoes-em-massa.spec.ts`.

## Foto de perfil

- `POST /users/me/profile-photo` (a própria) e `POST /users/:id/profile-photo`
  (de outra pessoa, se autorizado).
- Aceita apenas JPG, PNG ou WebP, até 5 MB (`400` caso contrário).
- A permissão é conferida **antes** do upload (`assertPodeTrocarFoto`): evita
  que alguém sem acesso suba um arquivo no storage em nome de outra pessoa e
  só então leve `403`.
- Mesma trava de conta Dev: só Dev troca a foto de um Dev, e a de um super admin só o Dev ou ele mesmo.
- **Caminho da foto no bucket:** `users/<id>/foto-<uuid>.<ext>` (`caminhoDaFoto`, no controller). Até 30/11/2026 era o nome do arquivo enviado, na raiz: duas pessoas com `image.jpg` trocavam de foto, e qualquer logado sobrescrevia outro arquivo escolhendo o nome.

## Exclusão de conta (`DELETE /users/:id`)

Só o **dev** (`@Roles(Role.DEV)`), qualquer conta menos a própria ("Você não
pode excluir a própria conta").

- **Só conta sem histórico:** inscrição, lugar na lista de espera, pagamento
  (inclusive compra, contada por `Payment.userId`, que não tem relação no
  schema), check-in, quarto, transporte, equipe ou notícia publicada impedem
  a exclusão. A recusa é `409` e diz o que a conta tem, ex.: "Esta conta tem
  histórico e não pode ser excluída: 2 inscrições, 1 pagamento." (frases em
  `src/user/exclusao.ts`). Esse histórico é registro dos eventos e da
  tesouraria; para tirar a pessoa sem apagá-lo, o caminho é o bloqueio
  (`docs/autenticacao.md`).
- **O que vai junto** (pelo banco): vínculos de igreja (`UserChurchRole`), de
  tesoureiro(a) e admin de evento, contas Google (`UserIdentity`), códigos
  (`UserToken`), aceites de termo e o bloqueio (`Cascade`). Onde a pessoa só
  aparece como autora ou líder — tentativas de login, versões de termos,
  lançamentos da tesouraria, líder de igreja, quem bloqueou alguém — a
  referência fica vazia (`SetNull`).
- **Auditoria:** a exclusão entra no log (`User` `delete`, operação "Exclusão
  de conta"), com o cadastro de antes já redigido.
- A foto de perfil no Storage não é apagada.

## Listagem (`GET /users`) e insights

- Só `ADMIN_ROLES`. Filtra por `fullName`, `email`.
- Recorte por igreja: cada admin só vê pessoas da(s) sua(s) igreja(s); super
  admin vê todas ou usa `churchId` como "lente" (olhar como se fosse admin
  daquela igreja).
- Cada inscrição vem com o evento resumido: `id`, `name`, `status` e
  `endDate` — o painel usa o término para mostrar na coluna Eventos só os que
  ainda não terminaram.
- `GET /users/insights` traz totais (usuários, admins, recorrência em eventos
  do ano anterior) no mesmo recorte.

## Consentimento pendente no código

Em `src/user/user.controller.ts`, o endpoint que criava a relação
usuário-evento diretamente (`POST /:idUser/event/:idEvent`) está comentado no
código, não removido — a inscrição em evento hoje passa só por
`EventService`. Vale confirmar se ainda é necessário mantê-lo comentado ou se
pode ser apagado.

## Proteções de 30/11/2026

- **`GET /users` recortado por perfil:** o super admin (soberano, dono da tela
  de Usuários) recebe o cadastro sem os campos da conta (`paraLista`). Os
  outros perfis usam a lista só para escolher alguém ("adicionar inscrito",
  quartos) e recebem só a identificação: id, nome, e-mail, foto, perfil,
  vínculos e eventos. Antes o admin de evento recebia CPF, saúde e o dízimo
  de toda a igreja por aqui.
- **E-mail e CPF de outra pessoa só o super admin troca.** Com o e-mail
  trocado, o "esqueci a senha" manda o código para o endereço novo e a conta
  passa a ser de quem trocou. O admin alcança gente demais para isso: basta a
  pessoa ter se inscrito num evento da igreja ou ter sido posta como membro
  pela busca, que alcança o sistema todo. A própria pessoa troca pelo perfil,
  confirmando a senha. Teste em `troca-de-acesso.spec.ts`.
- **Token do cadastro público** leva o nome em `username`, como o login. Com o
  CPF ali, ele saía em todo log de requisição.

## Nascimento obrigatório no cadastro (08/12/2026)

`create` recusa com 400 ("Informe a data de nascimento.") cadastro sem
`birthday` ou com data inválida. Antes o `new Date(null)` gravava 01/01/1970,
e a pessoa virava adulta para o termo do menor. A checagem vem depois da do
e-mail repetido, que segue respondendo 409. Teste em `email-repetido.spec.ts`.

**Nascimento hoje ou no futuro (09/12/2026):** `create` e `update` recusam com
400 ("A data de nascimento não pode ser hoje nem no futuro."), comparando o dia
no calendário de Brasília (`nascimentoNoFuturo`, em `src/utils/age.ts`). No
`update` só vale quando o corpo traz `birthday`. Motivo: no celular o seletor
de data do site abria com hoje marcado e muita gente confirmava sem escolher.
Os cadastros que já entraram assim não foram corrigidos.

## Tamanho das imagens enviadas

`uploadImageFirebase` reduz a imagem antes de guardar (`reduzirImagem`, com o
`sharp`): foto de perfil até 800 px, capa, logo e notícia até 1920 px, no mesmo
formato e já em pé. SVG, imagem animada e arquivo que o `sharp` não abre sobem
como vieram. As imagens enviadas antes disso continuam no tamanho original.
