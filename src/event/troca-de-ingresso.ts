import { PaymentStatus } from '@prisma/client';

/**
 * Dinheiro que já se moveu: pago, em análise (pago, falta a confirmação) e
 * estornado. O valor destes não muda com preço novo nem com troca de grupo.
 */
export const STATUS_JA_PAGOS: PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.IN_ANALYSIS,
  PaymentStatus.REFUNDED,
];

/** Pago ou a caminho: é sobre isto que a troca cobra só a diferença */
export const ehPago = (status: PaymentStatus) =>
  status === PaymentStatus.PAID || status === PaymentStatus.IN_ANALYSIS;

/**
 * Pago só porque não havia o que cobrar: ingresso gratuito ou desconto de
 * 100%, sem produto junto. `amount` é o devido de quando foi pago (o desconto
 * e o preço de depois não mexem no pago), então zero é ninguém ter pago nada,
 * e na troca ele é substituído como o em aberto. Com diferença de troca já
 * paga, o dinheiro existe: segue a regra do pago.
 */
export function pagoSemCobranca(pagamento: {
  status: PaymentStatus;
  amount: number;
  differences: { status: PaymentStatus }[];
}): boolean {
  return (
    pagamento.status === PaymentStatus.PAID &&
    Math.round(pagamento.amount * 100) === 0 &&
    !pagamento.differences.some((d) => ehPago(d.status))
  );
}

const centavosDosProdutos = (
  itens: { unitPrice: number; quantity: number }[],
) =>
  itens.reduce(
    (soma, item) => soma + Math.round(item.unitPrice * 100) * item.quantity,
    0,
  );

/**
 * `Payment.amount` de um ingresso: o preço dele, com o desconto da inscrição,
 * mais os produtos que foram junto (que não levam desconto). É o que a pessoa
 * deve — a mesma conta de `centavosACobrar`, que a cobrança usa.
 */
export function valorDoIngresso(
  preco: number,
  itens: { unitPrice: number; quantity: number }[],
  descontoPercent?: number | null,
): number {
  const desconto = Math.round(preco * (descontoPercent ?? 0));
  return (
    (Math.max(0, Math.round(preco * 100) - desconto) +
      centavosDosProdutos(itens)) /
    100
  );
}

/**
 * Quem sai de qual ingresso para qual, numa troca de grupo. Mesmo grupo
 * primeiro (a troca de regra dentro do grupo); o resto na ordem. O que sobra
 * de quem sai não tem para onde levar o pagamento.
 */
export function parearTroca(
  saem: { id: string; groupId: string }[],
  entram: { id: string; groupId: string }[],
) {
  const livres = [...saem];
  const pares: { de: string; para: string }[] = [];
  const semGrupoIgual: string[] = [];

  for (const nova of entram) {
    const i = livres.findIndex((antiga) => antiga.groupId === nova.groupId);
    if (i < 0) {
      semGrupoIgual.push(nova.id);
      continue;
    }
    pares.push({ de: livres[i].id, para: nova.id });
    livres.splice(i, 1);
  }

  for (const para of semGrupoIgual) {
    const antiga = livres.shift();
    if (antiga) pares.push({ de: antiga.id, para });
  }

  return { pares, sobram: livres.map((antiga) => antiga.id) };
}

/**
 * O que falta pagar quando quem já pagou vai para um ingresso mais caro, em
 * centavos. O desconto da inscrição vale nos dois lados — é o mesmo que a
 * cobrança abate. Zero ou negativo é que não falta nada (o que sobra, a
 * organização devolve por fora).
 */
export function diferencaEmCentavos({
  precoNovo,
  pagamento,
  descontoPercent,
  diferencasPagas,
}: {
  precoNovo: number;
  /** o pagamento pago, que segue para o ingresso novo */
  pagamento: {
    amount: number;
    productItems: { unitPrice: number; quantity: number }[];
  };
  descontoPercent?: number | null;
  /** diferenças de trocas anteriores, já pagas */
  diferencasPagas: { amount: number }[];
}): number {
  const fator = 1 - (descontoPercent ?? 0) / 100;
  // `amount` já é com o desconto: o que foi pago no ingresso, sem os produtos
  const ingressoPago =
    Math.round(pagamento.amount * 100) -
    centavosDosProdutos(pagamento.productItems);
  const jaPagoEmDiferencas = diferencasPagas.reduce(
    (soma, d) => soma + Math.round(d.amount * 100),
    0,
  );

  return (
    Math.round(precoNovo * 100 * fator) - ingressoPago - jaPagoEmDiferencas
  );
}

/**
 * Quartos e transportes de onde a pessoa tem que sair depois de trocar de
 * grupo: os restritos (`groupTags`) que não aceitam nenhum dos grupos em que
 * ela ficou. Sem tag é aberto a todos e fica. É a mesma regra da alocação
 * (`assertUsersAllowed`, check-in): sem isto a troca deixava a pessoa num
 * quarto que a montagem nem a deixaria entrar.
 */
export function alocacoesForaDosGrupos<T extends { groupTags: string[] }>(
  alocacoes: T[],
  gruposDaPessoa: string[],
): T[] {
  return alocacoes.filter((alocacao) => {
    const tags = alocacao.groupTags.filter(Boolean);
    return tags.length > 0 && !tags.some((tag) => gruposDaPessoa.includes(tag));
  });
}
