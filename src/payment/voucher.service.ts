import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CheckoutStatus,
  PaymentCheckout,
  PaymentMethod,
  PaymentStatus,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaymentService } from './payment.service';
import { InscricaoPagaService } from 'src/event/inscricao-paga.service';
import {
  STATUS_QUE_LIBERAM_ESTOQUE,
  emTransacaoSerializavel,
} from 'src/event/event-products';
import { STATUS_JA_PAGOS, valorDoIngresso } from 'src/event/troca-de-ingresso';
import { Role, SUPER_ADMIN_ROLES } from 'src/auth/roles';

/** Sem 0/O nem 1/I, que se confundem ao ditar. 32 letras: o byte divide sem viés */
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 8 caracteres de 32: ~10¹² códigos, fora de alcance de chute */
export function novoCodigo(): string {
  return Array.from(randomBytes(8), (b) => ALFABETO[b % 32]).join('');
}

/** O que a pessoa digitou: maiúsculo, sem espaço nem traço */
export const normalizarCodigo = (codigo: string) =>
  (codigo ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Freio contra chute de código: cada código recusado (inexistente, de outro
 * evento, usado ou cancelado) conta por quem pede e pelo IP, numa janela de
 * 15 min. Estourou, a próxima tentativa só depois que a mais antiga da janela
 * sair dela. O acerto não conta.
 *
 * Por pessoa, baixo: quem tem um voucher erra a digitação uma ou duas vezes.
 * Por IP, alto: o Wi-Fi da igreja em dia de inscrição é um IP só, e ele pega
 * quem troca de conta para seguir chutando.
 */
export const ERROS_POR_PESSOA = 5;
export const ERROS_POR_IP = 30;
export const JANELA_DOS_ERROS_MS = 15 * 60 * 1000;

// ponytail: em memória, por processo — a API roda numa instância só (um
// contêiner `api`), e um reinício zera a contagem (o espaço de ~10¹² códigos
// segura o chute nesse meio tempo). Com réplicas, vira tabela ou Redis.
export class FreioDeVoucher {
  private readonly erros = new Map<string, number[]>();

  constructor(private readonly agora = () => Date.now()) {}

  /** Quanto falta, em ms, para poder tentar de novo; 0 é agora */
  espera(chaves: [chave: string, limite: number][]): number {
    const agora = this.agora();
    let espera = 0;
    for (const [chave, limite] of chaves) {
      const recentes = this.recentes(chave, agora);
      if (recentes.length >= limite) {
        // a tentativa que, saindo da janela, deixa a contagem abaixo do limite
        const libera = recentes[recentes.length - limite] + JANELA_DOS_ERROS_MS;
        espera = Math.max(espera, libera - agora);
      }
    }
    return espera;
  }

  /**
   * Conta a tentativa já, antes de qualquer consulta: logo depois de
   * `espera`, sem `await` no meio, dois pedidos em paralelo não passam juntos
   * pela última vaga. Devolve como desfazê-la, para o acerto.
   */
  registrar(chaves: string[]): () => void {
    const agora = this.agora();
    // as chaves de quem não voltou mais não ficam para sempre
    if (this.erros.size > 10_000) {
      for (const chave of [...this.erros.keys()]) this.recentes(chave, agora);
    }
    for (const chave of chaves) {
      this.erros.set(chave, [...this.recentes(chave, agora), agora]);
    }
    return () => {
      for (const chave of chaves) {
        const lista = this.erros.get(chave);
        const i = lista?.lastIndexOf(agora) ?? -1;
        if (i >= 0) lista!.splice(i, 1);
      }
    };
  }

  private recentes(chave: string, agora: number) {
    const lista = (this.erros.get(chave) ?? []).filter(
      (t) => t > agora - JANELA_DOS_ERROS_MS,
    );
    if (lista.length) this.erros.set(chave, lista);
    else this.erros.delete(chave);
    return lista;
  }
}

/** Quem pede, para o freio: a pessoa logada (não a da rota) e o IP */
export type QuemPede = { requesterId: string; ip?: string };

@Injectable()
export class VoucherService {
  private readonly freio = new FreioDeVoucher();

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentService,
    private readonly inscricaoPaga: InscricaoPagaService,
  ) {}

  async gerar(
    eventId: string,
    tipo: 'PERCENT' | 'AMOUNT',
    valor: number,
    quantidade: number,
    autorId: string,
  ) {
    if (tipo === 'PERCENT' && valor > 100) {
      throw new BadRequestException('O percentual vai até 100%');
    }
    const data = Array.from({ length: quantidade }, () => ({
      code: novoCodigo(),
      eventId,
      ...(tipo === 'PERCENT'
        ? { discountPercent: valor }
        : { discountAmount: valor }),
      createdById: autorId,
    }));
    await this.prisma.voucher.createMany({ data });
    return data.map((v) => v.code);
  }

  /** Os vouchers do evento, com o nome de quem gerou, usou e tentou de novo */
  async listar(eventId: string) {
    const vouchers = await this.prisma.voucher.findMany({
      where: { eventId },
      orderBy: { createdAt: 'desc' },
    });

    const ids = [
      ...new Set(
        vouchers.flatMap((v) =>
          [v.createdById, v.usedById, v.lastAttemptById].filter(Boolean),
        ),
      ),
    ] as string[];
    const regras = [
      ...new Set(vouchers.map((v) => v.roleRegistrationId).filter(Boolean)),
    ] as string[];
    const [pessoas, ingressos] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, fullName: true },
      }),
      this.prisma.rolesRegistration.findMany({
        where: { id: { in: regras } },
        select: {
          id: true,
          description: true,
          group: { select: { name: true } },
        },
      }),
    ]);
    const nome = (id: string | null) =>
      pessoas.find((p) => p.id === id)?.fullName ?? null;
    const ingresso = (id: string | null) => {
      const r = ingressos.find((i) => i.id === id);
      return r
        ? [r.group?.name, r.description].filter(Boolean).join(' — ')
        : null;
    };

    return vouchers.map((v) => ({
      id: v.id,
      code: v.code,
      discountPercent: v.discountPercent,
      discountAmount: v.discountAmount,
      status: v.canceledAt ? 'CANCELED' : v.usedAt ? 'USED' : 'AVAILABLE',
      createdAt: v.createdAt,
      createdBy: nome(v.createdById),
      usedAt: v.usedAt,
      usedBy: nome(v.usedById),
      ticket: ingresso(v.roleRegistrationId),
      canceledAt: v.canceledAt,
      reuseAttempts: v.reuseAttempts,
      lastAttemptAt: v.lastAttemptAt,
      lastAttemptBy: nome(v.lastAttemptById),
    }));
  }

  /** Só o que ninguém usou; o evento vai no filtro (multitenant) */
  async cancelar(eventId: string, voucherId: string) {
    const { count } = await this.prisma.voucher.updateMany({
      where: { id: voucherId, eventId, usedAt: null, canceledAt: null },
      data: { canceledAt: new Date() },
    });
    if (!count) {
      throw new BadRequestException(
        'Só dá para cancelar voucher deste evento ainda não usado',
      );
    }
  }

  /**
   * O voucher livre deste evento. Usado ou cancelado conta como tentativa de
   * reuso; inexistente ou de outro evento é "inválido", sem revelar o alheio.
   * Toda recusa conta no freio (`FreioDeVoucher`); o acerto, não.
   */
  private async buscarLivre(
    eventId: string,
    userId: string,
    codigo: string,
    quem: QuemPede,
  ) {
    const chaves: [string, number][] = [
      [`pessoa:${quem.requesterId}`, ERROS_POR_PESSOA],
      ...(quem.ip ? [[`ip:${quem.ip}`, ERROS_POR_IP] as [string, number]] : []),
    ];
    const espera = this.freio.espera(chaves);
    // dev e super admin não são recortados por nada (nem por este freio)
    if (espera > 0 && !(await this.soberano(quem.requesterId))) {
      const minutos = Math.ceil(espera / 60_000);
      throw new HttpException(
        `Muitos códigos de voucher recusados. Tente de novo em ${minutos} min.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const desfazer = this.freio.registrar(chaves.map(([chave]) => chave));

    const voucher = await this.prisma.voucher.findUnique({
      where: { code: normalizarCodigo(codigo) },
    });
    if (!voucher || voucher.eventId !== eventId) {
      throw new BadRequestException('Voucher inválido para este evento');
    }
    if (voucher.usedAt || voucher.canceledAt) {
      await this.contarReuso(voucher.id, userId);
      throw new BadRequestException(
        voucher.canceledAt
          ? 'Este voucher foi cancelado'
          : 'Este voucher já foi usado',
      );
    }
    desfazer();
    return voucher;
  }

  /** O perfil do banco, e não o do token (que pode estar defasado) */
  private async soberano(userId: string) {
    const pessoa = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    return SUPER_ADMIN_ROLES.includes(pessoa?.role as Role);
  }

  private contarReuso(voucherId: string, userId: string) {
    return this.prisma.voucher.update({
      where: { id: voucherId },
      data: {
        reuseAttempts: { increment: 1 },
        lastAttemptAt: new Date(),
        lastAttemptById: userId,
      },
    });
  }

  /**
   * Confere o código sem gastar: a tela de inscrição mostra o desconto no
   * resumo antes de a inscrição existir, e gasta (`resgatar`) logo depois de
   * confirmada.
   */
  async conferir(
    eventId: string,
    userId: string,
    codigo: string,
    quem: QuemPede,
  ) {
    const v = await this.buscarLivre(eventId, userId, codigo, quem);
    return {
      code: v.code,
      discountPercent: v.discountPercent,
      discountAmount: v.discountAmount,
    };
  }

  /**
   * Onde o voucher entra: a inscrição do ingresso, ou — na inscrição só com
   * pagamento — a intenção, a cobrança que ainda não virou inscrição.
   */
  private async alvo(
    eventId: string,
    userId: string,
    roleRegistrationId: string,
  ) {
    const produtos = { select: { unitPrice: true, quantity: true } };
    const inscricao =
      await this.prisma.eventOnUsersRolesRegistration.findUnique({
        where: {
          userId_eventId_roleRegistrationId: {
            userId,
            eventId,
            roleRegistrationId,
          },
        },
        include: {
          role: { select: { price: true } },
          payment: {
            select: { id: true, status: true, productItems: produtos },
          },
        },
      });
    if (inscricao) {
      return {
        intencao: false,
        preco: inscricao.role.price,
        descontoAtual: inscricao.discountPercent ?? 0,
        pagamento: inscricao.payment,
      };
    }

    // a intenção que ainda espera o dinheiro; a recusada não se paga mais
    // (`createCheckout`), e o desconto nela ficaria sem onde ser usado
    const intencao = await this.prisma.payment.findFirst({
      where: {
        userId,
        intentEventId: eventId,
        intentRoleId: roleRegistrationId,
        status: PaymentStatus.WAITING,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        intentRole: { select: { price: true } },
        productItems: produtos,
      },
    });
    if (!intencao) {
      throw new NotFoundException(
        'Não há ingresso deste evento esperando pagamento para receber o voucher',
      );
    }
    return {
      intencao: true,
      preco: intencao.intentRole?.price ?? 0,
      descontoAtual: intencao.intentDiscountPercent ?? 0,
      pagamento: intencao,
    };
  }

  /**
   * O inscrito aplica o código num ingresso dele, e o desconto entra na hora:
   * grava o percentual na inscrição (ou na intenção, na inscrição só com
   * pagamento) e recalcula o `amount`, como o desconto do painel
   * (`updatePaymentStatus`). Não soma com desconto que já existe: fica o maior.
   *
   * O valor fixo vira o percentual exato deste ingresso (R$ 50 num de R$ 150 é
   * 33,33…%), sem arredondar: a conta da cobrança (`centavosACobrar`) e a do
   * `amount` (`valorDoIngresso`) devolvem os mesmos 5000 centavos. Maior que o
   * ingresso, para em 100% (o ingresso sai de graça, os produtos não).
   *
   * Zerou (100% e nenhum produto pago junto): não há o que pagar, e quita aqui,
   * como o checkout faria (`quitarSemCobranca`: pago como o ingresso gratuito,
   * e os links antigos morrem também no gateway). Na intenção, quitar é
   * confirmar a vaga: vira inscrição na mesma transação, pelas regras de
   * sempre (`materializarTx`). Sem vaga, nada é gravado — o voucher continua
   * livre e não há dinheiro a devolver.
   */
  async resgatar(
    eventId: string,
    userId: string,
    codigo: string,
    roleRegistrationId: string,
    quem: QuemPede,
  ) {
    const voucher = await this.buscarLivre(eventId, userId, codigo, quem);
    const { intencao, preco, descontoAtual, pagamento } = await this.alvo(
      eventId,
      userId,
      roleRegistrationId,
    );

    if (pagamento && STATUS_JA_PAGOS.includes(pagamento.status)) {
      throw new BadRequestException('Este ingresso já foi pago');
    }
    if (preco <= 0) {
      throw new BadRequestException('Este ingresso não tem valor a descontar');
    }
    const percentual =
      voucher.discountPercent ??
      Math.min(100, ((voucher.discountAmount ?? 0) / preco) * 100);
    if (descontoAtual >= percentual) {
      throw new BadRequestException(
        'Este ingresso já tem um desconto igual ou maior',
      );
    }

    const amount = pagamento
      ? valorDoIngresso(preco, pagamento.productItems, percentual)
      : null;
    // compra cancelada devolveu o estoque: quitar aqui seria entregar o que
    // voltou para a prateleira; o checkout reativa (conferindo o estoque) e
    // quita, com o desconto já gravado
    const quita =
      !!pagamento &&
      amount === 0 &&
      !(
        STATUS_QUE_LIBERAM_ESTOQUE.includes(pagamento.status) &&
        pagamento.productItems.length > 0
      );

    let feito: {
      ativos: PaymentCheckout[];
      confirmada: Awaited<ReturnType<InscricaoPagaService['materializarTx']>>;
    };
    try {
      feito = await emTransacaoSerializavel(this.prisma, async (tx) => {
        // a trava do uso único: entre dois pedidos simultâneos, só um acha nulo
        const { count } = await tx.voucher.updateMany({
          where: { id: voucher.id, usedAt: null, canceledAt: null },
          data: { usedAt: new Date(), usedById: userId, roleRegistrationId },
        });
        if (!count) throw new VoucherDisputado();

        if (pagamento) {
          // o que foi lido lá em cima ainda vale? O aviso do gateway pode ter
          // pago, e uma inscrição refeita pode ter substituído a intenção,
          // entre a leitura e aqui — aí nada é gravado e o voucher fica livre
          const { count: aindaEmAberto } = await tx.payment.updateMany({
            where: {
              id: pagamento.id,
              status: intencao
                ? PaymentStatus.WAITING
                : { notIn: STATUS_JA_PAGOS },
            },
            data: {
              amount: amount!,
              ...(intencao && { intentDiscountPercent: percentual }),
              ...(quita && {
                status: PaymentStatus.PAID,
                method: PaymentMethod.CASH,
              }),
            },
          });
          if (!aindaEmAberto) {
            throw new BadRequestException(
              'Este ingresso mudou enquanto o voucher era aplicado. Atualize a página e tente de novo.',
            );
          }
        }
        if (!intencao) {
          await tx.eventOnUsersRolesRegistration.update({
            where: {
              userId_eventId_roleRegistrationId: {
                userId,
                eventId,
                roleRegistrationId,
              },
            },
            data: { discountPercent: percentual },
          });
        }

        // o link aberto tinha o valor de antes; como no desconto do painel, sai
        // o checkout inteiro, com os outros pagamentos que iam nele. Lido aqui
        // dentro: um checkout aberto no meio do caminho também sai
        const ativos = pagamento
          ? await tx.paymentCheckout.findMany({
              where: { paymentId: pagamento.id, status: CheckoutStatus.ACTIVE },
            })
          : [];
        if (ativos.length) {
          await tx.paymentCheckout.updateMany({
            where: {
              checkoutId: { in: ativos.map((c) => c.checkoutId) },
              status: CheckoutStatus.ACTIVE,
            },
            data: { status: CheckoutStatus.INACTIVE },
          });
        }

        const confirmada =
          intencao && quita
            ? await this.inscricaoPaga.materializarTx(
                tx,
                [pagamento!.id],
                [PaymentStatus.PAID],
              )
            : null;
        return { ativos, confirmada };
      });
    } catch (erro) {
      // perdeu a corrida para outro pedido: é reuso
      if (erro instanceof VoucherDisputado) {
        await this.contarReuso(voucher.id, userId);
        throw new BadRequestException('Este voucher já foi usado');
      }
      throw erro;
    }

    // em reais, com o arredondamento de `valorDoIngresso`
    const discount = Math.round(preco * percentual) / 100;
    if (!quita) return { discount, paid: false };

    const evento = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { churchId: true },
    });
    // já está pago no banco; daqui sai a cobrança antiga também no gateway
    await this.payments.quitarSemCobranca(
      [pagamento!.id],
      feito.ativos,
      evento!.churchId,
    );
    // a intenção virou inscrição: o mesmo e-mail da inscrição paga
    this.inscricaoPaga.enviarConfirmacao(feito.confirmada, pagamento!.id);
    return { discount, paid: true };
  }
}

/** Outro pedido gastou o voucher no meio desta transação */
class VoucherDisputado extends Error {}
