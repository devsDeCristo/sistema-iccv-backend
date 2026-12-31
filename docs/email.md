# E-mail

O módulo `src/mail` envia os e-mails transacionais do sistema — sempre com um
gabarito HTML fixo por tipo de e-mail, preenchido com variáveis, e disparado
pelo serviço de domínio que motiva o envio (não existe um catálogo central de
"quando mandar", cada disparo é uma chamada explícita).

Arquivos: `src/mail/mail.service.ts`, `src/mail/templates/*.html`.

## Envio (`MailService`)

- **Transporte:** Gmail via Nodemailer, autenticado por OAuth2 (client id/secret
  e refresh token de variáveis de ambiente: `CLIENT_ID_SERVER_EMAIL`,
  `CLIENT_SECRET_SERVER_EMAIL`, `REFRESH_TOKEN_SERVER_EMAIL`,
  `USER_CLIENT_SERVER_EMAIL`). O access token é renovado a cada envio.
- **`loadTemplate(nome, variaveis)`:** lê o arquivo
  `src/mail/templates/<nome>.html` e substitui `{chave}` pelo valor
  correspondente, numa passada só — valor que contenha `{outra}` ou `$&` sai
  como foi escrito. Troca de texto simples, sem engine de template.
- **`sendMail({ to | bcc, subject, html, from, replyTo, text, attachments })`:**
  monta e envia a mensagem. `from` tem padrão fixo ("Igreja de Cristo Cidade
  Verde <...>") quando não informado; aceita `to` (um destinatário) ou `bcc`
  (lista), nunca os dois.
- **`EMAIL_DEV_MODE`:** preenchido, todo e-mail vai só para esse endereço,
  em qualquer disparo (`desviarParaDev`, aplicado dentro do `sendMail`). O
  destinatário original vai no assunto: `[DEV → fulano@gmail.com] Inscrição
  confirmada`; cópia oculta vira `[DEV → cco: ...]` e ninguém da lista recebe.
  Serve para dev e homologação, onde o banco tem e-mails reais. A API avisa no
  log, ao subir, que o desvio está ativo; em produção a variável fica vazia.
  Teste: `src/mail/desvio-dev.spec.ts`.
- **Falha de envio não derruba a operação:** os pontos que chamam `sendMail`
  capturam o erro e só registram no log — inscrever alguém ou redefinir senha
  não pode falhar por causa do e-mail.
- Há trechos de código comentado no arquivo (implementação anterior de
  `sendMail` e do `from` padrão) que vale limpar quando alguém
  mexer no arquivo — não afetam o comportamento atual, mas são funcionalidade
  morta guardada em comentário.

## Cabeçalho e assinatura

- **Marca:** a coroa e o nome Purim numa faixa escura (`#1f1530`), anexados por
  `cid` (`cid:logo`), não como URL externa — evita bloqueio de imagem remota.
  É `src/mail/templates/assets/purim.png` (2 KB), já sobre a cor da faixa para
  continuar legível se o aplicativo inverter as cores. Vem de `LOGO_DO_EMAIL`
  (`src/mail/logo.ts`), igual em todos os envios.
- **Desenho:** tudo em tabela, com o estilo no próprio elemento e `bgcolor`
  junto da cor de fundo — é o que Gmail e Outlook mostram igual. Sem folha de
  estilo, fonte baixada ou imagem de fora (só capa e logo do evento, na
  confirmação).
- **Assinatura do líder espiritual:** só no e-mail de confirmação de inscrição.
  Quem assina é o `spiritualLeader` vinculado à igreja do evento
  (`Church.spiritualLeaderId`, ver `docs/igrejas.md`), com nome, e-mail e
  celular formatado. Igreja sem líder vinculado não assina nada — e-mail sem
  assinatura é preferível a um assinado por quem não responde por aquele
  evento. Isso substituiu uma assinatura fixa no template, que saía com o
  nome do pastor de uma igreja só, mesmo em e-mail de outra.
  Arquivo: `EventService.renderSignature` em `src/event/event.service.ts`.

## Templates existentes (`src/mail/templates`)

| Arquivo | Usado por | Variáveis |
| --- | --- | --- |
| `registration-confirmation.html` | confirmação de inscrição no evento | `eventTitle`, `eventDescription`, `userName`, `eventDate`, `INSERT_TICKETS` (lista de ingressos/tipos), `EVENT_BANNER` (capa/logo do evento e o fio na cor dele), `LOCAL` (vazio sem endereço), `ASSINATURA` |
| `registration-not-completed.html` | pagamento que chegou e não coube no evento (`InscricaoPagaService.avisarQueNaoCoube`) | `userName`, `eventTitle`, `motivo`, `valor`, `devolucao` (texto fixo: estornado, ou a organização devolve) |
| `password-reset-code.html` | pedido de redefinição de senha (código) | `userName`, `code`, `expiraEm` |
| `password-changed.html` | aviso de senha alterada | `userName` |
| `email-changed.html` | aviso ao e-mail **antigo** quando outra pessoa troca o e-mail da conta (`UserService.update`) | `userName`, `novoEmail` (mascarado), `quem` |
| `google-account.html` | código para vincular uma conta Google pelo perfil, e aviso de conta Google vinculada ou desvinculada, para o e-mail do cadastro (`GoogleService`) | `titulo`, `userName`, `contaGoogle`, `FIO` (o fio entre as duas contas: pontilhado, inteiro ou partido), `mensagem` e `DEPOIS` (HTML, só texto fixo do serviço) |
| `acesso-ao-evento.html` | aviso a quem ganha um papel num evento — admin do evento ou tesoureiro(a) —, ou troca de tipo de tesoureiro (`avisarAcessoAoEvento`) | `titulo`, `userName`, `mensagem`, `papel`, `eventName`, `churchName`, `oQuePode` (HTML, só texto fixo do serviço), `link` |
| `waiting-list-notice.html` | — | não está referenciado por nenhum serviço no código atual; o template existe mas o disparo não foi encontrado |

### Confirmação de inscrição

Disparado por `EventService.sendEmailConfirmation` (`src/event/event.service.ts`),
assunto `Confirmação de inscrição no evento <nome>`. Monta:
- **Faixa do evento** (`renderEventBanner`): capa e/ou logo do evento, com
  fallback quando faltar um dos dois (imagem quebrada é evitada renderizando
  só o que existe);
- **Ingressos** (`renderTickets`): um bilhete por ticket, com o grupo e o
  tipo no corpo e o status no canhoto (roxo inscrito, dourado na espera);
- **Local:** monta a partir dos campos livres do evento (nome do local,
  cidade/estado, bairro, endereço, CEP, número);
- **Data:** início e fim em dd/mm/aaaa, no horário de Brasília (`pt-BR`,
  `America/Sao_Paulo`). Até 09/12/2026 saía no locale do servidor, e em
  en-US virava mês/dia/ano;
- Todo valor que vai para dentro do HTML é escapado (`escapeHtml`) antes de
  entrar no template — inclusive os que vêm de campo livre do evento — para
  não permitir HTML/JS injetado no e-mail.

### Redefinição de senha

Disparados por `PasswordResetService` (`src/auth/password-reset/password-reset.service.ts`):
- `sendCodeEmail`: assunto "Código para redefinir sua senha", com o código e o
  tempo de validade (`CODE_TTL_MINUTES`).
- `sendChangedEmail`: assunto "Sua senha foi alterada", avisa o dono da conta
  depois da troca — inclusive quando quem trocou não foi ele (ex.: reset via
  código), para que descubra se não foi o autor da troca.

Ambos passam por `trySend`, que engole erro de envio e só loga — a resposta ao
front é a mesma independente de o e-mail ter saído ou não.

### Acesso ao evento

Disparado por `avisarAcessoAoEvento` (`src/event/aviso-de-acesso.ts`) quando
alguém **ganha** um papel num evento — admin do evento ou tesoureiro(a) — ou
quando o tipo de tesoureiro muda (básico ↔ completo). Vale para os dois
caminhos que dão o papel: o cadastro e a edição do evento (passo/aba Equipe,
`EventService.gravarEquipe`, que devolve quem é novo) e o modal da Tesouraria
(`PUT /events/:idEvent/tesoureiros/:userId`). Quem perde o papel, e quem já
tinha o mesmo, não recebe nada.

- Assunto `Você é <papel> do evento <nome>`; o corpo diz o papel, o evento e a
  igreja, o que o papel dá (texto fixo por papel) e um botão para
  `URL_FRONTEND/admin/eventos`.
- Sai **depois** de gravar e **sem esperar**: a resposta da tela não aguarda o
  e-mail, e falha de envio (uma por pessoa) só vai para o log.
- Nome, evento e igreja passam por `escapeHtml`. Logo por `LOGO_DO_EMAIL`.

## Testes

`src/mail/templates.spec.ts` carrega cada gabarito (marca, nada de fora) e
confere a troca das variáveis; `desvio-dev.spec.ts`, o `EMAIL_DEV_MODE`. O aviso de acesso ao evento tem
`src/event/aviso-de-acesso.spec.ts`, com o `MailService` de dublê (nenhum
e-mail sai do teste).
