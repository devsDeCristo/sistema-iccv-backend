# Inscrição só com pagamento

Chave da igreja, em **Configurações › Pagamentos** (`Church.paymentRequired`).
Ligada, quem se inscreve **sozinho, pela página do evento** só ganha a vaga
depois que o gateway confirma o pagamento: não existe "pagar depois" nesse
fluxo. Vale para ingresso e para produto.

Só vale com a cobrança online valendo (`igrejaExigePagamentoNaHora` =
`paymentRequired` **e** `igrejaCobraOnline`). Sem gateway ninguém conseguiria
pagar, e aí ninguém se inscreveria; nesse caso a inscrição segue o caminho de
sempre.

**Chave desligada = fluxo de hoje intacto.** Nenhuma intenção é criada, e todo
código novo só age sobre intenções: as chamadas a `InscricaoPagaService` saem
na primeira consulta, ou nem acontecem (o checkout e o webhook só chamam quando
a cobrança tem `intentEventId`). Os testes de antes passam sem mudar de
comportamento.

## O que muda e o que não muda

| Caminho | Com a chave ligada |
| --- | --- |
| A própria pessoa se inscreve pela página do evento | **intenção**: paga na hora ou não se inscreve |
| A própria pessoa compra produto (junto da inscrição ou na loja) | **intenção**: paga na hora ou não compra |
| Ingresso gratuito, produto gratuito | como sempre (nasce pago, não passa pelo gateway) |
| Admin inscrevendo pelo painel, compra em nome de outra pessoa | como sempre ("pagar depois" vale) |
| Lista de espera andando, troca de grupo, reprecificação | como sempre |

A decisão fica em `registerUserInEvent` (`!tx && requesterId === userId`) e em
`comprarProdutos` (`!porOutraPessoa`).

## A intenção

Um `Payment` com **`eventId` nulo** e o evento em `intentEventId`, o ingresso em
`intentRoleId` e o aceite do termo em `intentTermsAccepted`. O `eventId` nulo
deixa a intenção fora de toda consulta do evento (lista de inscritos,
tesouraria, dashboard, check-in, totais) sem tocar nenhuma delas. As poucas que
filtram por usuário ganharam `intentEventId: null` (`findPaymentsByUser`,
`vendidosPorVariante`, `reativarCompras`).

Nada fica reservado: a vaga e o estoque são de quem pagar primeiro.

- `_registerUserInEventTx(..., { intencao: true })` faz todas as verificações
  de sempre (janela, regras, já inscrito, lista de espera) e, no lugar de
  `EventOnUsers` + inscrição + pagamento, cria só a intenção. Grupo cheio na
  hora de se inscrever ainda vai para a lista de espera, como antes.
- Uma tentativa nova cancela as intenções **de ingresso** `WAITING` anteriores
  da pessoa no evento (e desliga os checkouts delas). A compra avulsa de
  produto segue valendo. O link cancelado pode ter sido pago no gateway: a
  reconciliação continua conferindo a intenção cancelada e, se foi paga, dá
  baixa e conclui (inscreve ou estorna). Aviso de "aguardando", pelo webhook ou
  pela reconciliação, não a ressuscita.
- A resposta traz `{ type: 'PENDING_PAYMENT', data: { paymentId } }`; o e-mail
  de confirmação só sai na confirmação.
- Produto junto da inscrição entra na intenção do ingresso
  (`ingressoPendenteQueAceitaProdutos`). Produto pago fora disso vira intenção
  própria (`pendingPayment: true` na resposta); produto pago nunca entra num
  ingresso já confirmado, porque voltaria a ser "pagar depois".

## Antes de cobrar

`createCheckout` aceita os ids das intenções (`OR` com `intentEventId`) e:

1. recusa intenção que não está `WAITING` ("Faça a inscrição de novo");
2. recusa misturar intenção com cobrança comum no mesmo checkout: se não
   couber, o estorno devolve a cobrança inteira no gateway, e o ingresso
   antigo ficaria "pago" com o dinheiro devolvido;
3. confere o checkout aberto no gateway, como sempre (pago, vira inscrição);
4. logo antes de criar a ordem nova, roda `conferirAntesDeCobrar`: a própria
   confirmação (`materializarTx`) numa transação serializável que é sempre
   desfeita (exceção `Simulacao`), com `semAuditoria` no contexto — o log de
   auditoria é gravado fora da transação e contaria uma inscrição que nunca
   existiu. Não coube: as intenções são canceladas, a recusa sobe com o motivo
   e **nenhuma ordem é criada no gateway**.

