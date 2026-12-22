import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CheckoutStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { MailService } from 'src/mail/mail.service';
import { PaymentGatewayRegistry } from 'src/gateways/core/payment-gateway.registry';
import { ehPixEstatico } from 'src/gateways/core/pix-estatico';
import { EventService } from './event.service';
import { conferirEstoque, emTransacaoSerializavel } from './event-products';
import { getRequestContext, requestContext } from 'src/context/request.context';

/** Ver `conferirAntesDeCobrar`: a simulação terminou bem e é desfeita */
class Simulacao extends Error {}

/** Intenção parada há mais que isto, paga e não confirmada, a rotina retoma */
const PARADA_HA = 5 * 60 * 1000;

const escapar = (texto: string) =>
  texto
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * Inscrição só com pagamento (`docs/inscricao-so-com-pagamento.md`).
 *
 * A inscrição e a compra da própria pessoa nascem como **intenção**: um
 * pagamento com o evento em `intentEventId` e o ingresso em `intentRoleId`,
 * sem vaga nem estoque reservados. Este serviço é o outro lado: quando o
 * dinheiro entra, a intenção vira inscrição — pelas mesmas regras de sempre
 * (`_registerUserInEventTx`, `conferirEstoque`) — ou, se a vaga ou o estoque
 * acabou nesse meio tempo, o pagamento é estornado no gateway e a pessoa
 * recebe um e-mail.
 *
 * Tudo aqui só age sobre intenções: com a chave desligada nenhuma existe, e
 * cada chamada termina na primeira consulta.
 */
@Injectable()
export class InscricaoPagaService {
  private readonly logger = new Logger(InscricaoPagaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventos: EventService,
    private readonly registry: PaymentGatewayRegistry,
    private readonly mail: MailService,
  ) {}

  /**
   * Antes de abrir a cobrança: ainda há vaga e estoque para estas intenções?
   *
   * Nada é reservado — a vaga é de quem pagar primeiro —, mas também não se
   * cobra de quem já não teria lugar. A conferência é a própria confirmação
   * (`materializarTx`), rodada numa transação que é sempre desfeita: assim a
   * pergunta "cabe?" e a resposta da hora do pagamento nunca divergem.
   *
   * Sem lugar, as intenções são canceladas e a recusa sobe com o motivo.
   */
  async conferirAntesDeCobrar(paymentIds: string[]): Promise<void> {
    const intencoes = await this.prisma.payment.findMany({
      where: { id: { in: paymentIds }, intentEventId: { not: null } },
      select: { id: true },
    });
    if (!intencoes.length) return;
    const ids = intencoes.map((i) => i.id);

    try {
      // desfeita sempre: sem log de auditoria do que não aconteceu
      await requestContext.run(
        { ...getRequestContext(), semAuditoria: true },
        () =>
          emTransacaoSerializavel(this.prisma, async (tx) => {
            await this.materializarTx(tx, ids, [PaymentStatus.WAITING]);
            throw new Simulacao();
          }),
      );
    } catch (erro) {
      if (erro instanceof Simulacao) return;
      if (!(erro instanceof HttpException)) throw erro;

      await this.prisma.payment.updateMany({
        where: { id: { in: ids }, status: PaymentStatus.WAITING },
        data: { status: PaymentStatus.CANCELED },
      });
      throw new BadRequestException(
        `${erro.message}. A inscrição não foi feita e nada foi cobrado.`,
      );
    }
  }

  /**
   * O dinheiro desta referência entrou: as intenções dela viram inscrição e
   * compra. Chamado por todo caminho que dá baixa — o aviso do gateway, a
   * conferência antes de um checkout novo, a reconciliação e o comprovante do
   * Pix estático. Não lança: o que falhar por motivo passageiro fica pago e
   * parado, e `retomarParadas` tenta de novo.
   */
  async concluir(referenceId: string): Promise<void> {
    try {
      const pagos = await this.prisma.payment.findMany({
        where: {
          checkouts: { some: { referenceId } },
          intentEventId: { not: null },
          status: PaymentStatus.PAID,
          reviewRequired: false,
        },
        select: { id: true },
      });
      if (!pagos.length) return;
      const ids = pagos.map((p) => p.id);

      const checkout = await this.prisma.paymentCheckout.findFirst({
        where: { referenceId },
        orderBy: { createdAt: 'desc' },
        select: { checkoutId: true, configId: true },
      });
      // Pix estático: pago por comprovante, sem gateway que confirme
      const manual = ehPixEstatico(checkout?.checkoutId);

      let feito: Awaited<ReturnType<InscricaoPagaService['materializarTx']>>;
      try {
        feito = await emTransacaoSerializavel(this.prisma, (tx) =>
          this.materializarTx(tx, ids, [PaymentStatus.PAID], manual),
        );
      } catch (erro) {
        if (!(erro instanceof HttpException)) throw erro;
        await this.devolver(referenceId, ids, erro.message, checkout);
        return;
      }

      this.enviarConfirmacao(feito, referenceId);
    } catch (erro) {
      this.logger.error(
        `Inscrição paga ${referenceId} não concluída: ${
          (erro as Error)?.message
        }`,
      );
    }
  }

