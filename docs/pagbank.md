# PagBank

Este documento registra como a integração PagBank foi estruturada e por que cada decisão foi tomada.

Para o desenho geral da cobrança — o contrato dos adapters, o cofre de
credenciais, o recorte por igreja e as armadilhas comuns às quatro casas —, ver
[`pagamentos.md`](./pagamentos.md).

## Visão geral

A integração cria checkouts hospedados pelo PagBank. O backend envia os dados do pedido para a API, recebe o checkout e devolve ao frontend o link de pagamento. O estado do pagamento é atualizado por webhook e por reconciliação periódica.

O adapter principal está em `src/gateways/pagbank/pagbank.gateway.ts` e a comunicação HTTP fica em `src/gateways/pagbank/pagbank.client.ts`.

## Credenciais por igreja

Cada igreja cadastra o próprio token na tela de configurações de pagamentos. O token é:

1. cifrado com AES-256-GCM antes de ser salvo;
2. associado ao `churchId` e ao provedor;
3. aberto somente no momento em que o backend precisa chamar o PagBank;
4. nunca devolvido em claro para o frontend.

A chave que protege esse cofre é `PAYMENT_CREDENTIALS_KEY`. Ela não é o token do PagBank e não autentica chamadas externas. É apenas a chave local usada para proteger os tokens armazenados no banco.

A separação por igreja evita que uma credencial seja reutilizada acidentalmente em outra conta recebedora. O envelope cifrado também é selado com `churchId:provider`, impedindo que um registro seja copiado para outra igreja e aberto com sucesso.

## Ambientes

O modo da integração é salvo com a configuração da igreja:

- `SANDBOX`: `https://sandbox.api.pagseguro.com`
- `PRODUCTION`: `https://api.pagseguro.com`

A credencial precisa pertencer ao mesmo ambiente escolhido. Um token de sandbox enviado para produção, ou o contrário, pode ser recusado pelo PagBank.

A configuração também aceita `baseUrl` opcional para testes controlados. Quando esse campo está vazio, o cliente usa automaticamente a URL oficial correspondente ao modo. O backend valida o host permitido antes de salvar a URL, para evitar que uma credencial seja enviada a um endereço arbitrário.

## Teste da credencial

O botão de teste não cria cobrança nem checkout. Ele consulta um checkout fictício:

```text
GET /checkouts/CHEC_000000000000
```

O resultado esperado para um token válido é `404 checkout_not_found`: o PagBank recebeu a autenticação, mas o checkout fictício não existe. Um `401` ou `403` indica problema de autenticação ou permissão.

Essa escolha substitui o uso de `GET /charges?reference_id=...`, que responde `404` ou lista vazia conforme o caso e não distingue bem "token recusado" de "não achei nada". Consultar um ID de checkout inexistente é barato, não altera a conta e usa um endpoint documentado para leitura.

> **Correção de uma versão anterior deste documento.** Aqui se afirmava que o
> `GET /charges?reference_id=` "pode responder 406 mesmo com o token válido", como
> se o endpoint fosse pouco confiável. Não é. O `406` vinha do cabeçalho `Accept`
> — ver a seção de reconciliação abaixo. O endpoint funciona e é o que a
> reconciliação usa.

## Checkout

O checkout é criado com:

- referência interna do pedido;
- dados do cliente;
- itens e valores em centavos;
- métodos PIX, boleto, cartão de crédito e cartão de débito;
- URLs de retorno e de notificação;
- data de expiração.

O backend procura o link cuja relação é `PAY` e envia esse endereço para o frontend. A API do PagBank continua responsável pela coleta dos dados sensíveis de pagamento.

## Pix na tela do sistema (orders)

Com o Pix marcado, ele sai do `/checkouts` e vira uma **order** (`POST
/orders`) com a cobrança `payment_method.type: "PIX"` e
`pix.expiration_date`; o copia e cola volta em `charges[0].qr_code.text`. O
`qr_codes` do topo da order **não** é Pix do banco: é o QR da carteira PagBank
("Pagar com PagBank", com `arrangements: ["PAGBANK"]`).

