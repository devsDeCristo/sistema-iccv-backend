# Pagamentos

Este documento registra **por que** a cobrança foi desenhada assim. O código
conta o que ele faz; aqui ficam as alternativas descartadas, as armadilhas já
pisadas e o que continua em aberto — que é o que não dá para deduzir lendo os
arquivos.

Para os detalhes de uma casa específica, ver [`pagbank.md`](./pagbank.md),
[`mercadopago.md`](./mercadopago.md) e [`paypal.md`](./paypal.md).

---

## 1. O problema que isto resolve

O sistema cobrava por uma conta só, do PagBank, com o token no `.env`. Três
coisas não cabiam nesse desenho:

- **Cada igreja tem a própria conta bancária.** Com um token global, o dinheiro
  de toda inscrição caía na mesma conta, independentemente de qual igreja
  promoveu o evento.
- **Trocar de casa exigia deploy.** O token estava no ambiente, não no banco.
- **Ligar e desligar cobrança era tudo ou nada.** Duas variáveis
  (`PAGBANK_PAYMENT_ENABLED` no servidor, `VITE_MODULE_PAYMENT` na tela), as
  duas globais, e nada impedia que discordassem entre si.

---

## 2. Uma interface, cinco gateways

Cada casa de pagamento é um **adapter** que implementa `PaymentGateway`
(`src/gateways/core/payment-gateway.interface.ts`). O resto do sistema nunca
fala com PagBank, Mercado Pago, InfinitePay, Ton ou PayPal — fala com a
interface.

```
src/gateways/
  core/          contrato, registry, helpers compartilhados
  pagbank/       ┐
  mercadopago/   │ um diretório por casa: client (HTTP) + gateway (tradução)
  infinitepay/   │
  ton/           │
  paypal/        ┘
  gateways.module.ts   ← o único arquivo a editar para acrescentar uma casa
```

**Sempre checkout hospedado.** Nenhum adapter coleta dado de cartão. O sistema
monta o pedido, recebe um link e manda o inscrito para o site da casa. Isso tira
o sistema do caminho do número do cartão — e, com ele, todo um capítulo de
responsabilidade.