  /**
   * A intenção que não tem nada a cobrar (o voucher zerou o ingresso) não terá
   * aviso do gateway que a confirme: é confirmada aqui, já paga como o
   * ingresso gratuito (`CASH`). Sem vaga, a recusa sobe e nada é gravado —
   * não há dinheiro a devolver.
   */
  async confirmarSemCobranca(ids: string[]) {
    const feito = await emTransacaoSerializavel(this.prisma, async (tx) => {
      await tx.payment.updateMany({
        where: {
          id: { in: ids },
          intentEventId: { not: null },
          status: PaymentStatus.WAITING,
        },
        data: { status: PaymentStatus.PAID, method: PaymentMethod.CASH },
      });
      return this.materializarTx(tx, ids, [PaymentStatus.PAID]);
    });
    this.enviarConfirmacao(feito, ids.join(','));
  }

  /** O e-mail da inscrição confirmada, sem segurar quem chamou */
  enviarConfirmacao(
    feito: Awaited<ReturnType<InscricaoPagaService['materializarTx']>>,
    referencia: string,
  ) {
    if (!feito?.inscricao) return;
    this.eventos
      .sendEmailConfirmation({
        user: feito.inscricao.user,
        event: feito.inscricao.event,
        tickets: feito.inscricao.results,
      })
      .catch((erro) =>
        this.logger.error(
          `Falha no e-mail da inscrição paga ${referencia}: ${erro?.message}`,
        ),
      );
  }

  /**
   * Intenções pagas que não viraram inscrição nem estorno (o banco caiu no
   * meio, o processo reiniciou). A reconciliação chama a cada rodada.
   */
  async retomarParadas(): Promise<number> {
    const paradas = await this.prisma.payment.findMany({
      where: {
        intentEventId: { not: null },
        status: PaymentStatus.PAID,
        reviewRequired: false,
        updatedAt: { lt: new Date(Date.now() - PARADA_HA) },
      },
      select: {
        checkouts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { referenceId: true },
        },
      },
    });