O valor cobrado da intenção sai de `intentRole.price` (`centavosACobrar`,
`devidoHojeDoCheckout`), sem desconto.

## Confirmação (`InscricaoPagaService.concluir`)

Chamada por todo caminho que dá baixa: o webhook, a conferência de checkout
aberto em `createCheckout`, a reconciliação e o comprovante do Pix estático.
Recebe a `referenceId`, acha as intenções `PAID` ainda não tratadas
(`reviewRequired = false`) e, numa transação serializável:

- confere o estoque (`conferirEstoque`);
- inscreve com `_registerUserInEventTx(..., { pagamentos, semEspera: true })`:
  o pagamento que já existe vira o da inscrição (`eventId`, `roleRegistrationId`,
  intenção zerada), a janela do grupo não conta (a pessoa começou a pagar com
  ele aberto) e grupo cheio **recusa** em vez de pôr na espera;
- compra só de produto ganha o `eventId`.

Deu certo: sai o e-mail de confirmação de sempre. Não lança nunca: erro
passageiro deixa a intenção paga e parada, e a rotina `retomarInscricoesPagas`
(a cada 10 minutos, `docs/cron.md`) tenta de novo as paradas há mais de 5
minutos.

### Não coube: estorno

Tudo ou nada: se um item do pedido não cabe, o pedido inteiro volta.

1. A intenção é **marcada** (`updateMany` de `reviewRequired` false → true):
   só quem conseguiu marcar segue. Webhook e reconciliação chegando juntos não
   estornam duas vezes.
2. `gateway.refund(referenceId, ctx, checkoutId)`, idempotente (chave
   `estorno-<id>` no gateway): PayPal (`captures/{id}/refund`), Mercado Pago
   (`/v1/orders/{id}/refund` ou `/v1/payments/{id}/refunds`), PagBank
   (`/charges/{id}/cancel`), Ton (`DELETE /charges/{id}`).
3. Estornou: `REFUNDED`. Não estornou (InfinitePay não tem estorno pela API,
   Pix estático, gateway recusou): continua `PAID` e marcado. É o **estorno
   manual**, listado para a tesouraria em
   `GET events/:idEvent/payments/manual-refunds`; depois de devolver à mão,
   `PATCH payments/:paymentId/refund` marca como estornado (os guards acham o
   evento pela `intentEventId`).
4. E-mail para a pessoa com o motivo e se o valor já foi estornado ou se a
   organização vai devolver.

`REFUNDED` é final para a intenção: um "pago" que o gateway mande atrasado,
depois do estorno, é ignorado pelo webhook. Antes ele a devolvia a `PAID` e a
conclusão estornava de novo.

`reviewRequired` tem dois sentidos, separados por `intentEventId`:

- intenção (`intentEventId` preenchido) paga e marcada = estorno manual pendente;
- pagamento comum (já virou inscrição) marcado = **pago – ação necessária**.

## Voucher na intenção (22/12/2026)

O voucher de desconto (`docs/pagamentos.md`) vale aqui também. Sem inscrição,
o desconto mora na intenção, em `Payment.intentDiscountPercent`, e passa para a
inscrição na confirmação (`_registerUserInEventTx`, ramo `jaPago`).

- **Tentativa refeita:** a tentativa nova do mesmo ingresso herda o desconto das
  anteriores (o voucher é de uso único e já foi gasto). Sem isto, refazer a
  inscrição cancelava a intenção com desconto e criava outra com o valor cheio.
- **Nada a cobrar:** o voucher que zera a intenção confirma a vaga na hora (na
  transação do próprio voucher). No checkout, a intenção que chega com total
  zero é confirmada por `confirmarSemCobranca` — não há aviso do gateway que a
  conclua.
- Só a intenção `WAITING` recebe voucher.

## Pix estático (PayPal)

Nenhum gateway confirma este Pix, então o comprovante faz esse papel:

- `GET .../payments/pix/:referenceId` traz `receiptRequired` (intenção ainda
  sem comprovante) e `receiptSent`.