**Uma exceção, e ela não envolve cartão: o Pix do PayPal.** O PayPal não hospeda
o Pix — devolve o copia e cola —, então o QR é mostrado numa tela do próprio
sistema, e o inscrito escolhe entre Pix e cartão antes de o checkout ser criado.
Três peças do contrato existem só por isso, todas opcionais e ignoradas pelos
outros quatro gateways: `paymentMethodChoices` (o adapter diz que há escolha),
`HostedCheckoutRequest.paymentMethod` (a forma escolhida) e
`HostedCheckoutResult.pix` (o código, no lugar do link). Ver
[`paypal.md`](./paypal.md#pix-na-tela-do-sistema).

### O adapter declara, a tela obedece

`PaymentGatewayDescriptor` carrega os campos de credencial que a casa exige,
rótulo, ajuda e domínios aceitos. A tela de configurações **desenha o formulário
a partir dessa lista**, e o backend valida contra a mesma lista.

O motivo é manutenção: uma casa nova entra no ar com os campos certos sem tocar
no front nem em DTO nenhum. E a validação não pode divergir do formulário,
porque as duas leem a mesma fonte.

Um campo pode ser `toggle`: vira chave de liga/desliga na tela, vale `'true'`
ou fica ausente, e o backend recusa qualquer outro valor. Hoje nenhum: o
"Aceitar Pix" do PayPal virou o campo de formas.

Dois tipos de campo decidem **o que o checkout oferece** e moram no cofre como
os outros não-secretos (`src/gateways/core/opcoes-de-pagamento.ts`):

- `methods` (chave `enabledMethods`): lista separada por vírgula, só com formas
  que o gateway declarou — o salvar recusa o resto e repetição. Vazio é
  **todas**: integração antiga continua oferecendo o que sempre ofereceu.
- `installmentsMax` (chave `maxInstallments`): inteiro de 1 até o teto do
  gateway (12 nos três). Vazio é o padrão do gateway.

Como cada adapter traduz:

| Gateway      | Formas                                                     | Parcelas                                                                 |
| ------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| Mercado Pago | `payment_methods.excluded_payment_types` com as desmarcadas (Pix é `bank_transfer`, boleto é `ticket`); saldo em conta não sai | `payment_methods.installments`                                           |
| PagBank      | `payment_methods` só com as marcadas                       | `payment_methods_configs` → `INSTALLMENTS_LIMIT` (texto), só com crédito |
| Ton          | `accepted_payment_methods`; a forma padrão vira a primeira aceita quando o Pix sai; os blocos `credit_card` e `pix` só vão com a forma aceita | as parcelas sem juros de sempre (mesma chave)                            |
| InfinitePay  | a API não aceita                                           | a API não aceita                                                         |
| PayPal       | Pix e "Cartão ou conta PayPal" (`methodLabels`); padrão só o cartão (`defaultMethods`) — ver `docs/paypal.md` | a API não aceita; o parcelamento é configurado na conta PayPal |

O DTO do PagBank chamava o campo de `payment_method_configs`; a API é
`payment_methods_configs`. Ninguém usava, e o nome foi corrigido junto.
Teste: `src/gateways/opcoes-de-pagamento.spec.ts`.

### `allowedHostSuffixes` não é capricho

Campos de URL (o `baseUrl` do PagBank) só aceitam os domínios que o descriptor
lista. Sem isso, um admin — ou quem tomasse a conta de um — apontaria a
integração para um endereço próprio, e o servidor entregaria a credencial da
igreja na primeira cobrança. Pior: passaria a fazer requisições autenticadas
para onde mandassem, alcançando de dentro da rede o que não é alcançável de
fora.

---

## 3. O cofre de credenciais

Credencial de gateway é diferente de senha. Senha o sistema **verifica**, e hash
basta. Credencial o sistema **usa**: o token precisa sair daqui e ir no header da
chamada à API da casa. Então ela tem que voltar em claro, e hash não serve.

O que dá para fazer é garantir que ela só volte para quem tem a chave — e que a
chave não more no mesmo lugar que o texto cifrado.

- **AES-256-GCM**, modo autenticado. Não é CBC de propósito: sem etiqueta de
  autenticação, quem escreve no banco vira bits do texto cifrado e a abertura
  devolve lixo silencioso em vez de erro.
- **Envelope**: `v<versão>.<iv>.<etiqueta>.<texto>`, tudo em base64url. A versão
  é o que permite rotacionar sem parar o sistema.
- **Selo (AAD) `churchId:provider`**. Não fica guardado no envelope, mas a
  abertura só funciona se o mesmo texto for apresentado. É o que impede copiar
  o envelope da igreja A para a linha da igreja B e passar a receber o dinheiro
  dela — sem nunca ter visto a chave.

### `PAYMENT_CREDENTIALS_KEY`

32 bytes, em base64 (44 caracteres) ou hex (64). Qualquer outro tamanho é
**recusado**, sem esticamento silencioso: uma chave curta aceita "com jeitinho"
cifraria sem reclamar com uma fração da força anunciada.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Sem ela o sistema **sobe** e loga um aviso. Inscrição, check-in e quarto seguem
funcionando; só a cobrança fica indisponível. Derrubar o processo levaria junto
três módulos que não têm nada com isso.

**Perder a chave é perder as credenciais de todas as igrejas.** Não são
recuperáveis; cada igreja teria que cadastrar de novo.

Rotação, sem parar o sistema: move a atual para `PAYMENT_CREDENTIALS_KEY_V1`,
gera uma nova em `PAYMENT_CREDENTIALS_KEY`, sobe
`PAYMENT_CREDENTIALS_KEY_VERSION=2`. A nova passa a selar, a antiga continua
abrindo o que já estava guardado — cada envelope carrega a versão que o selou.
Nada precisa ser reescrito no banco.

---

## 4. O recorte por igreja

Esta é a parte que mais custa errar, e por isso ela é conferida em camadas
independentes.

| Camada | Pergunta que responde |
|---|---|
| `RolesGuard` | esta pessoa pode chegar nesta rota **em alguma** igreja? |
| `ChurchTenantGuard` | ela tem esse perfil **nesta** igreja da URL? |
| `EventTenantGuard` | ela tem esse perfil na igreja **deste evento/pagamento**? Ou, em rota com `@AceitaTesoureiroDoEvento()`, é tesoureira **deste** evento? (ver `docs/tesouraria.md`) |
| Selo do envelope | esta credencial é mesmo desta igreja? |
| `filtroDaCasa` | este retorno de gateway pode mexer nesta cobrança? |

Nenhuma das camadas é suficiente sozinha, e é de propósito.

### Quem cobra é a igreja do evento

O `churchId` nunca vem do corpo da requisição. Em `createCheckout` ele sai de
`event.churchId`, lido do banco. O mesmo vale para o valor: preço e desconto
saem de `eventUserRole`, nunca do que o cliente mandou.

### `null` quer dizer coisas diferentes em lugares diferentes

`tenantChurchIds` devolve `null` quando **não há recorte a aplicar**, e isso
cobre dois casos opostos: o super admin (alcança tudo) e o usuário comum (para
quem a pergunta de igreja não se aplica — o catálogo é aberto a ele).

Isso serve para **filtrar lista**. Não serve para **negar acesso**:
`assertChurchAccess` confere o super admin explicitamente e não deixa mais
ninguém atravessar. Ver a armadilha nº 3 mais abaixo.

---

## 4.1. Pix na tela do sistema

Com o Pix marcado nas formas de pagamento, nos gateways **PayPal, Mercado Pago,
PagBank e Ton** o Pix sai do checkout hospedado e é pago na nossa tela
(`/eventos/:id/pagamento/pix/:referenceId`), com **QR dinâmico** criado na API
de pedidos do gateway: valor e validade desta cobrança, e um identificador que
o gateway amarra ao pagamento — é o que dá a baixa automática. As outras formas
seguem no checkout. A InfinitePay fica de fora: a API dela só gera link.

A regra é uma só (`src/gateways/core/opcoes-de-pagamento.ts`):

- `escolhasComPixNaTela`: sem Pix, nada a perguntar; só Pix, `[PIX]` (não é
  pergunta, é a forma do pedido — ver `formaDoPedido`); Pix e mais alguma,
  `[PIX, CREDIT_CARD]`, onde `CREDIT_CARD` quer dizer "o checkout do gateway",
  com o que estiver ligado lá;
- `querPixNaTela`: o pedido sai em Pix quando o inscrito escolheu ou quando é a
  única forma;
- `formasDoCheckout`: o checkout leva as formas ligadas menos o Pix;
- `rotuloDoCheckout`: o nome da outra saída na pergunta (`choice.checkoutLabel`);
- `pixIndisponivel`: a recusa do gateway na criação vira 422 "O Pix não está
  disponível agora. Escolha outra forma de pagamento." — o caso comum é a conta
  sem chave Pix, que no checkout só escondia o Pix.

| Gateway      | Cria                                                                      | Código                                        | Consulta e aviso |
| ------------ | ------------------------------------------------------------------------- | --------------------------------------------- | ---------------- |
| Mercado Pago | `POST /v1/orders` (`type: online`, `payment_method: { id: pix, type: bank_transfer }`, `expiration_time` em ISO 8601) | `transactions.payments[0].payment_method.qr_code` | `GET /v1/orders/{id}` pelo `checkoutId` (`ORD…`); aviso do tipo `order`, que **só chega pela URL do painel** com o evento "Order" marcado — order não tem URL própria |
| PagBank      | `POST /orders` com `charges[].payment_method.type: PIX` (o `qr_codes` do topo é a carteira PagBank, outro produto) | `charges[0].qr_code.text`                     | `GET /orders/{id}` pelo `checkoutId` (`ORDE_…`); o aviso vai para `notification_urls` e, se a busca por referência não achar a cobrança, é confirmado pela order |
| Ton          | o mesmo `POST /orders`, com pagamento `pix` em vez de `checkout`          | `charges[0].last_transaction.qr_code`         | os caminhos de sempre: o pedido tem o nosso `code` |

Pix substituído (o inscrito gerou outro): no Mercado Pago a order é cancelada
(`POST /v1/orders/{id}/cancel`); no Ton o pedido é fechado; no PagBank não há
como cancelar antes de pagar, e o QR vence no prazo dele (1 h).

Testes: `src/gateways/pix-na-tela.spec.ts` (e `opcoes-de-pagamento.spec.ts`
para o checkout sem o Pix).

## 4.2. Taxa de serviço (repasse ao inscrito)

A igreja pode repassar a taxa do gateway ao inscrito e receber o valor cheio.
É um campo do adapter (`fees`, chave `serviceFees`, em
`src/gateways/core/opcoes-de-pagamento.ts`), declarado nos cinco gateways: um
percentual por forma, gravado como `PIX=0.99,CREDIT_CARD=4.98` (vazio é
repasse desligado). O salvar aceita só formas da integração e de 0 a 99,99%
com até duas casas.

- **Qual percentual vale** (`taxasDeServico`): o Pix pago na nossa tela tem a
  taxa do Pix; o checkout do gateway tem a **maior** taxa entre as formas que
  ficam lá — o valor é fechado antes de o inscrito escolher cartão ou boleto, e
  o pior caso garante que a igreja nunca recebe menos que o cheio. Sem Pix na
  tela (Pix desmarcado, ou a InfinitePay, que não tem escolha), o checkout
  leva todas.
- **A conta é por divisão** (`taxaDeServicoEmCentavos`): R$ 120,00 com 4,98%
  viram R$ 126,29 (R$ 6,29 de taxa); somar 4,98% daria R$ 126,00 e a igreja
  receberia menos.
- **Na cobrança**: a taxa entra como um item "Taxa de serviço" em
  `createCheckout` (serviço de pagamento), calculada sobre o que a igreja tem a
  receber (com desconto). `chargedAmountCents` já a inclui — a conferência do
  valor pago compara com o total cobrado — e `PaymentCheckout.serviceFeeCents`
  guarda a parte da taxa (migração `20261125010000_taxa_de_servico`).
  `Payment.amount` não muda: é o que a igreja recebe.
- **O valor da pergunta** (`choice.amountCents`) sai de `centavosACobrar`, a
  mesma conta da cobrança (preço da regra e produtos arredondados por item,
  desconto só sobre o ingresso, arredondado no total) — e é ele que a tela usa
  para o valor de cada saída, mesmo onde ela tem um total próprio.
- **Minhas Inscrições recebe o valor com desconto** (`registeredRoles[].amount`):
  `Payment.amount` é gravado sem desconto, e mandá-lo cru anunciava o valor
  cheio — e a taxa sobre ele — numa inscrição com desconto.
- **Para as telas**: `registry.taxasDeServicoDaIgreja` (lê a dica da credencial,
  não o cofre) vai em `serviceFee` no evento (`church.serviceFee`) e em Minhas
  Inscrições; a pergunta da forma leva `choice.serviceFee`; a tela do Pix,
  `serviceFeeCents`.
- A taxa fixa por transação (o "+ R$ 0,40" do PagBank) não entra: só a parte
  percentual.

Testes: `src/gateways/taxa-de-servico.spec.ts`.

## 5. Webhooks

`/webhooks/<casa>/<segredo>/<canal>`

**O segredo vai no caminho porque é o único lugar em que ele cabe**: das quatro
casas, nenhuma deixa cadastrar um cabeçalho próprio na notificação — só a URL.

O preço disso é que a URL inteira vira material de credencial: ela aparece em
log de acesso e em histórico de navegador. Por isso:

- o `LoggingInterceptor` apaga o trecho do segredo antes de gravar;
- a tela avisa quem cadastra;
- existe rota para gerar um segredo novo se ele vazar.

O tratamento é sempre em três perguntas, nesta ordem:

1. **De quem é esta URL?** O segredo aponta uma configuração — uma igreja, uma
   casa. Busca por hash **e** provider, então um segredo do PagBank não vale na
   rota do Mercado Pago.
2. **Veio mesmo de lá?** O adapter confere a assinatura. Quem não assina
   (InfinitePay) resolve reconferindo o pagamento na API da própria casa: o
   corpo do POST é tratado como *"vá olhar aquela cobrança"*, nunca como
   *"aquela cobrança foi paga"*.
3. **O que isso quer dizer aqui?** Só então o corpo é traduzido, e sempre com o
   recorte da configuração que se autenticou.

Falha em qualquer etapa responde **404**, nunca 401: a resposta fica igual à de
uma rota inexistente, e quem estiver adivinhando segredo não recebe a
confirmação de que errou por pouco.

### Onde o endereço é cadastrado

PagBank e InfinitePay recebem a URL dentro da própria chamada que cria a
cobrança (`payment_notification_urls`, `webhook_url`), e não há o que fazer em
painel nenhum.

O **Ton** exige cadastro na conta: a API v5 da Pagar.me resolve webhook por
conta, não por pedido.

O **PayPal** também exige cadastro: webhook pertence à aplicação, não ao
pedido. Sem ele a baixa ainda chega, só mais devagar (pela reconciliação) —
ver [`paypal.md`](./paypal.md).

O **Mercado Pago** é os dois. Ele aceita `notification_url` na preferência, mas
o painel tem uma URL separada para modo de teste, e em sandbox é só ela que
recebe qualquer coisa — ver [`mercadopago.md`](./mercadopago.md). Por isso ele é
`por-cobranca-e-painel` no `PROVIDER_WEBHOOK_SETUP` do front, e a tela mostra o
endereço para ele também.

Se um adapter mudar de comportamento aqui, esse mapa tem que mudar junto, ou a
tela manda a pessoa fazer trabalho à toa — ou, pior, fica calada sobre um
cadastro que ela precisa fazer.

### A URL existe antes do primeiro salvar

Os painéis pedem a URL para só então mostrar a assinatura secreta, e a
assinatura é campo do nosso formulário. Se a URL só nascesse no salvar, o
cadastro travava: não dá para salvar sem a assinatura, não dá para ter a
assinatura sem a URL.

`POST /churches/:churchId/payment-providers/:provider/webhook-draft` gera o
segredo e devolve a URL **sem gravar nada**, junto de um `webhookDraft`: o
segredo cifrado pelo cofre, com igreja e gateway no contexto do selo
(`webhook-draft:<igreja>:<gateway>`, separado do selo das credenciais). O
formulário manda esse `webhookDraft` no primeiro `PUT`, e o `salvar` adota o
segredo em vez de gerar outro — a URL que a pessoa colou no painel é a que
passa a valer.

- Rascunho de outra igreja ou adulterado é recusado com `400`. Gerar outro em
  silêncio deixaria no painel uma URL que não existe.
- Integração já gravada ignora o rascunho: o segredo existente é preservado,
  como sempre.
- Para integração já gravada, a rota devolve a URL atual e `webhookDraft: null`.
- Teste: `src/payment-providers/webhook-draft.spec.ts`.

---

## 6. Conferência de valor

Retorno de gateway que diz "pago" não é aceito pelo valor de face. `conferirValorPago`
compara o que voltou pago com o exigido: o maior entre o que foi cobrado
(`chargedAmountCents`, gravado na criação do checkout) e o devido de hoje dos
pagamentos do checkout (`devidoHojeDoCheckout`, com `centavosACobrar`):

- pago ≥ exigido → `PAID`;
- pago < exigido → `IN_ANALYSIS` e um aviso no log, nunca `PAID`;
- sem exigido ou sem o valor pago → passa direto, porque não há o que
  comparar.

O devido de hoje cobre a troca de regra (`updateUserFromEvent`) depois de o
link aberto: o checkout guardou o preço antigo, mais barato, e pagar esse link
não quita o ingresso novo. Vale no webhook, no "Pagar" que reaproveita o
checkout ativo e na conferência do cron (12/2026, testes em
`amount-check.spec.ts` e `pix-na-tela.spec.ts`).

A exceção é a InfinitePay: lá a conferência sem token é a única prova, então
"pago" sem `paid_amount` já sai do adapter como `IN_ANALYSIS`
(`InfinitePayGateway.paraCharge`), sem chegar ao "passa direto". Hoje a API
sempre manda o valor; a trava existe para o dia em que não mandar (12/2026,
teste em `webhook-verification.spec.ts`).

Isso nasceu de um buraco real: a InfinitePay não assinava a notificação e o
valor não era conferido, então quem descobrisse a URL quitava a própria
inscrição com um `curl`. Comprovado depois da correção: R$ 0,01 numa cobrança de
R$ 300 vira `IN_ANALYSIS`.

---

### Desconto da inscrição

`EventOnUsersRolesRegistration.discountPercent`: pontos percentuais sobre o
preço do ingresso (12.5 é 12,5%), nulo é sem desconto. Quem define é o modal
de pagamento (`PUT /payments/:paymentId`, campo `discountPercent` de 0 a 100
com até duas casas; zero grava nulo, ausente não mexe). Teste:
`src/payment/desconto.spec.ts`.

**O valor acompanha o desconto** (desde 08/12/2026): salvar o desconto
recalcula `Payment.amount` (`valorDoIngresso`: preço com o desconto, mais os
produtos, que não levam desconto). Antes o desconto só entrava na criação do
checkout (`totalDiscount`) e o `amount` ficava cheio: a aba financeira do
evento, os cards de totais, o dashboard e a conciliação da tesouraria
mostravam o valor sem desconto. A troca de grupo e o preço novo da regra usam
a mesma conta. A migração `20261208130000_valor_com_desconto` abateu o
desconto dos pagamentos que já existiam (todos os status), por SQL direto,
sem passar pela trilha de auditoria. A cobrança continua calculando pelo
preço da regra e pelo percentual (`centavosACobrar`), então o valor cobrado
não muda. As linhas de inscrição de `findPaymentsByEvent` levam também o preço
cheio da regra (`rolePrice`), para o painel mostrar o valor real e quanto o
desconto tirou.

**Desconto que zera a conta** (100% no ingresso, sem produto pago junto): o
`createCheckout` não abre cobrança nem pergunta a forma. Quita os pagamentos
como o ingresso gratuito (`PAID`, `CASH`, origem `PENDING`, então segue
editável no painel), desativa os checkouts ativos no banco e no gateway (o
link antigo tinha o valor de antes do desconto) e responde
`{ paid: true }`, sem `link`. Antes, o piso de um centavo por item de
`aplicarDesconto` abria uma cobrança de R$ 0,01, que o Ton recusa (mínimo
R$ 10). A conta é a de `centavosACobrar`, a mesma da cobrança: produto pago
junto não leva desconto e continua cobrado.

### Voucher de desconto (22/12/2026)

Código de **uso único** que a tesouraria do evento gera e o inscrito aplica no
próprio ingresso; o desconto entra na hora. Código: `src/payment/voucher.service.ts`
(rotas no `PaymentController`), teste em `src/payment/voucher.spec.ts`.

- **Modelo:** `Voucher` (tabela `vouchers`): `code` único no sistema, `eventId`,
  o desconto em **um** de dois campos — `discountPercent` (pontos percentuais,
  como o da inscrição) ou `discountAmount` (valor fixo em reais) —, quem gerou, quando
  e por quem foi usado e em qual ingresso (`roleRegistrationId`), `canceledAt`,
  e `reuseAttempts` / `lastAttemptAt` / `lastAttemptById` (tentativas de usar
  depois de usado ou cancelado). Ids de pessoa soltos. Migration
  `20261222100000_vouchers` — só cria a tabela. Na intenção, o desconto mora em
  `Payment.intentDiscountPercent` (migration `20261222110000_desconto_da_intencao`,
  uma coluna nula).
- **Independe da configuração de pagamento:** vale na igreja que cobra pelo
  site, na que não cobra (o acerto é com a organização; a cobrança do ingresso
  existe do mesmo jeito e recebe o desconto) e na inscrição só com pagamento.
- **Código:** 8 caracteres de um alfabeto de 32 sem 0/O/1/I (`randomBytes`,
  sem viés). O digitado é normalizado: maiúsculo, sem espaço nem traço.
- **Rotas da tesouraria** (`ADMIN_AREA_ROLES` + tesoureiro(a) e admin do evento,
  recorte pelo `EventTenantGuard`): `GET /events/:idEvent/vouchers`,
  `POST /events/:idEvent/vouchers` `{ type: PERCENT | AMOUNT, value (0,01+; até 100 no percentual), quantity (1–100) }`
  e `PATCH /events/:idEvent/vouchers/:voucherId/cancel` (só o ainda não usado;
  o evento entra no filtro, então um id de outro evento não cancela nada).
- **Aplicar:** `POST /events/:idEvent/users/:idUser/vouchers`
  `{ code, roleRegistrationId }`, com o mesmo acesso de criar o checkout
  (`assertCanSeePayments`). Grava o percentual em `discountPercent` da inscrição,
  recalcula `Payment.amount` (`valorDoIngresso`) e desativa os checkouts ativos
  do pagamento — o mesmo efeito do desconto do painel. Responde
  `{ discount }`, o desconto em reais. **Valor fixo** vira o percentual exato
  do preço do ingresso naquela hora (R$ 50 num de R$ 150 grava 33,333…%, sem
  arredondar): a inscrição só guarda percentual, e assim a cobrança
  (`centavosACobrar`) e o `amount` (`valorDoIngresso`) chegam aos mesmos
  centavos sem mudar conta nenhuma. Maior que o ingresso, para em 100% (os
  produtos seguem cobrados). Como é percentual daí em diante, a troca de
  ingresso leva o percentual: R$ 50 em 33,33% de um de R$ 150 vira R$ 100 num
  de R$ 300. Recusa:
  - código inexistente **ou de outro evento** → "Voucher inválido para este
    evento" (a mesma resposta: não revela código alheio; não conta tentativa);
  - já usado ou cancelado → recusa e **soma uma tentativa de reuso**;
  - sem inscrição nem intenção esperando pagamento (`WAITING`/`DECLINED`) nesse
    ingresso → 404;
  - ingresso já pago, em análise ou estornado, ou de preço zero → 400;
  - inscrição com desconto igual ou maior → 400, **sem gastar o voucher** (não
    soma: fica o maior).
- **Zerou, quita na hora** (22/12/2026): se depois do voucher o pagamento
  fica em R$ 0 (100% no ingresso e nenhum produto pago junto), o `resgatar`
  chama `PaymentService.quitarSemCobranca` — o mesmo caminho do checkout de
  desconto total: `PAID`, `CASH`, origem `PENDING`, e os links antigos
  desativados aqui e no gateway — e responde `paid: true`. A tela não passa
  pela escolha da forma de pagamento. Com produto pago junto, segue em aberto.
- **Inscrição só com pagamento** (22/12/2026): sem inscrição, o alvo é a
  intenção (`Payment` com `intentEventId`/`intentRoleId`). O percentual vai para
  `intentDiscountPercent`, o `amount` é recalculado e os checkouts ativos saem;
  `centavosACobrar` usa o desconto da inscrição ou, sem ela, o da intenção. Quando
  a intenção vira inscrição (`_registerUserInEventTx`, ramo `jaPago`), o
  percentual passa para `discountPercent` da inscrição e sai da intenção.
  **Zerou:** a intenção é marcada paga e vira inscrição na mesma transação
  serializável do voucher (`InscricaoPagaService.materializarTx`), com o e-mail
  de confirmação; sem vaga, nada é gravado e o voucher continua livre.
  Só a intenção `WAITING` recebe voucher: a recusada não se paga mais
  (`createCheckout` a recusa), e o desconto ficaria sem uso.
  **Refazer a inscrição não perde o voucher:** a tentativa nova do mesmo
  ingresso herda o maior `intentDiscountPercent` das anteriores (`WAITING` ou
  `DECLINED`) e nasce com o `amount` já com desconto. **Intenção sem nada a
  cobrar no checkout** (o desconto herdado zerou o ingresso): o caminho de
  total zero do `createCheckout` chama `InscricaoPagaService.confirmarSemCobranca`,
  que paga e confirma a vaga — antes ela ficava paga sem virar inscrição, porque
  quem confirma é o aviso do gateway, e ali não há gateway.
- **Pente fino (22/12/2026):** o que o `resgatar` lê antes da transação é
  conferido de novo dentro dela. O pagamento só é gravado se ainda estiver em
  aberto (a intenção, se ainda `WAITING`) — pago pelo aviso do gateway ou
  substituído por uma inscrição refeita no meio do caminho, recusa ("Este
  ingresso mudou…") e o voucher fica livre. Os checkouts ativos são lidos dentro
  da transação (um aberto no meio do caminho também sai), e a quitação (`PAID`,
  `CASH`) entra na mesma transação do uso; `quitarSemCobranca` depois só mata os
  links no gateway. Compra **cancelada** com produto (grátis) não é quitada pelo
  voucher: o estoque dela voltou, e quem reativa conferindo o estoque é o
  checkout — o desconto fica gravado e o checkout quita. O código tem no máximo
  64 caracteres (`ResgatarVoucherDto`).
- **Conferir sem gastar:** `GET /events/:idEvent/users/:idUser/vouchers/:code`,
  mesmo acesso de aplicar. Devolve `{ code, discountPercent, discountAmount }`
  para o resumo da inscrição mostrar o desconto antes de a inscrição existir.
  Recusa como o aplicar, e conferir um código usado ou cancelado também conta
  tentativa de reuso.
- **Uso único de verdade:** a marcação de uso é um `updateMany` com
  `usedAt: null` dentro da transação do desconto; de dois pedidos simultâneos só
  um acha o voucher livre, e o outro conta como tentativa de reuso.
- **Limite de tentativas (22/12/2026):** conferir e aplicar passam pelo mesmo
  freio (`FreioDeVoucher`, em `voucher.service.ts`). Cada recusa (código que
  não existe, de outro evento, já usado ou cancelado) conta para a pessoa e
  para o IP; com **5 recusas da pessoa** ou **30 do IP** em **15 minutos**, o
  pedido seguinte nem consulta o banco e responde **429** "Muitos códigos de
  voucher recusados. Tente de novo em N min." (N = até a recusa mais antiga
  sair da janela). O acerto não conta. A vaga é reservada antes da consulta,
  então pedidos em paralelo não passam juntos pela última. Dev e super admin
  não são barrados (perfil lido do banco, não do token). O IP é o `req.ip`,
  que já vem do cliente real (`trust proxy`). Teto conhecido: o freio fica na
  memória do processo — zera quando a API reinicia e, com mais de uma réplica,
  cada uma conta a sua; aí vira tabela ou Redis. No front, a mensagem aparece
  no campo do voucher (resumo da inscrição) ou no aviso (Minhas inscrições),
  sem código novo.

Até nov/2026 era `discountId`, apontando para a tabela `discounts` — global,
sem igreja, com percentual em fração (0.1). A migração
`20261124210000_desconto_em_percentual` copiou o percentual de cada inscrição
(×100) e removeu a coluna, a tabela e a rota `GET /discounts`.

## 6.1. Forma de pagamento e gateway da baixa

Toda baixa feita pelo gateway — aviso, reconciliação, a conferência antes de um
checkout novo e o "Já paguei" do Pix — grava na cobrança três coisas que vêm
dele: o status, a **forma de pagamento** (`method`) e **por qual gateway**
entrou (`Payment.provider`).

- **`provider`** é o gateway do checkout que respondeu, e não o que a igreja
  usa hoje: uma igreja que trocou de gateway tem cobranças pagas pelos dois. É
  a coluna da auditoria (o extrato de cada gateway contra as baixas dele) e
  aparece na trilha como mudança de campo, o que dá nome ao "Retorno do
  gateway" no histórico. Numa cobrança recusada ou estornada, é o gateway que
  recusou ou estornou. **Volta a nulo no lançamento manual** (`ehLancamentoManual`
  em `updatePaymentStatus`): uma cobrança que o gateway tinha recusado e que
  depois foi quitada em dinheiro não pode aparecer na auditoria do extrato do
  gateway. O retroativo (migração `gateway_do_pagamento`) usa o checkout mais
  recente de cada cobrança cuja origem é o gateway.
- Ninguém grava `provider` pela API: nenhum DTO declara o campo, e o
  `ValidationPipe` (`forbidNonWhitelisted`) recusa a requisição que o mandar.
- **`method`** sai do que o gateway informou. `OTHER` tem dois sentidos no
  sistema — forma desconhecida e "ainda não definida" (é por ele que Minhas
  Inscrições sabe que não há cobrança em andamento) —, então pagamento
  confirmado não deve cair nele quando o gateway disse como foi pago:
  - **`WALLET` ("Conta digital")**: saldo ou conta do próprio gateway — conta
    PayPal; `account_money`, `digital_currency` (Linha de Crédito) e
    `digital_wallet` do Mercado Pago;
  - cartão pré-pago do Mercado Pago é débito; cartão de loja da Ton
    (`private_label`) é crédito; cartão sem login no PayPal é crédito ou
    débito pelo `card.type`;
  - o que nenhum mapa conhece continua `OTHER`, mas com aviso no log
    (`metodoNaoMapeado`, com o nome cru que o gateway usou) — e o valor cru
    sempre fica em `payload.payment_method`.
- O retroativo do método (migração `metodo_conta_digital_retroativo`) corrige
  as cobranças já pagas pelo `payload.payment_method.type` gravado na baixa.
  Separada da que cria o `WALLET`, porque o Postgres não deixa usar um valor de
  enum na mesma transação que o criou.

### Ligar e desligar uma integração

`PATCH /churches/:churchId/payment-providers/:provider/enabled` com
`{ enabled }` — é a chave do card na tela, que substituiu o "Usar esta" (a rota
`PATCH .../:provider/default` saiu). **Só uma integração fica ligada por vez**:
ligar torna esta a padrão e `ajustarPadrao` desliga as demais (`enabled` e
`isDefault` falsos), na mesma transação — vale também para o `salvar` com
`makeDefault`. Desligar tira o padrão junto. Não toca em credencial (o `PUT` de
salvar exigiria reenviar os campos e apagaria os não secretos que não viessem). `enabled` só
governa cobrança nova: aviso e reconciliação das cobranças já abertas seguem.
Ligar exige, antes de mexer em qualquer linha:

- **dev, se a integração estiver em sandbox** — vale também para o `salvar`, que
  confere o modo final (o gravado, quando o corpo não manda). Sandbox ligada
  aceita inscrição real e o dinheiro nunca entra; antes, o "Usar esta" deixava o
  admin fazer isso sem passar pela trava do modo;
- **credencial que este ambiente consegue abrir** — ligar uma integração
  cifrada com chave que não está aqui derrubava todo checkout da igreja.

Teste: `src/payment-providers/definir-ativo.spec.ts`.

## 7. Cobrança online por igreja

Substituiu as duas variáveis globais. A igreja cobra com o módulo **Eventos** no plano **e** a cobrança ligada nela (`Church.modulePayment`, que o dev/super admin alterna em `PATCH /churches/:churchId/payment-providers/module`) — ver `docs/planos.md`. As respostas seguem com o nome `modulePayment`, já calculado. Sem cobrança:

- `createCheckout` recusa com **503** antes de qualquer escrita;
- a reconciliação **pula** as cobranças daquela igreja;
- a tela do inscrito esconde tudo que fala de pagamento;
- a tela de configurações esconde a grade de casas.

As credenciais **não** são apagadas: desligar pausa, religar devolve tudo como
estava — que é o caso comum (pausar uma igreja por um mês).

**Quem decide é dev ou super admin**, pelo plano da igreja — não quem administra a igreja. Deixar o admin desligar daria a ele um jeito de parar a reconciliação das cobranças que ele mesmo abriu.

Igreja sem plano não cobra: depois da migração dos planos, nenhuma cobra até receber um plano com Eventos.

---

## 8. Reconciliação

O webhook é o caminho rápido; o cron de 3 em 3 horas é a rede de segurança para
quando a notificação não chega.

Duas decisões que valem registro:

- **O PayPal só consulta pelo id do pedido**, nunca pela referência. Por isso
  `listCharges` recebe também o `checkoutId`, e a rotina o seleciona junto. Os
  outros adapters ignoram o parâmetro.
- **A credencial é a que gerou o checkout** (`configId`), não a que a igreja usa
  hoje. Perguntar o status com a credencial de hoje sobre uma cobrança nascida
  na credencial de ontem daria "não existe", e o pagamento ficaria parado.
- **Uma credencial por configuração, em cache**, não uma por cobrança: sem isso
  a rotina abre o envelope cifrado uma vez por linha pendente.
- **A baixa grava o payload traduzido**, o mesmo do webhook. Ele nasce no
  adapter, em `GatewayCharge.payload`, junto com status e valor. Antes a
  reconciliação gravava o objeto cru da casa, e o painel ficava sem código de
  transação em todo pagamento que o webhook não pegou — sintoma que apareceu no
  Mercado Pago, onde em sandbox o webhook nunca pega.
- **Pedido que o gateway não conhece mais sai da rotina.** Quando a resposta é
  "não existe" (ou lista vazia) e o checkout tem mais de 24 horas, ele vira
  `EXPIRED` e as rodadas seguintes não o consultam. Antes a rotina só avisava e
  seguia, e perguntava pelo mesmo pedido a cada 3 horas, para sempre — visto no
  painel do PayPal como uma fila de `404` no mesmo `GET /v2/checkout/orders`
  (o pedido do PayPal some da API quando expira). As 24 horas existem porque o
  PagBank responde 404 para checkout ainda válido enquanto ninguém pagou.
  Só o checkout expira: a cobrança continua pendente, quem voltar para pagar
  ganha um checkout novo, e um aviso atrasado do gateway ainda dá baixa, porque
  o webhook acha o checkout pela referência, seja qual for o status.

Além do relógio, a rotina tem um gatilho manual: o botão **Conferir no gateway**
na aba Tesouraria do evento, recortado àquele evento e limitado ao perfil dev —
na tela e na rota. Cada clique fala com o gateway uma vez por cobrança pendente.

---

## 8.1. Comprovante privado

O comprovante de baixa manual (`PUT /payments/:paymentId`, campo
`receiptFile`) tem nome, banco e valor de quem pagou. Ele é gravado privado no
bucket (`salvarNoBucket`, em `events/<evento>/payments/receipt-<id>-<ts>`) e o
payload guarda o caminho (`comprovanteFilePath`) e o tipo. Só sai pela API:
`GET /payments/:paymentId/receipt`, para a tesouraria, o admin e o tesoureiro
ou admin do evento (o `EventTenantGuard` acha o evento pelo pagamento). A rota
só lê caminho de comprovante (`comprovante` no service, com teste em
`comprovante-privado.spec.ts`).

Até 30/11/2026 ia com URL pública (`uploadImageFirebase`), e as regras do
bucket deixavam qualquer pessoa listar e baixar os comprovantes (564 arquivos)
e os currículos. Os antigos continuam com `comprovanteFileUrl`, de onde a rota
tira o caminho. As regras novas estão em `storage.rules`, na raiz do repo, e
fecham tudo o que não é imagem do site.

## 9. Armadilhas já pisadas

Cada uma destas custou tempo. Estão aqui para não custarem de novo.

### 1. `Accept: application/json` derruba o PagBank

O `GET /charges?reference_id=` responde **406** com esse cabeçalho. Precisa ser
o curinga. As outras três casas aceitam o específico, que é o padrão do
`criarHttp` — o PagBank é a exceção, e ela está escrita no cliente dele.

Quebrou a reconciliação inteira e **quebrou calada**: todo pagamento pendente
voltava erro de rede e nenhum recebia baixa. Travado por teste em
`pagbank.client.spec.ts`.

### 2. `applyUpdateData` engolindo a trilha de auditoria

O middleware do Prisma tratava qualquer valor-objeto como operador de banco.
Como o webhook grava um campo `payload` em JSON, o `updateMany` dentro da
transação perdia silenciosamente o log e a trilha financeira.

O sintoma era ausência, não erro — ninguém percebe uma linha que não foi
escrita. Travado por teste em `apply-update-data.spec.ts`.

### 3. Guard que falhava aberto

`EventTenantGuard` descobre a igreja pelo evento do pagamento. Quando não
conseguia descobrir, ele **liberava** — e `Payment.eventId` é opcional no
schema. Um admin de qualquer igreja marcava uma cobrança órfã como paga.

Provado contra o servidor antes da correção. Hoje "não consegui descobrir" custa
403. Travado em `event-tenant.guard.spec.ts`.

### 4. `assertChurchAccess` herdando o `null` do usuário comum

Ver a seção 4. A função de **negar acesso** não pode reaproveitar a lógica de
**filtrar lista**. Não era alcançável — toda rota que chega lá declara `@Roles`
—, mas a proteção dependia de ninguém esquecer o decorador numa rota nova.

### 5. `paymentId` aceito pelo corpo

O DTO declarava o campo, e o controller o sobrescrevia com o valor do caminho.
Funcionava, mas era uma linha que dava para esquecer no próximo handler: com
duas fontes para o mesmo id, bastava pôr no caminho um pagamento da própria
igreja e no corpo o de outra.

Hoje o campo não existe no DTO, e o `ValidationPipe`
(`forbidNonWhitelisted: true`) recusa a requisição inteira com 400.

### 6. Retorno do gateway para uma rota que não existe

O `redirectUrl` do checkout — para onde o gateway devolve o inscrito depois de
pagar — era `<front>/events/<id>`. A rota do front é `/eventos/<id>`, e o
coringa do roteador manda o que não existe para o login: todo inscrito que
pagava, em qualquer gateway, voltava para a tela de login em vez do evento.
Corrigido em 10/11/2026. Os outros endereços do front que o backend monta
(`/certificado/<código>` e `/admin/eventos`) foram conferidos contra as rotas.

### 7. DDD 55 confundido com o código do país

O celular do cadastro vira DDD + número para o gateway
(`extrairDddENumero`). Todo número que começava com `55` perdia esses dois
dígitos, como se fossem o código do Brasil — mas 55 também é DDD do RS: quem
tinha `(55) 99123-4567` ficava com 9 dígitos e não conseguia pagar (500
"Número de telefone inválido"). Agora o 55 só sai com 12 ou 13 dígitos, e
celular ausente ou inválido responde 400 pedindo para atualizar o perfil.
Corrigido em 25/11/2026 (`src/payment/telefone.spec.ts`).

Na mesma varredura: o cadastro só confere o tamanho do CPF (11), e o gateway
confere os dígitos verificadores. CPF digitado errado voltava como 502 "Não foi
possível falar com o gateway", sem dizer o que corrigir. Agora
(`src/gateways/core/cpf.ts`):

- **Checkout que só preenche os dados** (preferência do Mercado Pago, checkout
  do PagBank): CPF inválido não vai, e a pessoa digita no gateway. No PagBank
  isso destrava `customer_modifiable`.
- **Cobrança que não sai sem CPF** (Pix por order no Mercado Pago e no PagBank,
  Ton): 400 "CPF do cadastro inválido: corrija o seu perfil para pagar".
- PayPal já descartava dado inválido e tentava de novo; InfinitePay não usa CPF.

O cadastro continua aceitando CPF sem conferir os dígitos de propósito:
travar ali barraria a edição de quem já tem um gravado errado.

---

## 10. Em aberto

- **Webhook continua sendo processado com o módulo desligado.** Foi escolha:
  um webhook é prova de que o dinheiro se moveu, e descartá-lo perderia o fato.
  O caso ruim é desligar o módulo de uma igreja com cobrança em aberto. Se a
  decisão mudar, o ponto é `WebhooksService.processar`.
- **Checkout abandonado nunca expira.** Cobrança que nunca virou pedido na casa
  fica `WAITING` para sempre e é consultada a cada 3 horas, indefinidamente.
- **O Ton não recebe notificação até alguém cadastrar a URL** na conta
  Pagar.me. Nenhuma igreja usa o Ton hoje, então não quebra nada agora.
- **No PayPal, o link substituído não é cancelado** (o Orders v2 não oferece) e
  expira sozinho em 6 h. Ver [`paypal.md`](./paypal.md#em-aberto).

## Proteções de 30/11/2026

- **Checkout de outra pessoa:** `POST /events/:idEvent/users/:idUser/payments`
  confere o vínculo com **este** evento (`assertCanSeePayments` com o
  `eventId`). Antes, ser admin de qualquer evento bastava para abrir cobrança
  em nome de alguém num evento de outra igreja.
- **Payload na lista de pagamentos:** só sai o que a tela lê
  (`CHAVES_DO_PAYLOAD_NA_TELA`: código da transação e comprovante). O resto é o
  corpo do gateway (nome, documento, telefone, endereço do pagador, dados do
  cartão).
- **Erros no log:** só a mensagem. O objeto inteiro levava o corpo do gateway e
  os argumentos do Prisma, com os dados de quem paga.

## Revisão do fluxo de inscrição (08/12/2026)

- **Checkout aberto que não vale mais** (`createCheckout`): antes de reaproveitar
  o link ativo, cada checkout aberto é conferido no gateway. Aguardando → segue
  valendo. Pago ou em análise → o checkout é inativado, a cobrança atualizada e a
  pessoa recebe "atualize a página" (não cobra de novo). **Qualquer outro status
  (recusado, vencido, cancelado) ou integração que saiu da igreja**
  (`casaDoCheckout` lança) → aquele checkout é tratado como encerrado e um novo é
  gerado no mesmo clique. Antes disso o link morto era devolvido de novo, ou o
  erro da integração removida travava o "Pagar" para sempre. Testes em
  `pix-na-tela.spec.ts`.
- **`modulePayment` em Minhas Inscrições** (`findUserEventsWithRoles`) passou a ser
  `igrejaCobraOnline` da igreja de cada evento, e não um valor fixo: evento de
  igreja sem gateway mostra "Pague direto à organização" em vez de um "Pagar" que
  só falhava. Teste em `minhas-inscricoes-cobra-online.spec.ts`.
- **Preço novo da regra** (edição do evento, `reprecificarEmAberto`): os
  pagamentos em aberto da regra passam a cobrar o preço novo (mais os
  produtos, pelo preço gravado na compra). Pago, em análise e estornado ficam
  com o valor antigo. Antes o checkout cobrava o preço novo (lê o da regra) e
  as telas e os relatórios mostravam o `amount` antigo. Um checkout aberto
  com o valor antigo não é reaproveitado (a regra `mesmoValor`); quem pagar
  esse link antes do próximo clique paga o valor antigo.
- **Cobrança da diferença** (`Payment.differenceOfId`): nasce na troca de
  grupo de quem já pagou — ver "Troca de grupo" em `docs/inscricoes.md`. Sem
  regra nem produto; o `amount` já vem com o desconto, e `centavosACobrar`
  soma ele direto. No checkout vira o item "Diferença - <ingresso> (troca de
  ingresso)". Nas listagens sai com `purchaseType: 'DIFFERENCE'` e o grupo e a
  regra do ingresso; em Minhas Inscrições vai em `productPurchases` com
  `difference: { group, description }`. Sai junto quando o pagamento pago é
  apagado (FK em cascata).
- **Clique duplo em "Pagar":** o banco aceita um checkout ativo por pagamento
  (índice único parcial `payment_checkouts_um_ativo_por_pagamento`, criado à
  mão na migração `20261208120000_diferenca_e_um_checkout_ativo`, porque o
  Prisma 4 não escreve índice parcial; o `migrate diff` não o enxerga). Dois
  cliques juntos abrem duas cobranças no gateway, mas o segundo a gravar é
  recusado (`P2002`): a cobrança dele é desfeita no gateway e ele devolve o
  link do primeiro. A migração fechou os ativos repetidos, ficando o mais novo
  de cada pagamento. Teste em `clique-duplo-e-estorno.spec.ts`.
- **Estorno e contestação depois de pago** (`estornarPago`): o retorno do
  gateway parava no "já está pago" e a inscrição seguia paga com o dinheiro
  devolvido. Agora um aviso de `REFUNDED` para pagamento pago é conferido no
  gateway que criou o checkout (`listCharges`, com a credencial da igreja) e,
  confirmado, o pagamento vira estornado (o estoque dos produtos volta pelo
  status). Sem confirmação, fica pago e sai aviso no log. Contestação aberta
  (`in_mediation` no Mercado Pago) não mexe no pago; só a decidida contra
  (`charged_back`) estorna.

## Termo de recebimento em dinheiro (08/12/2026)

Pagamento em dinheiro não tem comprovante. Na baixa manual (`PUT /payments/:paymentId`) com método `CASH`, indo para `PAID` (`ehLancamentoManual`), sem arquivo enviado e sem comprovante anterior, o servidor gera um PDF, o **termo de recebimento**, e o grava como o comprovante do pagamento (`comprovanteFilePath`, `application/pdf`, mesmo caminho `events/<evento>/payments/receipt-...` e mesma leitura privada por `GET /payments/:paymentId/receipt`).

- **O termo traz:** evento, pagador (nome e CPF), valor, data e hora da baixa, id do pagamento e os dados de quem deu baixa (nome, CPF, e-mail e celular, vindos do cadastro de quem está logado). Fecha com a declaração de que essa pessoa recebeu o valor em mãos e assume a guarda e o repasse à tesouraria.
- **Quem deu baixa:** o controller passa `req.user.userId` para `updatePaymentStatus`.
- **Comprovante enviado manda:** com arquivo, ou com comprovante já anexado, o termo não é gerado.
- **Desenho:** a faixa do Purim no alto, o evento e o valor num bilhete, quem pagou → quem recebeu, a declaração e o id do pagamento no pé.
- **Letra:** a Outfit vai embutida (`embutirLetra`, em `src/pdf/letra.ts`), só com os desenhos usados. Antes era a Helvetica padrão do PDF, que não tem "Ł" nem "Ş": um nome assim, ou com emoji, derrubava a baixa inteira. Hoje a letra que a Outfit não tem sai sem o acento ou como "?", e o emoji some (`limpar`).
- Gerado com `pdf-lib`, sem Chrome. Arquivos: `src/payment/termo-de-recebimento.ts`; teste em `src/payment/termo-de-recebimento.spec.ts`.

## Inscrição só com pagamento (10/12/2026)

Chave da igreja (`Church.paymentRequired`): quem se inscreve ou compra sozinho
pela página do evento só ganha a vaga depois que o gateway confirma. A cobrança
nasce como **intenção** (`intentEventId`, `eventId` nulo), `createCheckout`
confere a vaga antes de abrir a ordem, e toda baixa (webhook, reconciliação,
checkout aberto, comprovante do Pix estático) chama
`InscricaoPagaService.concluir`, que inscreve ou estorna pelo novo
`PaymentGateway.refund` (PayPal, Mercado Pago, PagBank e Ton; InfinitePay fica
para o estorno manual). `reviewRequired` marca o **pago – ação necessária** e o
estorno manual pendente. Detalhes em `docs/inscricao-so-com-pagamento.md`.
