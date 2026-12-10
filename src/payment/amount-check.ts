import { Logger } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';

const logger = new Logger('ConferenciaDeValor');

/**
 * "Pago" só vale se o valor bate.
 *
 * Sem esta conferência, a baixa depende de um booleano vindo da casa — e numa
 * delas esse booleano é barato de forjar: a API de checkout da InfinitePay não
 * tem autenticação, o `handle` da conta é público (aparece na URL do próprio
 * checkout) e tanto o valor quanto a referência do pedido são escolhidos por
 * quem chama. Quem soubesse a referência da própria inscrição criava um link
 * de um centavo com ela, pagava, e a cobrança de R$ 300 passava a responder
 * "pago" para a conferência e para a reconciliação.
 *
 * Pagamento a menor vira `IN_ANALYSIS` e não `DECLINED`: o dinheiro entrou de
 * verdade e alguém precisa olhar — pode ser o ataque acima, pode ser um acerto
 * legítimo que o sistema não conhece. O que não pode é a inscrição se
 * confirmar sozinha.
 *
 * Pagamento a maior passa: a diferença é acerto de caixa, e travar a inscrição
 * de quem pagou demais seria o pior dos dois erros.
 *
 * O valor também é conferido com o que a cobrança deve hoje
 * (`devidoHojeEmCentavos`), e vale o maior dos dois. O checkout guarda o que
 * pediu quando foi aberto, e a cobrança pode ter subido depois: o admin trocou
 * a pessoa de regra (de Criança para Adulto, de R$ 70 para R$ 140). Pago o
 * link antigo, de R$ 70, a conferência só com o checkout dava a cobrança de
 * R$ 140 por quitada. A taxa de serviço fica fora do devido, então quem paga
 * um link em dia sempre passa.
 *
 * @param cobradoEmCentavos o que foi enviado para a casa. Nulo nos checkouts
 * anteriores a esta coluna: ali não há com o que comparar, e recusar tudo o
 * que é antigo derrubaria pagamento legítimo em curso.
 * @param devidoHojeEmCentavos o que as cobranças do checkout devem agora, sem
 * a taxa (`centavosACobrar`). Ausente, só o checkout conta.
 */
export function conferirValorPago(
  status: PaymentStatus,
  pagoEmCentavos: number | null | undefined,
  cobradoEmCentavos: number | null | undefined,
  referencia?: string,
  devidoHojeEmCentavos?: number | null,
): PaymentStatus {
  if (status !== PaymentStatus.PAID) return status;
  const exigido = Math.max(cobradoEmCentavos ?? 0, devidoHojeEmCentavos ?? 0);
  if (!exigido || pagoEmCentavos === null || pagoEmCentavos === undefined) {
    return status;
  }

  if (pagoEmCentavos >= exigido) return status;

  logger.warn(
    `Cobrança ${referencia ?? '(sem referência)'} voltou como paga com ` +
      `${pagoEmCentavos} centavos; o cobrado foi ${cobradoEmCentavos ?? '?'} ` +
      `e o devido hoje é ${devidoHojeEmCentavos ?? '?'}. ` +
      'Marcada para análise em vez de quitada.',
  );

  return PaymentStatus.IN_ANALYSIS;
}