- `POST events/:idEvent/users/:idUser/payments/pix/:referenceId/receipt`
  (multipart `receiptFile`, PNG, JPG, WebP ou PDF até 10 MB, reconhecido pelo
  conteúdo e não pelo mime do envio) salva o arquivo no bucket,
  marca o pagamento `PAID` (Pix, origem `EXTERNAL`) e chama `concluir`. A
  inscrição sai **sempre** como **pago – ação necessária**
  (`reviewRequired = true`). Aceita também intenção já cancelada por uma
  tentativa nova (quem pagou, fechou a aba e voltou).
- A tesouraria confere com `PATCH payments/:paymentId/review { approved }`.
  Aprovado: a marca sai do pedido inteiro. Recusado: o pagamento fica
  `CANCELED` (para a trilha), a inscrição daquele pagamento sai e, sem
  nenhuma outra, a pessoa sai do evento como na remoção pelo painel.

### Triagem (`src/payment/triagem-do-comprovante.ts`)

Feita fora da resposta e gravada em `payload.triagem`. **Não confirma nada**:
só separa para a tesouraria o comprovante que fecha do que não fecha. O texto
sai de `pdf-parse` (PDF) ou `tesseract.js` (imagem, português, modelo local de
`@tesseract.js-data/por`). Confere:

- o código E2E do Bacen (`E` + ISPB + data UTC + 11), mesmo quebrado em linhas,
  com data que existe;
- data do E2E não anterior ao QR (folga de 10 min) nem no futuro;
- E2E não usado em outro pagamento;
- o valor, o recebedor (campo 59 do código Pix) e o identificador (62/05).

Pega a fraude preguiçosa (comprovante reaproveitado, de outro valor, de outra
conta, de antes do QR). A forjada com cuidado só o extrato do banco desmente.

Arquivo que não se deixa ler (imagem corrompida, PDF sem texto) vira triagem
"não lido". O `createWorker` do tesseract recebe `errorHandler`: sem ele, a
falha de leitura era lançada fora da promise e derrubava o processo.

## Acompanhar o pagamento (`acompanharPagamento`)

Com o checkout aberto em outra aba, a tela da inscrição espera o resultado
consultando `GET .../payments/:paymentId/follow` de 10 em 10 s. **Só lê o
banco**: quem atualiza o status é o aviso do gateway (webhook) e, sem ele, a
reconciliação. Responde `state`:

- `WAITING`: ainda não pago (ou pago e a conclusão ainda saindo);
- `DECLINED`: recusado; ainda pode ser pago com outro cartão na mesma aba;
- `CONFIRMED`: pago e inscrito (a intenção virou inscrição);
- `NOT_INCLUDED`: pago sem vaga; `refunded` diz se já foi estornado;
- `CANCELED`: a tentativa não vale mais.

## Rotas

| Rota | Quem |
| --- | --- |
| `PATCH churches/:churchId/payment-providers/payment-required { enabled }` | admin da igreja |
| `GET churches/:churchId/payment-providers` → `paymentRequired` | admin da igreja |
| `GET events/:id` → `church.paymentRequired` (vale agora) | público |
| `POST events/:idEvent/users/:idUser/payments/pix/:referenceId/receipt` | o inscrito |
| `GET events/:idEvent/users/:idUser/payments/:paymentId/follow` → `{ state, refunded }` | o inscrito |
| `GET events/:idEvent/payments/manual-refunds` | admin, tesoureiro do evento |
| `PATCH payments/:paymentId/review { approved }` | admin, tesoureiro do evento |

## Código

- `src/event/inscricao-paga.service.ts`: conferência, confirmação, estorno,
  revisão do comprovante, estornos manuais.
- `src/event/event.service.ts`: `registerUserInEvent`, `_registerUserInEventTx`
  (`opcoes`), `_comprarProdutosTx` (`intencao`).
- `src/payment/payment.service.ts`: `createCheckout`, `updatePaymentWebhook`,
  `pixDoCheckout`, `enviarComprovante`.
- `src/gateways/*/…gateway.ts`: `refund`.
- `src/cron/cron.service.ts`: `concluir` na reconciliação e
  `retomarInscricoesPagas`.
- Testes: `src/event/inscricao-paga.spec.ts`,
  `src/payment/triagem-do-comprovante.spec.ts`.