- Consulta: `GET /orders/{id}`, com o id guardado como `checkoutId`
  (`ORDE_…`). A busca `GET /charges?reference_id=` continua para as cobranças
  de checkout — é a que roda em produção —, mas a documentação não diz que ela
  alcança as de order.
- Aviso: vai para `notification_urls` (a mesma URL de pagamento). Se a busca
  por referência não achar a cobrança e o aviso for de uma order (`ORDE_…`), a
  confirmação vai pela order, com a nossa credencial.
- Não há como cancelar a order antes de paga; o QR vence no prazo dele.
- A conta precisa de chave Pix ativa (de preferência aleatória).

Ver `docs/pagamentos.md`, "Pix na tela do sistema".

## Webhooks

O PagBank envia notificações para os canais de checkout e pagamento. A integração confere o header `x-authenticity-token`, calculado como SHA-256 de:

```text
<token>-<corpo bruto da requisição>
```

O corpo precisa ser usado exatamente como chegou. Re-serializar o JSON poderia alterar espaços ou a ordem das propriedades e produzir uma assinatura diferente.

Além da assinatura do PagBank, cada configuração possui um segredo próprio na URL do webhook. Esse segredo é armazenado apenas como hash no banco. A combinação reduz o risco de aceitar uma notificação forjada ou destinada a outra igreja.

## Reconciliação e estados

O webhook é o caminho rápido para atualizar o pagamento. A reconciliação consulta as cobranças pelo `reference_id` quando necessário, por exemplo quando uma notificação não chegou.

### O cabeçalho `Accept` desta casa é o curinga

O `GET /charges?reference_id=` responde **406 Not Acceptable** quando o `Accept`
pede `application/json`. Precisa ser o curinga (`*` barra `*`), que é como o
cliente sempre chamou.

As outras três casas aceitam o cabeçalho específico, e por isso ele é o padrão
de `criarHttp`. O PagBank é a exceção, e ela está declarada no
`PagbankClient.http()`.

Isto já quebrou a reconciliação inteira uma vez, ao centralizar os cabeçalhos
numa reorganização de pastas — e quebrou calada: todo pagamento pendente voltava
erro de rede e nenhum recebia baixa. `pagbank.client.spec.ts` trava o cabeçalho
justamente porque nada no tipo, no lint ou no build pega isso.

Quando há mais de uma cobrança para a referência, uma cobrança `PAID` tem prioridade. Sem uma cobrança paga, vale a mais recente. Assim, uma tentativa recusada que chegue depois de uma aprovação não desfaz um pagamento já confirmado.

Respostas `404` indicando recurso inexistente são tratadas separadamente durante a reconciliação. Isso evita transformar a ausência de uma cobrança em erro genérico do sistema.

## Variáveis antigas

`TOKEN_API_PAG_BANK` e `URL_API_PAG_BANK` existiam no modelo anterior, em que havia uma única credencial global no `.env`. O fluxo atual não depende delas para chamadas por igreja. Novas credenciais devem ser cadastradas em Configurações > Pagamentos.

Não versionar tokens, chaves privadas ou valores reais de `PAYMENT_CREDENTIALS_KEY`. Se uma credencial for exposta, ela deve ser revogada no PagBank e substituída na configuração da igreja.

## Referências

- [Documentação de ambientes do PagBank](https://developer.pagbank.com.br/docs/ambientes-disponiveis.md)
- [Consultar checkout](https://developer.pagbank.com.br/reference/consultar-checkout.md)
- [Criar checkout](https://developer.pagbank.com.br/reference/criar-checkout.md)
- [Códigos de status](https://developer.pagbank.com.br/docs/codigos-de-status.md)

## Estorno (10/12/2026)

`refund` (inscrição só com pagamento, `docs/inscricao-so-com-pagamento.md`):
cada cobrança `PAID` do pedido (`ORDE_`) ou do checkout é devolvida por
`POST /charges/{id}/cancel` com o valor pago, `x-idempotency-key:
estorno-<id>`.