    const referencias = [
      ...new Set(paradas.flatMap((p) => p.checkouts.map((c) => c.referenceId))),
    ];
    for (const referencia of referencias) await this.concluir(referencia);
    return referencias.length;
  }

  /**
   * A confirmação em si, dentro de uma transação serializável: as mesmas
   * regras da inscrição e da loja, com duas diferenças — não há lista de
   * espera (quem pagou não espera) e a janela do grupo não conta (a pessoa
   * começou a pagar com ele aberto).
   *
   * Lança `HttpException` quando não cabe mais (vaga, estoque, evento
   * desligado, já inscrito no grupo): quem chama devolve o dinheiro.
   */
  async materializarTx(
    tx: Prisma.TransactionClient,
    ids: string[],
    status: PaymentStatus[],
    manual = false,
  ) {
    const intencoes = await tx.payment.findMany({
      where: {
        id: { in: ids },
        intentEventId: { not: null },
        status: { in: status },
      },
      select: {
        id: true,
        userId: true,
        amount: true,
        intentEventId: true,
        intentRoleId: true,
        intentTermsAccepted: true,
        productItems: {
          select: {
            variantId: true,
            quantity: true,
            unitPrice: true,
            variant: {
              select: {
                name: true,
                stock: true,
                product: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    // já confirmada por outro caminho (o aviso e a reconciliação juntos)
    if (!intencoes.length) return null;

    const eventId = intencoes[0].intentEventId!;
    const userId = intencoes[0].userId!;

    // Ingresso apagado depois do pedido: a regra vira nula e sobraria uma
    // "compra de produto" que vale menos do que foi pago
    for (const intencao of intencoes) {
      const produtos = intencao.productItems.reduce(
        (soma, item) => soma + Math.round(item.unitPrice * 100) * item.quantity,
        0,
      );
      if (
        !intencao.intentRoleId &&
        Math.round(intencao.amount * 100) !== produtos
      ) {
        throw new BadRequestException('O ingresso escolhido não existe mais');
      }
    }

    const itens = intencoes.flatMap((intencao) => intencao.productItems);
    if (itens.length) {
      const pedido = new Map<string, number>();
      for (const item of itens) {
        pedido.set(
          item.variantId,
          (pedido.get(item.variantId) ?? 0) + item.quantity,
        );
      }
      const variantes = [
        ...new Map(
          itens.map((item) => [
            item.variantId,
            {
              id: item.variantId,
              name: item.variant.name,
              stock: item.variant.stock,
              productName: item.variant.product.name,
            },
          ]),
        ).values(),
      ];
      conferirEstoque(
        variantes,
        await this.eventos.vendidosPorVariante(eventId, tx, [...pedido.keys()]),
        pedido,
      );
    }

    const ingressos = intencoes.filter((intencao) => intencao.intentRoleId);
    const inscricao = ingressos.length
      ? await this.eventos._registerUserInEventTx(
          tx,
          userId,
          eventId,
          ingressos.map((intencao) => intencao.intentRoleId!),
          ingressos.some((intencao) => intencao.intentTermsAccepted),
          false,
          {
            pagamentos: new Map(
              ingressos.map((intencao) => [
                intencao.intentRoleId!,
                intencao.id,
              ]),
            ),
            semEspera: true,
          },
        )
      : null;

    const compras = intencoes
      .filter((intencao) => !intencao.intentRoleId)
      .map((intencao) => intencao.id);
    if (compras.length) {
      await tx.payment.updateMany({
        where: { id: { in: compras } },
        data: { eventId, intentEventId: null },
      });
    }

    // pago por comprovante: confirmado, e a tesouraria confere
    if (manual) {
      await tx.payment.updateMany({
        where: { id: { in: intencoes.map((intencao) => intencao.id) } },
        data: { reviewRequired: true },
      });
    }

    return { eventId, userId, inscricao };
  }

  /**
   * Pagou e não coube: o dinheiro volta. Primeiro a intenção é marcada
   * (`reviewRequired`), e só quem conseguir marcar segue — o aviso do gateway
   * e a reconciliação chegando juntos não estornam duas vezes. Estornado, o
   * pagamento vira `REFUNDED`; sem estorno automático (Pix estático,
   * InfinitePay, recusa do gateway), fica pago e marcado: é o estorno manual
   * que a tesouraria vê.
   */
  private async devolver(
    referenceId: string,
    ids: string[],
    motivo: string,
    checkout: { checkoutId: string; configId: string | null } | null,
  ) {
    const { count } = await this.prisma.payment.updateMany({
      where: {
        id: { in: ids },
        intentEventId: { not: null },
        status: PaymentStatus.PAID,
        reviewRequired: false,
      },
      data: { reviewRequired: true },
    });
    if (!count) return;

    let devolvido = false;
    if (checkout?.configId && !ehPixEstatico(checkout.checkoutId)) {
      try {
        const casa = await this.registry.porConfigId(checkout.configId);
        if (casa.gateway.refund) {
          await casa.gateway.refund(
            referenceId,
            casa.context,
            checkout.checkoutId,
          );
          devolvido = true;
        }
      } catch (erro) {
        this.logger.error(
          `Estorno de ${referenceId} não saiu no gateway; fica para a tesouraria: ${
            (erro as Error)?.message
          }`,
        );
      }
    }

    if (devolvido) {
      await this.prisma.payment.updateMany({
        where: { id: { in: ids } },
        data: { status: PaymentStatus.REFUNDED, reviewRequired: false },
      });
    }

    this.logger.warn(
      `Inscrição paga ${referenceId} não coube (${motivo}); ${
        devolvido ? 'estornada no gateway' : 'estorno manual pendente'
      }.`,
    );
    this.avisarQueNaoCoube(ids, motivo, devolvido).catch((erro) =>
      this.logger.error(
        `Falha no e-mail de estorno de ${referenceId}: ${erro?.message}`,
      ),
    );
  }

  private async avisarQueNaoCoube(
    ids: string[],
    motivo: string,
    devolvido: boolean,
  ) {
    const pagamentos = await this.prisma.payment.findMany({
      where: { id: { in: ids } },
      select: { userId: true, amount: true, intentEventId: true },
    });
    const [primeiro] = pagamentos;
    if (!primeiro?.userId || !primeiro.intentEventId) return;

    const [pessoa, evento] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: primeiro.userId },
        select: { fullName: true, email: true },
      }),
      this.prisma.event.findUnique({
        where: { id: primeiro.intentEventId },
        select: { name: true },
      }),
    ]);
    if (!pessoa?.email || !evento) return;

    const valor = pagamentos
      .reduce((soma, p) => soma + p.amount, 0)
      .toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

    await this.mail.sendMail({
      to: pessoa.email,
      subject: `Sua inscrição em ${evento.name} não foi concluída`,
      html: `
        <div style="font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 15px; line-height: 24px; color: #1a1a1a; max-width: 560px">
          <p>Olá, ${escapar(pessoa.fullName)}.</p>
          <p>Recebemos o seu pagamento para <strong>${escapar(
            evento.name,
          )}</strong>, mas a inscrição não pôde ser concluída: ${escapar(
        motivo,
      )}.</p>
          <p>${
            devolvido
              ? `O valor de ${valor} foi estornado. Ele volta pela mesma forma de pagamento, no prazo do seu banco ou cartão.`
              : `A organização do evento vai devolver o valor de ${valor}. Se precisar, fale com ela.`
          }</p>
        </div>`,
    });
  }

  /**
   * A tesouraria conferiu o comprovante do Pix estático. Aprovado, a marca
   * sai e o pagamento segue como qualquer outro. Recusado, a compra é
   * desfeita: o pagamento fica cancelado (para a trilha) e a inscrição dele
   * sai — só ela: outras inscrições da pessoa no evento, pagas de verdade,
   * ficam.
   */
  async revisarComprovante(paymentId: string, aprovado: boolean) {
    const pagamento = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        reviewRequired: true,
        intentEventId: true,
        eventId: true,
        userId: true,
        status: true,
        checkouts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { referenceId: true },
        },
      },
    });
    if (!pagamento) throw new NotFoundException('Pagamento não encontrado');
    if (
      !pagamento.reviewRequired ||
      pagamento.intentEventId ||
      pagamento.status !== PaymentStatus.PAID
    ) {
      throw new BadRequestException(
        'Este pagamento não tem comprovante a conferir',
      );
    }

    // o pedido inteiro, como foi pago: tudo do mesmo comprovante
    const referenceId = pagamento.checkouts[0]?.referenceId;
    const doPedido = referenceId
      ? { checkouts: { some: { referenceId } }, reviewRequired: true }
      : { id: paymentId };

    if (aprovado) {
      await this.prisma.payment.updateMany({
        where: doPedido,
        data: { reviewRequired: false },
      });
      return { message: 'Comprovante aprovado' };
    }

    const { userId, eventId } = pagamento;
    await emTransacaoSerializavel(this.prisma, async (tx) => {
      const pagamentos = await tx.payment.findMany({
        where: doPedido,
        select: { id: true, roleRegistrationId: true },
      });
      const regras = pagamentos
        .map((p) => p.roleRegistrationId)
        .filter((id): id is string => !!id);

      // solto antes: a cascata da inscrição apagaria o pagamento junto
      await tx.payment.updateMany({
        where: { id: { in: pagamentos.map((p) => p.id) } },
        data: {
          status: PaymentStatus.CANCELED,
          reviewRequired: false,
          roleRegistrationId: null,
        },
      });
      await tx.paymentCheckout.updateMany({
        where: {
          paymentId: { in: pagamentos.map((p) => p.id) },
          status: CheckoutStatus.ACTIVE,
        },
        data: { status: CheckoutStatus.INACTIVE },
      });
      if (!regras.length || !userId || !eventId) return;

      await tx.eventOnUsersRolesRegistration.deleteMany({
        where: { userId, eventId, roleRegistrationId: { in: regras } },
      });
      const restantes = await tx.eventOnUsersRolesRegistration.count({
        where: { userId, eventId },
      });
      if (restantes) return;

      // sem inscrição nenhuma, sai do evento como na remoção pelo painel
      await tx.bedroomsOnUsers.deleteMany({
        where: { userId, bedrooms: { eventId } },
      });
      await tx.transportOnUsers.deleteMany({
        where: { userId, transport: { eventId } },
      });
      await tx.teamOnUsers.deleteMany({ where: { userId, team: { eventId } } });
      await tx.checkin.deleteMany({ where: { userId, eventId } });
      await tx.eventOnUsers.deleteMany({ where: { userId, eventId } });
    });

    return { message: 'Comprovante recusado: a inscrição foi desfeita' };
  }

  /**
   * Intenções pagas que não couberam e não foram estornadas pelo gateway: a
   * tesouraria devolve à mão e marca como estornado.
   */
  async estornosManuais(eventId: string) {
    const pagamentos = await this.prisma.payment.findMany({
      where: {
        intentEventId: eventId,
        status: PaymentStatus.PAID,
        reviewRequired: true,
      },
      select: {
        id: true,
        amount: true,
        method: true,
        updatedAt: true,
        userId: true,
        intentRole: {
          select: { description: true, group: { select: { name: true } } },
        },
        productItems: {
          select: {
            quantity: true,
            unitPrice: true,
            variant: {
              select: { name: true, product: { select: { name: true } } },
            },
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
    });

    const pessoas = await this.prisma.user.findMany({
      where: {
        id: { in: [...new Set(pagamentos.map((p) => p.userId!))] },
      },
      select: { id: true, fullName: true, email: true, cpf: true },
    });
    const porId = new Map(pessoas.map((pessoa) => [pessoa.id, pessoa]));

    return pagamentos.map((pagamento) => ({
      ...pagamento,
      user: porId.get(pagamento.userId!) ?? null,
    }));
  }
}
