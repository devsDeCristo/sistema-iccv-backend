import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ADMIN_AREA_ROLES, Role } from 'src/auth/roles';
import { isSuperAdmin, SELECT_TENANT, tenantChurchIds } from 'src/auth/tenant';
import {
  adminDoEvento,
  alcanceDoAdminDeEvento,
} from 'src/auth/admin-do-evento';
import {
  CheckinStatus,
  CheckoutStatus,
  PaymentCheckout,
  PaymentMethod,
  PaymentProvider,
  PaymentReceived,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { CreatePaymentCheckoutDto } from './dto/create-payment-checkout.dto';
import {
  GatewayResolvido,
  PaymentGatewayRegistry,
} from 'src/gateways/core/payment-gateway.registry';
import { GatewayResourceNotFoundError } from 'src/gateways/core/gateway.errors';
import {
  ehPixEstatico,
  mesmaChave,
  pixEstatico,
} from 'src/gateways/core/pix-estatico';
import { HostedCheckoutRequest } from 'src/gateways/core/gateway.types';
import { totalCobradoEmCentavos } from 'src/gateways/core/discount';
import {
  rotuloDoCheckout,
  taxaDeServicoEmCentavos,
  taxasDeServico,
} from 'src/gateways/core/opcoes-de-pagamento';
import { conferirValorPago } from './amount-check';
import {
  CANAL_DE_CHECKOUT,
  CANAL_DE_PAGAMENTO,
  montarUrlDeWebhook,
} from 'src/gateways/core/webhook-url';
import { randomUUID } from 'crypto';
import { UpdatePaymentStatusDto } from './dto/update-payment-status.dto';
import { ListPaymentLogsDto } from './dto/list-payment-logs.dto';
import { baixarDoBucket, salvarNoBucket } from 'src/oportunidades/bucket';
import {
  STATUS_QUE_LIBERAM_ESTOQUE,
  emTransacaoSerializavel,
  reativarCompras,
} from 'src/event/event-products';
import { valorDoIngresso } from 'src/event/troca-de-ingresso';
import { SELECT_MODULOS, cobraOnline } from 'src/planos/modulos';
import { eventoTerminou } from 'src/certificado/certificado-regras';
import { termoDeRecebimento } from './termo-de-recebimento';
import { InscricaoPagaService } from 'src/event/inscricao-paga.service';
import { triarComprovante } from './triagem-do-comprovante';
/**
 * Os estados que só se alcançam quando alguém declara, pela mão, que o
 * dinheiro chegou ou está a caminho: baixa direta e comprovante anexado.
 */
const ENTRADAS_MANUAIS: PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.IN_ANALYSIS,
];

/**
 * A edição pela tela é um lançamento manual, ou só um acerto de registro?
 *
 * `receivedFrom` diz **por onde o dinheiro entrou**, e não quem mexeu na
 * linha. Recusar, cancelar, estornar ou corrigir um método não mudam a origem
 * do dinheiro — e o carimbo incondicional que existia aqui apagava o fato de
 * a cobrança ter vindo do gateway: um pagamento do PagBank, depois estornado,
 * passava a se apresentar como lançamento manual para sempre, sem que nada
 * guardasse a verdade anterior.
 */
function ehLancamentoManual(anterior: PaymentStatus, novo?: PaymentStatus) {
  return !!novo && novo !== anterior && ENTRADAS_MANUAIS.includes(novo);
}

/** Ver `PaymentService.conferirPix`: uma pergunta ao gateway a cada 15 s */
const INTERVALO_DA_CONFERENCIA = 15 * 1000;
/**
 * A espera da inscrição consulta de 10 em 10 s, e cada consulta pergunta ao
 * gateway; 9 s e não 10, senão a consulta que chega um pouco antes da hora
 * responde do banco e a pergunta real vira de 20 em 20 s
 */
const INTERVALO_DO_ACOMPANHAMENTO = 9 * 1000;
const ultimaConferenciaDoPix = new Map<string, number>();
/** a intenção ainda pode ser paga: vale perguntar ao gateway */
const AINDA_EM_ABERTO: PaymentStatus[] = [
  PaymentStatus.WAITING,
  PaymentStatus.IN_ANALYSIS,
  PaymentStatus.DECLINED,
];

/**
 * O que a tela de pagamentos lê do payload: o código da transação e o
 * comprovante. O resto é o corpo que o gateway mandou (nome, documento,
 * telefone e endereço do pagador, dados do cartão), e não sai.
 */
const CHAVES_DO_PAYLOAD_NA_TELA = [
  'codeTransaction',
  'comprovanteFilePath',
  'comprovanteFileUrl',
  'comprovanteFileType',
  // a leitura do comprovante do Pix estático: é o que a tesouraria confere
  'triagem',
] as const;

function payloadParaATela(payload: unknown) {
  if (!payload || typeof payload !== 'object') return payload ?? null;
  const origem = payload as Record<string, unknown>;
  return Object.fromEntries(
    CHAVES_DO_PAYLOAD_NA_TELA.filter((chave) => chave in origem).map(
      (chave) => [chave, origem[chave]],
    ),
  );
}

/** O pagamento já tem comprovante anexado (o caminho novo ou a url antiga) */
function temComprovante(payload: unknown) {
  const p = (payload ?? {}) as Record<string, unknown>;
  return !!(p.comprovanteFilePath || p.comprovanteFileUrl);
}

/** O caminho do arquivo numa url `.../o/<caminho>?alt=media` do Storage */
function caminhoDaUrlDoBucket(url?: string | null) {
  const trecho = url?.match(/\/o\/([^?]+)/)?.[1];
  return trecho ? decodeURIComponent(trecho) : undefined;
}

/**
 * DDD + número, só dígitos, ou `null` se não fecha um telefone brasileiro.
 * Tira o zero de operadora/discagem da frente. O 55 só é o código do país com
 * 12 ou 13 dígitos: com 10 ou 11 é o DDD do RS (Santa Maria, Uruguaiana...), e
 * tirá-lo derrubava o número.
 */
function celularBrasileiro(telefone: string | null) {
  const numeros = (telefone ?? '').replace(/\D/g, '').replace(/^0+/, '');
  const semPais =
    numeros.length > 11 && numeros.startsWith('55')
      ? numeros.slice(2)
      : numeros;

  return semPais.length >= 10 && semPais.length <= 11 ? semPais : null;
}

/**
 * Para quem mandar o comprovante: quem tem celular válido, um contato por
 * número (duas pessoas com o mesmo celular viravam dois botões iguais).
 */
function contatosDoComprovante(
  equipe: { user: { fullName: string; cellphone: string } }[],
) {
  const vistos = new Set<string>();

  return equipe.flatMap(({ user }) => {
    const celular = celularBrasileiro(user.cellphone);
    if (!celular || vistos.has(celular)) return [];
    vistos.add(celular);
    return [{ nome: user.fullName, celular }];
  });
}

/** Tesoureiro(a) ou admin do evento, como contato do comprovante do Pix estático */
const EQUIPE_DO_COMPROVANTE = {
  user: { select: { fullName: true, cellphone: true } },
} as const;
const PRIMEIRO_DADO = { createdAt: 'asc' } as const;

const ACCEPTED_RECEIPT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'application/pdf',
];

const TAMANHO_MAXIMO_DO_COMPROVANTE = 10 * 1024 * 1024;

/**
 * O comprovante do Pix estático vale para a intenção aguardando — ou para a
 * cancelada por uma tentativa nova: o QR estático não vence, e quem pagou o
 * antigo não pode ficar sem ter como mostrar.
 */
const STATUS_DO_COMPROVANTE: PaymentStatus[] = [
  PaymentStatus.WAITING,
  PaymentStatus.CANCELED,
];

/**
 * De qual casa e de qual credencial veio o retorno que está sendo aplicado.
 * Ver `PaymentService.filtroDaCasa`.
 */
export interface EscopoDaCasa {
  provider: PaymentProvider;
  configId: string;
  /** A igreja dona da credencial que se autenticou. Ver `filtroDaCasa`. */
  churchId: string;
}

/** Quem pagou, do jeito que a lista de pagamentos do painel mostra */
const SELECT_PESSOA_DO_PAGAMENTO = {
  id: true,
  fullName: true,
  email: true,
  cpf: true,
  profilePhotoUrl: true,
} satisfies Prisma.UserSelect;

/** O que se mostra de um produto comprado: o que é, quanto e por quanto */
const SELECT_ITEM_DE_PRODUTO = {
  id: true,
  quantity: true,
  unitPrice: true,
  variant: {
    select: {
      id: true,
      name: true,
      product: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.PaymentProductItemSelect;

/** O ingresso de que uma diferença de troca é diferença: grupo e regra */
const SELECT_REGRA = {
  role: {
    select: {
      groupId: true,
      description: true,
      group: { select: { name: true } },
    },
  },
} satisfies Prisma.EventOnUsersRolesRegistrationSelect;

/**
 * O que a igreja tem a receber destes pagamentos, em centavos, pela mesma
 * conta da cobrança: cada ingresso pelo preço da regra e cada produto por
 * quantidade × preço gravado, os dois arredondados por item, menos o desconto
 * (só sobre o ingresso) arredondado no total. Somar em reais e arredondar no
 * fim dava um centavo de diferença entre o que a pergunta mostrava e o que
 * saía cobrado.
 */
export function centavosACobrar(
  pagamentos: {
    eventUserRole?: {
      discountPercent?: number | null;
      role?: { price?: number | null } | null;
    } | null;
    /** inscrição só com pagamento: o ingresso pedido, ainda sem inscrição */
    intentRole?: { price?: number | null } | null;
    productItems?: { unitPrice: number; quantity: number }[];
    /** diferença de troca de ingresso: cobra o `amount`, já com o desconto */
    differenceOfId?: string | null;
    amount?: number;
  }[],
): number {
  let ingressos = 0;
  let produtos = 0;
  let desconto = 0;

  for (const pagamento of pagamentos) {
    if (pagamento.differenceOfId) {
      ingressos += Math.round((pagamento.amount ?? 0) * 100);
      continue;
    }
    const preco =
      (pagamento.eventUserRole?.role ?? pagamento.intentRole)?.price ?? 0;
    if (preco > 0) ingressos += Math.round(preco * 100);
    desconto += ((pagamento.eventUserRole?.discountPercent ?? 0) / 100) * preco;

    for (const item of pagamento.productItems ?? []) {
      if (item.unitPrice > 0) {
        produtos += Math.round(item.unitPrice * 100) * item.quantity;
      }
    }
  }

  return Math.max(0, ingressos + produtos - Math.round(desconto * 100));
}

/**
 * O que as cobranças de um checkout devem hoje, em centavos e sem a taxa: a
 * outra metade de `conferirValorPago`. Lido na hora, e não do checkout, porque
 * a cobrança muda depois de aberta — o admin troca a regra da inscrição
 * (`updateUserFromEvent`), e o link antigo continua pagável no gateway.
 * Nulo quando o checkout não tem cobrança no banco.
 */
export async function devidoHojeDoCheckout(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  referenceId: string,
  provider?: PaymentProvider,
): Promise<number | null> {
  const pagamentos = await db.payment.findMany({
    where: {
      checkouts: { some: { referenceId, ...(provider ? { provider } : {}) } },
    },
    select: {
      amount: true,
      differenceOfId: true,
      productItems: { select: { unitPrice: true, quantity: true } },
      eventUserRole: {
        select: { discountPercent: true, role: { select: { price: true } } },
      },
      intentRole: { select: { price: true } },
    },
  });
  return pagamentos.length ? centavosACobrar(pagamentos) : null;
}

/**
 * A forma do pedido, entre as que o gateway oferece para escolher.
 *
 * A pedida pelo inscrito, se for uma delas. Com uma forma só não há pergunta,
 * e ela é a forma do pedido (o PayPal só com Pix): sem isto o checkout de Pix
 * aberto nunca era reaproveitado — a comparação com o checkout ativo via
 * "nenhuma forma" — e cada clique em "pagar" gerava um QR novo.
 */
export function formaDoPedido(
  formas: PaymentMethod[],
  pedida?: PaymentMethod,
): PaymentMethod | undefined {
  return (
    formas.find((forma) => forma === pedida) ??
    (formas.length === 1 ? formas[0] : undefined)
  );
}

@Injectable()
export class PaymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PaymentGatewayRegistry,
    private readonly inscricaoPaga: InscricaoPagaService,
  ) {}

  private readonly logger = new Logger(PaymentService.name);

  /**
   * Extrato de pagamento é de quem pagou. Fora ele, só o painel — e o
   * `EventTenantGuard` já garantiu que o evento é da igreja de quem pergunta.
   */
  async assertCanSeePayments(
    requesterId: string,
    targetUserId: string,
    eventId?: string,
  ) {
    if (requesterId === targetUserId) return;

    const requester = await this.prisma.user.findUnique({
      where: { id: requesterId },
      select: { role: true },
    });

    // o admin de evento vê os pagamentos no evento dele; fora de um evento, os
    // dos eventos das igrejas dele (o recorte é de `findUserEventsWithRoles`)
    const comoAdminDeEvento = eventId
      ? await adminDoEvento(this.prisma, requesterId, eventId)
      : (await alcanceDoAdminDeEvento(this.prisma, requesterId)).churchIds
          .length > 0;

    if (
      !ADMIN_AREA_ROLES.includes(requester?.role as Role) &&
      !comoAdminDeEvento
    ) {
      throw new ForbiddenException(
        'Você só pode ver os seus próprios pagamentos',
      );
    }
  }

  private extrairDddENumero(telefone: string | null) {
    const numeroLimpo = celularBrasileiro(telefone);

    if (!numeroLimpo) {
      throw new BadRequestException(
        'Celular do cadastro inválido: atualize o seu perfil com DDD e número para pagar.',
      );
    }

    const ddd = numeroLimpo.slice(0, 2);
    const numero = numeroLimpo.slice(2);

    return {
      ddd,
      numero,
    };
  }

  /**
   * O módulo de cobrança desta igreja está ligado?
   *
   * Substitui o antigo `PAGBANK_PAYMENT_ENABLED`, que era do servidor inteiro:
   * desligar tirava a cobrança de todas as igrejas de uma vez, e não havia como
   * uma cobrar e a vizinha não. Depois foi `Church.modulePayment`; agora é o
   * módulo Eventos do plano da igreja (que inclui a cobrança online).
   *
   * Fica acima da configuração de gateway, e não junto: uma igreja pode ter a
   * casa cadastrada e certa e ainda assim não cobrar, porque o módulo dela está
   * desligado. A ordem importa — conferir a casa primeiro devolveria "nenhuma
   * casa configurada" para quem na verdade está com o módulo fora.
   */
  private exigirModuloDePagamento(church: Parameters<typeof cobraOnline>[0]) {
    if (!cobraOnline(church)) {
      // mesma frase do gateway ausente: para quem está do outro lado da tela,
      // módulo desligado e casa sem cadastro são a mesma coisa — esta igreja
      // não recebe pelo site
      throw new ServiceUnavailableException(
        'Esta igreja não recebe pagamento pelo site. O valor é combinado diretamente com a organização do evento.',
      );
    }
  }

  /**
   * A casa que gerou um checkout, e não a que a igreja usa hoje.
   *
   * Trocar de gateway não pode cegar o sistema para o dinheiro que já saiu:
   * perguntar o status de uma cobrança do PagBank com a credencial do Mercado
   * Pago devolve "não existe", e a cobrança paga ficaria parada em WAITING.
   *
   * `configId` nulo é linha anterior a esta coluna — toda ela do PagBank, e é
   * por isso que o `provider` tem default e a busca cai na configuração da
   * igreja.
   */
  private async casaDoCheckout(
    checkout: { configId: string | null; provider: PaymentProvider },
    churchId: string,
  ): Promise<GatewayResolvido> {
    if (checkout.configId) {
      return this.registry.porConfigId(checkout.configId);
    }

    const resolvido = await this.registry.porIgrejaEProvider(
      churchId,
      checkout.provider,
    );

    if (!resolvido) {
      throw new ServiceUnavailableException(
        `A integração ${checkout.provider} não está mais configurada nesta igreja.`,
      );
    }

    return resolvido;
  }

  /**
   * Quita sem passar pelo gateway o que o desconto zerou. Pago como o
   * ingresso gratuito (`CASH`, origem `PENDING`): a tela de detalhes segue
   * editável, e quem deu o desconto pode desfazer.
   */
  private async quitarSemCobranca(
    paymentIds: string[],
    checkoutsAtivos: PaymentCheckout[],
    churchId: string,
  ) {
    await this.prisma.$transaction([
      this.prisma.paymentCheckout.updateMany({
        where: {
          paymentId: { in: paymentIds },
          status: CheckoutStatus.ACTIVE,
        },
        data: { status: CheckoutStatus.INACTIVE },
      }),
      this.prisma.payment.updateMany({
        where: { id: { in: paymentIds } },
        data: { status: PaymentStatus.PAID, method: PaymentMethod.CASH },
      }),
    ]);

    // a cobrança antiga, com o valor de antes do desconto, morre no gateway
    // também — senão ainda daria para pagá-la pelo link guardado
    for (const checkoutId of new Set(
      checkoutsAtivos.map((c) => c.checkoutId),
    )) {
      const antigo = checkoutsAtivos.find((c) => c.checkoutId === checkoutId)!;
      this.casaDoCheckout(antigo, churchId)
        .then((casa) =>
          casa.gateway.inactivateCheckout(checkoutId, casa.context),
        )
        .catch((err) =>
          this.logger.error(
            `Erro ao inativar checkout ${checkoutId} em ${antigo.provider}:`,
            JSON.stringify(err?.message ?? err),
          ),
        );
    }

    return { message: 'paid by discount', paid: true };
  }

  async createCheckout(dto: CreatePaymentCheckoutDto) {
    const { userId, eventId, roleRegistrationId } = dto;
    const paymentIds = dto.paymentIds ?? [];

    try {
      // ============================
      // FASE 1 — Somente leitura e preparação (SEM TRANSACTION)
      // ============================

      // Verifica se há registros
      if (roleRegistrationId.length === 0 && paymentIds.length === 0) {
        throw new BadRequestException('No role registrations provided');
      }

      // Busca evento — junto do módulo da igreja dona dele, que é quem diz
      // se esta igreja cobra online
      const event = await this.prisma.event.findUnique({
        where: { id: eventId },
        include: { church: { select: SELECT_MODULOS } },
      });
      if (!event) throw new NotFoundException('Event not found');

      this.exigirModuloDePagamento(event.church);

      // Quem cobra é a igreja do evento — é o evento que diz de quem é o
      // dinheiro. Resolver aqui, antes de qualquer escrita, faz a igreja sem
      // gateway configurado parar na porta em vez de no meio da transação.
      const casaDaIgreja = await this.registry.paraIgreja(event.churchId);

      // Busca usuário
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) throw new NotFoundException('User not found');

      // Busca pagamentos
      const encontrados = await this.prisma.payment.findMany({
        where: {
          userId,
          OR: [
            {
              eventId,
              // ingressos pela regra; compras avulsas de produto, que não têm
              // regra, pelo id — sempre dentro do mesmo usuário e evento
              OR: [
                { roleRegistrationId: { in: roleRegistrationId } },
                { id: { in: paymentIds } },
              ],
            },
            // inscrição só com pagamento: a intenção, pelo id, deste evento
            { intentEventId: eventId, id: { in: paymentIds } },
          ],
        },
        include: {
          checkouts: true,
          eventUserRole: { select: { role: true, discountPercent: true } },
          intentRole: true,
          // diferença de troca: o nome do ingresso novo, para o item da cobrança
          differenceOf: {
            select: {
              eventUserRole: {
                select: { role: { select: { description: true } } },
              },
            },
          },
          productItems: {
            include: {
              variant: {
                select: { name: true, product: { select: { name: true } } },
              },
            },
          },
        },
      });

      if (!encontrados.length) {
        throw new NotFoundException('No registrations found for payment');
      }

      /**
       * Inscrição só com pagamento: não há "pagar depois". A tentativa que foi
       * abandonada ou substituída (cancelada) não se paga mais — a pessoa se
       * inscreve de novo, e a vaga é conferida outra vez.
       */
      if (
        encontrados.some(
          (p) => p.intentEventId && p.status !== PaymentStatus.WAITING,
        )
      ) {
        throw new BadRequestException(
          'Esta tentativa de inscrição não vale mais. Faça a inscrição de novo.',
        );
      }
      // sem intenção (chave desligada) nada da inscrição só com pagamento roda
      const temIntencao = encontrados.some((p) => p.intentEventId);

      // a intenção ainda não tem inscrição: o ingresso dela é a regra pedida,
      // e daqui para baixo ela é cobrada como qualquer ingresso (sem desconto)
      const payments = encontrados.map((p) => ({
        ...p,
        eventUserRole:
          p.eventUserRole ??
          (p.intentRole ? { role: p.intentRole, discountPercent: null } : null),
      }));

      // estornado é dinheiro devolvido: cobrar de novo seria vender outra vez
      // o que já voltou ao estoque, sem conferir nada
      const aCobrar = payments.filter(
        (p) =>
          p.status !== PaymentStatus.PAID &&
          p.status !== PaymentStatus.REFUNDED,
      );

      // A intenção é paga sozinha: se não couber, o estorno devolve a cobrança
      // inteira no gateway, e um ingresso antigo pago junto ficaria "pago"
      // com o dinheiro devolvido
      if (temIntencao && aCobrar.some((p) => !p.intentEventId)) {
        throw new BadRequestException(
          'A inscrição nova é paga separada. Pague os outros itens em Minhas inscrições.',
        );
      }

      if (!aCobrar.length) {
        throw new BadRequestException(
          payments.some((p) => p.status === PaymentStatus.REFUNDED)
            ? 'Pagamento estornado não pode ser pago de novo. Fale com a organização do evento.'
            : 'Alguns itens possuem pagamentos em andamento. Por favor, atualize a página.',
        );
      }

      /**
       * O gateway pede que o inscrito escolha a forma antes? Todo gateway com
       * Pix na nossa tela (PayPal, Mercado Pago, PagBank, Ton): lá o
       * Pix e o cartão são pedidos diferentes. Sem a escolha (ou com uma que o
       * gateway não ofereceu), a resposta é a pergunta, e não um link — e sai
       * daqui, antes de qualquer escrita. Nos outros gateways a lista vem
       * vazia e nada disto acontece.
       */
      const formas =
        casaDaIgreja.gateway.paymentMethodChoices?.(casaDaIgreja.context) ?? [];
      const formaEscolhida = formaDoPedido(formas, dto.method);

      // com 100% de desconto não há forma a escolher: nada vai ao gateway
      const nadaACobrar = centavosACobrar(aCobrar) === 0;

      if (formas.length > 1 && !formaEscolhida && !nadaACobrar) {
        return {
          message: 'payment method required',
          choice: {
            provider: casaDaIgreja.config.provider,
            label: casaDaIgreja.gateway.descriptor.label,
            methods: formas,
            // o nome da outra saída, com o que a igreja ligou no checkout:
            // "Cartão ou boleto", "Cartão ou conta PayPal"…
            checkoutLabel: rotuloDoCheckout(
              casaDaIgreja.gateway.descriptor.fields,
              casaDaIgreja.context.credentials,
            ),
            // a taxa de serviço de cada saída, para a tela mostrar o valor de
            // cada uma antes da escolha (nulo sem repasse)
            serviceFee: taxasDeServico(
              casaDaIgreja.gateway.descriptor.fields,
              casaDaIgreja.context.credentials,
            ),
            // o que a igreja tem a receber (com desconto, sem a taxa): a tela
            // calcula o valor de cada saída a partir daqui, e a inscrição e a
            // loja, que não somam pagamentos, mostram o mesmo número que
            // Minhas Inscrições
            amountCents: centavosACobrar(aCobrar),
            // Pix estático: quem confirma é a organização, não o gateway
            manualPix: !!pixEstatico(casaDaIgreja.context.credentials),
          },
        };
      }

      /**
       * Compra cancelada devolveu as unidades: pagar de novo é pegá-las outra
       * vez. Conferir e voltar para "aguardando" é uma coisa só, serializável
       * — a compra nova lê o estoque do mesmo jeito, e das duas que disputam
       * a última unidade só uma grava. Antes do gateway, para não abrir
       * cobrança do que esgotou.
       */
      const reativacao = await emTransacaoSerializavel(
        this.prisma,
        async (tx) => {
          const resultado = await reativarCompras(
            tx,
            aCobrar.map((p) => p.id),
          );
          await tx.payment.updateMany({
            where: { id: { in: resultado.reativados } },
            data: {
              status: PaymentStatus.WAITING,
              method: PaymentMethod.OTHER,
            },
          });
          return resultado;
        },
      );

      const itensForaDoEstoque = new Set(reativacao.itensRemovidos);
      const unpaidPayments = aCobrar
        .filter(
          (p) =>
            !STATUS_QUE_LIBERAM_ESTOQUE.includes(p.status) ||
            reativacao.reativados.includes(p.id),
        )
        .map((p) => ({
          ...p,
          productItems: p.productItems.filter(
            (item) => !itensForaDoEstoque.has(item.id),
          ),
        }));

      if (!unpaidPayments.length) {
        throw new BadRequestException(reativacao.recusa);
      }

      const activeCheckouts = unpaidPayments
        .flatMap((p) => p.checkouts)
        .filter((c) => c.status === CheckoutStatus.ACTIVE);

      /**
       * Taxa de serviço repassada ao inscrito: um item a mais na cobrança,
       * calculado sobre o que a igreja tem a receber (com desconto) para que,
       * descontada a taxa do gateway, sobre o valor cheio. O Pix na nossa tela
       * tem a taxa do Pix; o checkout, a maior das formas que ficam lá.
       *
       * Calculada aqui, antes do reaproveitamento: é com ela que se sabe se o
       * checkout aberto ainda cobra o valor de agora.
       */
      const taxas = taxasDeServico(
        casaDaIgreja.gateway.descriptor.fields,
        casaDaIgreja.context.credentials,
      );
      const percentual =
        formaEscolhida === PaymentMethod.PIX && taxas?.pix != null
          ? taxas.pix
          : taxas?.checkout ?? 0;

      // Desconto de 100% (sem produto pago junto): nada a cobrar. Antes o piso
      // de um centavo por item abria uma cobrança de R$ 0,01 — que o Ton
      // recusa (mínimo R$ 10). Quita como o ingresso gratuito, e as cobranças
      // de antes, com o valor antigo, deixam de valer aqui e no gateway.
      if (centavosACobrar(unpaidPayments) === 0) {
        return this.quitarSemCobranca(
          unpaidPayments.map((p) => p.id),
          activeCheckouts,
          event.churchId,
        );
      }

      // se o pagamento tiver checkouts criados e ativos deve ferificar se eles estão ativos na api também
      /**
       * Cada checkout aberto é conferido no gateway que o criou.
       *
       * - Pago ou em análise: o dinheiro chegou (ou está chegando). Grava e
       *   para aqui, para não cobrar de novo.
       * - Recusado, cancelado ou vencido: aquele link acabou. Sai do
       *   reaproveitamento e o checkout novo é criado neste mesmo clique —
       *   antes o primeiro clique só gravava o status e pedia "atualize a
       *   página", e só o segundo gerava o link.
       * - Gateway que não está mais configurado na igreja: não há a quem
       *   perguntar, e travar aqui deixava a pessoa sem pagar para sempre.
       */
      const encerrados = new Set<string>();
      if (activeCheckouts.length > 0) {
        for (const checkout of activeCheckouts) {
          let casa: GatewayResolvido;
          try {
            casa = await this.casaDoCheckout(checkout, event.churchId);
          } catch (error) {
            this.logger.warn(
              `Checkout ${checkout.checkoutId} de ${checkout.provider} sem integração para conferir; seguindo com um novo.`,
            );
            encerrados.add(checkout.checkoutId);
            continue;
          }

          try {
            const charges = await casa.gateway.listCharges(
              checkout.referenceId,
              casa.context,
              checkout.checkoutId,
            );

            // Lista vazia é o mesmo caso do "não encontrado": o checkout saiu
            // daqui e nunca virou cobrança lá. O `reduce` sem valor inicial
            // estoura em lista vazia, e estourar aqui derrubaria a criação do
            // checkout novo por causa de um que nem existe.
            if (charges.length === 0) continue;

            const chargeMaisRecente = charges.reduce((atual, item) =>
              item.createdAt > atual.createdAt ? item : atual,
            );

            const statusConferido = conferirValorPago(
              chargeMaisRecente.status,
              chargeMaisRecente.paidAmountCents,
              checkout.chargedAmountCents,
              checkout.referenceId,
              await devidoHojeDoCheckout(
                this.prisma,
                checkout.referenceId,
                checkout.provider,
              ),
            );

            if (statusConferido === PaymentStatus.WAITING) continue;

            if (
              statusConferido !== PaymentStatus.PAID &&
              statusConferido !== PaymentStatus.IN_ANALYSIS
            ) {
              // o pagamento volta a WAITING com o checkout novo, lá embaixo
              encerrados.add(checkout.checkoutId);
              continue;
            }

            await this.prisma.paymentCheckout.updateMany({
              where: { checkoutId: checkout.checkoutId },
              data: { status: CheckoutStatus.INACTIVE },
            });
            await this.prisma.payment.updateMany({
              // a intenção: o pedido inteiro, como o webhook faz (o produto
              // que foi junto não pode ficar aguardando para sempre)
              where: temIntencao
                ? { checkouts: { some: { referenceId: checkout.referenceId } } }
                : { id: checkout.paymentId },
              data: {
                status: statusConferido,
                method: chargeMaisRecente.method,
                payload: chargeMaisRecente.payload as Prisma.InputJsonValue,
                // mesma regra do retorno: o dado é do gateway
                receivedFrom: PaymentReceived.SYSTEM,
                provider: checkout.provider,
              },
            });
            if (temIntencao && statusConferido === PaymentStatus.PAID) {
              await this.inscricaoPaga.concluir(checkout.referenceId);
            }
            throw new BadRequestException(
              `Alguns itens possuem pagamentos em andamento. Por favor, atualize a página.`,
            );
          } catch (error) {
            if (error instanceof GatewayResourceNotFoundError) {
              // mesmo com checkout ativo, nenhuma ordem foi criada na casa,
              // então pode prosseguir
              continue;
            }
            this.logger.error(
              `Erro ao verificar status do pagamento em ${checkout.provider} para referenceId ${checkout.referenceId}:`,
              error,
            );
            throw error;
          }
        }
      }

      // ---------- regra de reutilização ----------
      const allHaveActive = unpaidPayments.every((p) =>
        p.checkouts?.some((c) => c.status === CheckoutStatus.ACTIVE),
      );

      let reuseCheckout = false;
      let reuseLink = '';

      // Reutilização de checkout. Com algum encerrado, não: o link novo
      // substitui todos, e o encerrado segue na invalidação lá embaixo — um
      // link recusado do Checkout Pro ainda aceitaria outra tentativa.
      if (
        encerrados.size === 0 &&
        allHaveActive &&
        activeCheckouts.length > 0
      ) {
        const uniqueIds = new Set(activeCheckouts.map((c) => c.checkoutId));

        if (uniqueIds.size === 1) {
          const checkoutId = [...uniqueIds][0];

          const usedByOthers = await this.prisma.paymentCheckout.findMany({
            where: {
              checkoutId,
              status: CheckoutStatus.ACTIVE,
              payment: {
                NOT: { id: { in: unpaidPayments.map((p) => p.id) } },
              },
            },
          });

          // Verifica se esse checkout já está a mais de 1h aberto
          const checkoutCreatedAt = activeCheckouts[0].createdAt || new Date();
          const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

          // O checkout que já existe só serve se for da forma pedida agora
          // (quem gerou um Pix e voltou escolhendo cartão precisa de outro
          // pedido) — e, sendo Pix, se ainda sobrar tempo para pagar.
          const ativo = activeCheckouts[0];
          const mesmaForma =
            !!ativo.pixCode === (formaEscolhida === PaymentMethod.PIX);
          const pixComTempo =
            !ativo.pixExpiresAt ||
            ativo.pixExpiresAt.getTime() > Date.now() + 5 * 60 * 1000;
          // E só se ainda for o que está em vigor: da integração que cobra
          // hoje e, no Pix, do mesmo tipo — a igreja que trocou o Pix estático
          // pelo do gateway (ou a chave colada) não pode ver o antigo voltar.
          // O estático leva valor e identificador, então compara-se a chave.
          const codigoEstatico = pixEstatico(casaDaIgreja.context.credentials);
          const emVigor =
            ativo.configId === casaDaIgreja.config.id &&
            (!ativo.pixCode ||
              (ehPixEstatico(ativo.checkoutId)
                ? mesmaChave(ativo.pixCode, codigoEstatico)
                : !codigoEstatico));
          // E cobrando o valor de agora: desconto dado, produto que saiu por
          // falta de estoque ou taxa trocada depois de aberto fariam o link
          // antigo cobrar o valor velho (o gateway recusaria a baixa, ou o
          // Pix estático pediria o valor errado)
          const liquido = centavosACobrar(unpaidPayments);
          const mesmoValor =
            ativo.chargedAmountCents ===
            liquido + taxaDeServicoEmCentavos(liquido, percentual);

          if (
            usedByOthers.length === 0 &&
            checkoutCreatedAt > oneHourAgo &&
            mesmaForma &&
            pixComTempo &&
            emVigor &&
            mesmoValor
          ) {
            // Atualiza pagamentos para WAITING
            await this.prisma.payment.updateMany({
              where: {
                id: { in: unpaidPayments.map((p) => p.id) },
              },
              data: {
                status: PaymentStatus.WAITING,
                method: PaymentMethod.OTHER,
              },
            });

            reuseCheckout = true;
            reuseLink = activeCheckouts[0].link;
          }
        }
      }

      // ============================
      // Reutilização imediata
      // ============================
      if (reuseCheckout) {
        return {
          message: 'Checkout already exists',
          link: reuseLink,
        };
      }

      // Inscrição só com pagamento: não se abre ordem para quem já não teria
      // lugar (nada fica reservado). Aqui, e não antes: um checkout aberto e
      // já pago foi conferido acima e virou inscrição (ou estorno)
      if (temIntencao) {
        await this.inscricaoPaga.conferirAntesDeCobrar(
          aCobrar.map((p) => p.id),
        );
      }

      // ---------- prepara dados para novo checkout ----------
      // só pagamento com ingresso vira item de ingresso: a compra avulsa de
      // produto não tem regra, e viraria um "Ingresso" de R$ 0
      const tickets = unpaidPayments
        .filter((p) => p.eventUserRole?.role)
        .map((p) => {
          const role = p.eventUserRole?.role;
          return {
            id: role?.id ?? 'unknown',
            description: role?.description ?? 'Ingresso',
            price: role?.price ?? 0,
          };
        });

      // Calcula desconto
      const totalDiscount = unpaidPayments.reduce(
        (acc, payment) =>
          acc +
          ((payment.eventUserRole?.discountPercent ?? 0) / 100) *
            (payment.eventUserRole?.role?.price || 0),
        0,
      );

      /**
       * Os produtos: os que foram junto do ingresso e as compras avulsas, com
       * o preço gravado no momento da compra — não o de agora, que o admin
       * pode ter mudado depois.
       *
       * O desconto continua sendo só do ingresso (`totalDiscount` lê o preço
       * da regra). Nas casas sem campo de desconto ele é espalhado entre todos
       * os itens por `aplicarDesconto`, mas o total abatido é o mesmo.
       */
      const produtos = unpaidPayments.flatMap((p) =>
        p.productItems.map((item) => ({
          referenceId: item.variantId,
          description: `${item.variant.product.name} - ${item.variant.name}`,
          name: `${item.variant.product.name} (${item.variant.name})`,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
        })),
      );
      const totalDosProdutos = produtos.reduce(
        (soma, produto) => soma + produto.unitPrice * produto.quantity,
        0,
      );

      // diferenças de troca de ingresso: o valor já vem com o desconto
      const diferencas = unpaidPayments
        .filter((p) => p.differenceOfId)
        .map((p) => ({
          referenceId: p.id,
          description: `Diferença - ${
            p.differenceOf?.eventUserRole?.role?.description ?? 'Ingresso'
          }`,
          unitAmountCents: Math.round(p.amount * 100),
        }));

      if (!tickets.length && !produtos.length && !diferencas.length) {
        throw new BadRequestException('No tickets found for payment');
      }

      const { ddd, numero } = this.extrairDddENumero(user.cellphone);
      const dateExpiration = new Date(Date.now() + 1 * 60 * 60 * 1000); //1h
      const frontendUrl = process.env.URL_FRONTEND?.replace(/\/$/, '');

      // A URL de notificação carrega o segredo desta igreja nesta casa. Cada
      // igreja tem o seu: um vazamento não vale para as outras, e a rota
      // reconhece qual configuração está respondendo sem confiar no corpo.
      const { gateway, context, config, webhookSecret } = casaDaIgreja;

      const pedido: HostedCheckoutRequest = {
        referenceId: randomUUID(),
        eventId,
        eventName: event.name,
        softDescriptor: 'Igreja de cristo',
        paymentMethod: formaEscolhida,
        expiresAt: dateExpiration,
        paymentNotificationUrl: montarUrlDeWebhook(
          config.provider,
          webhookSecret,
          CANAL_DE_PAGAMENTO,
        ),
        checkoutNotificationUrl: montarUrlDeWebhook(
          config.provider,
          webhookSecret,
          CANAL_DE_CHECKOUT,
        ),
        // `/eventos`, como a rota do front: com `/events` o inscrito voltava
        // do gateway para uma página que não existe e caía no login
        redirectUrl: `${frontendUrl}/eventos/${eventId}`,
        customer: {
          name: user.fullName,
          email: user.email,
          taxId: user.cpf,
          phone: { country: '55', area: ddd, number: numero },
          birthDate: user.birthday,
          address: {
            street: user.street,
            number: user.number,
            neighborhood: user.neighborhood,
            city: user.city,
            state: user.state,
            zipCode: user.zipCode,
          },
        },
        // Arredondado: o desconto é percentual sobre o preço, e um resultado
        // como 1234.9999999 em centavos é recusado por casa que só aceita
        // inteiro — e aceito como fração por quem converte na marra.
        discountCents: Math.round(totalDiscount * 100),
        items: [
          ...tickets
            .filter((t) => t.price > 0)
            .map((t) => ({
              referenceId: t.id,
              description: t.description,
              name: `Ingresso ${event.name} - ${t.description}`,
              quantity: 1,
              unitAmountCents: Math.round(t.price * 100),
            })),
          ...produtos
            .filter((produto) => produto.unitPrice > 0)
            .map((produto) => ({
              referenceId: produto.referenceId,
              description: produto.description,
              name: produto.name,
              quantity: produto.quantity,
              unitAmountCents: Math.round(produto.unitPrice * 100),
            })),
          ...diferencas
            .filter((d) => d.unitAmountCents > 0)
            .map((d) => ({
              ...d,
              name: `${d.description} (troca de ingresso) - ${event.name}`,
              quantity: 1,
            })),
        ],
      };

      const checkoutIdsToInvalidate = [
        ...new Set(activeCheckouts.map((c) => c.checkoutId)),
      ];

      // a taxa de serviço (ver `percentual`, lá em cima) vira item da cobrança
      const taxaEmCentavos = taxaDeServicoEmCentavos(
        totalCobradoEmCentavos(pedido.items, pedido.discountCents),
        percentual,
      );
      if (taxaEmCentavos > 0) {
        pedido.items.push({
          referenceId: 'taxa-de-servico',
          name: 'Taxa de serviço',
          description: 'Taxa de serviço',
          quantity: 1,
          unitAmountCents: taxaEmCentavos,
        });
      }

      // ============================
      // FASE 2 — Chamada externa (fora da transaction)
      // ============================
      const result = await gateway.createCheckout(pedido, context);

      // Pix pago na nossa tela (PayPal, Mercado Pago, PagBank, Ton): o link é
      // a nossa tela do QR, que
      // busca o código no servidor pela referência
      const linkPay = result.pix
        ? `${frontendUrl}/eventos/${eventId}/pagamento/pix/${pedido.referenceId}`
        : result.payUrl;

      if (!linkPay) {
        throw new BadRequestException(
          `Não foi possível gerar o link de pagamento em ${gateway.descriptor.label}`,
        );
      }

      // Invalidar checkouts antigos na api (assíncrono).
      // Cada um na casa que o criou: um checkout do PagBank não se invalida
      // com a credencial do Mercado Pago.
      const antigosPorId = new Map(
        activeCheckouts.map((c) => [c.checkoutId, c]),
      );

      for (const checkoutId of checkoutIdsToInvalidate) {
        const antigo = antigosPorId.get(checkoutId);
        if (!antigo) continue;

        this.casaDoCheckout(antigo, event.churchId)
          .then((casa) =>
            casa.gateway.inactivateCheckout(checkoutId, casa.context),
          )
          .catch((err) => {
            this.logger.error(
              `Erro ao inativar checkout ${checkoutId} em ${antigo.provider}:`,
              JSON.stringify(err?.message ?? err),
            );
          });
      }

      // ============================
      // FASE 3 — Agora sim: grava tudo de uma vez (COM TRANSACTION MANTIDA)
      // ============================
      const gravacao = this.prisma.$transaction(
        async (tx) => {
          // 1. Inativa todos os checkouts antigos envolvidos
          if (checkoutIdsToInvalidate.length > 0) {
            await tx.paymentCheckout.updateMany({
              where: {
                checkoutId: { in: checkoutIdsToInvalidate },
                status: CheckoutStatus.ACTIVE,
              },
              data: { status: CheckoutStatus.INACTIVE },
            });
          }

          // 2. Cria os novos vínculos
          await tx.paymentCheckout.createMany({
            data: unpaidPayments.map((payment) => ({
              paymentId: payment.id,
              checkoutId: result.checkoutId,
              link: linkPay,
              referenceId: pedido.referenceId,
              status: CheckoutStatus.ACTIVE,
              // ingressos + produtos, sem desconto (os pagamentos, em
              // `amount`, já vêm com ele)
              amount:
                tickets.reduce((sum, t) => sum + t.price, 0) +
                totalDosProdutos +
                diferencas.reduce((s, d) => s + d.unitAmountCents, 0) / 100,
              // O que a casa foi mandada cobrar, já com o desconto. `amount`
              // fica como está — soma dos ingressos, em reais, sem desconto —
              // porque é o que os relatórios leem; a baixa precisa do outro
              // número para conferir o que voltou pago.
              chargedAmountCents: totalCobradoEmCentavos(
                pedido.items,
                pedido.discountCents,
              ),
              // já somada no cobrado; à parte para as telas mostrarem
              serviceFeeCents: taxaEmCentavos,
              // De quem é este checkout. Sem os dois, o retorno da casa e a
              // reconciliação teriam que adivinhar a quem perguntar.
              provider: config.provider,
              configId: config.id,
              pixCode: result.pix?.code ?? null,
              pixExpiresAt: result.pix?.expiresAt ?? null,
            })),
          });

          // 3. Mudar os status dos pagamentos para WAITING
          await tx.payment.updateMany({
            where: {
              id: { in: unpaidPayments.map((p) => p.id) },
            },
            data: {
              status: PaymentStatus.WAITING,
              method: PaymentMethod.OTHER,
            },
          });
        },
        {
          timeout: 20000, // 20 segundos
          maxWait: 5000, // tempo máximo esperando conexão
        },
      );

      const recusa = await gravacao.then(
        () => null,
        (erro: unknown) => erro,
      );
      if (recusa) {
        /**
         * Clique duplo: os dois pedidos passaram juntos pela leitura, e o
         * outro gravou primeiro. O banco só aceita um checkout ativo por
         * pagamento (`payment_checkouts_um_ativo_por_pagamento`), então este
         * é recusado: a cobrança que ele abriu no gateway é desfeita, e a
         * pessoa recebe o link que ficou — e não um segundo, que pagaria em
         * dobro.
         */
        if ((recusa as { code?: string })?.code !== 'P2002') throw recusa;

        gateway
          .inactivateCheckout(result.checkoutId, context)
          .catch((err) =>
            this.logger.error(
              `Erro ao inativar o checkout repetido ${result.checkoutId}: ${
                err?.message ?? err
              }`,
            ),
          );
        const vencedor = await this.prisma.paymentCheckout.findFirst({
          where: {
            paymentId: { in: unpaidPayments.map((p) => p.id) },
            status: CheckoutStatus.ACTIVE,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (!vencedor) throw recusa;

        return { message: 'Checkout already exists', link: vencedor.link };
      }

      return {
        message: 'checkout created',
        link: linkPay,
      };
    } catch (error) {
      // só a mensagem: o objeto do erro carrega o corpo do gateway e os
      // argumentos do Prisma, com os dados de quem paga
      this.logger.error(
        `Falha ao criar o checkout: ${(error as Error)?.message}`,
      );
      throw error;
    }
  }

  /**
   * O que a tela do QR mostra: o código, a validade e o estado da cobrança.
   *
   * Só leitura do banco — a tela consulta isto a cada poucos segundos, e
   * perguntar ao gateway em cada consulta estouraria o limite de chamadas da
   * conta da igreja. Quem atualiza o estado é o aviso do gateway, a
   * reconciliação ou `conferirPix`.
   *
   * O recorte é o inscrito e o evento da rota: a referência de outra pessoa
   * responde 404, igual a uma que não existe.
   */
  async pixDoCheckout(eventId: string, userId: string, referenceId: string) {
    const checkout = await this.checkoutPix(eventId, userId, referenceId);
    const manual = ehPixEstatico(checkout.checkoutId);

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        name: true,
        // Pix estático: quem confirma é a organização, e o inscrito manda o
        // comprovante para os tesoureiros(as) do evento — sem nenhum, para os
        // admins dele. Só nome e celular, e só nesta tela, que já é recortada
        // ao pagamento do próprio inscrito
        // Quem paga não é contato de si mesmo: tesoureiro(a) inscrito no
        // próprio evento veria o próprio WhatsApp
        ...(manual && {
          treasurers: {
            where: { userId: { not: userId } },
            select: EQUIPE_DO_COMPROVANTE,
            orderBy: PRIMEIRO_DADO,
          },
          admins: {
            where: { userId: { not: userId } },
            select: EQUIPE_DO_COMPROVANTE,
            orderBy: PRIMEIRO_DADO,
          },
        }),
      },
    });

    // Sem tesoureiro com celular, os admins: tesoureiro cadastrado sem número
    // não pode deixar o inscrito sem ninguém a quem mandar
    const tesoureiros = contatosDoComprovante(event?.treasurers ?? []);
    const comprovantePara = tesoureiros.length
      ? tesoureiros
      : contatosDoComprovante(event?.admins ?? []);

    return {
      provider: checkout.provider,
      providerLabel: this.registry.descriptor(checkout.provider).label,
      eventName: event?.name ?? '',
      amountCents: checkout.chargedAmountCents,
      // quanto do valor é taxa de serviço (zero sem repasse)
      serviceFeeCents: checkout.serviceFeeCents,
      code: checkout.pixCode,
      expiresAt: checkout.pixExpiresAt,
      status: checkout.payment.status,
      // `false` quando um checkout novo tomou o lugar deste: o código antigo
      // ainda seria aceito pelo banco, e a tela precisa parar de oferecê-lo
      active: checkout.status === CheckoutStatus.ACTIVE,
      // Pix estático: nenhum gateway confirma, a baixa é manual
      manual,
      // para quem mandar o comprovante (vazio fora do Pix estático)
      comprovantePara,
      /**
       * Inscrição só com pagamento no Pix estático: o comprovante é anexado
       * aqui, e é ele que confirma a inscrição. `receiptSent` depois de
       * enviado (a tesouraria confere).
       */
      receiptRequired:
        manual &&
        !!checkout.payment.intentEventId &&
        STATUS_DO_COMPROVANTE.includes(checkout.payment.status),
      // só o da inscrição paga por comprovante, ainda em "ação necessária":
      // o comprovante que a tesouraria anexa pelo painel não muda a tela
      receiptSent:
        manual &&
        !checkout.payment.intentEventId &&
        checkout.payment.reviewRequired &&
        temComprovante(checkout.payment.payload),
      // pagou, mas a vaga ou o estoque acabou: estornado, ou a organização
      // devolve (ver `InscricaoPagaService.devolver`)
      notIncluded:
        !!checkout.payment.intentEventId &&
        (checkout.payment.status === PaymentStatus.REFUNDED ||
          (checkout.payment.status === PaymentStatus.PAID &&
            checkout.payment.reviewRequired)),
    };
  }

  /**
   * O comprovante do Pix estático na inscrição só com pagamento.
   *
   * Nenhum gateway sabe deste Pix, então é o comprovante que confirma: o
   * pagamento vira pago, a intenção vira inscrição (se ainda houver vaga) e
   * fica marcada para a tesouraria conferir — "pago – ação necessária".
   * A leitura do comprovante (`triarComprovante`) roda depois, fora da
   * resposta, e só ajuda a tesouraria a ordenar a conferência: não muda o
   * status de nada.
   */
  async enviarComprovante(
    eventId: string,
    userId: string,
    referenceId: string,
    arquivo?: Express.Multer.File,
  ) {
    const checkout = await this.checkoutPix(eventId, userId, referenceId);

    if (
      !ehPixEstatico(checkout.checkoutId) ||
      !checkout.payment.intentEventId
    ) {
      throw new BadRequestException('Este pagamento não recebe comprovante');
    }
    if (!STATUS_DO_COMPROVANTE.includes(checkout.payment.status)) {
      throw new BadRequestException('Este pagamento já foi recebido');
    }
    if (!arquivo) throw new BadRequestException('Anexe o comprovante');
    if (!ACCEPTED_RECEIPT_MIME_TYPES.includes(arquivo.mimetype)) {
      throw new BadRequestException(
        'O comprovante precisa ser PNG, JPG ou PDF',
      );
    }
    if (arquivo.size > TAMANHO_MAXIMO_DO_COMPROVANTE) {
      throw new BadRequestException('O comprovante pode ter até 10 MB');
    }

    // privado, como o da baixa manual: nome, banco e valor de quem pagou
    const caminho = `events/${eventId}/payments/receipt-${
      checkout.payment.id
    }-${Date.now()}`;
    await salvarNoBucket(caminho, arquivo.buffer, arquivo.mimetype);

    const doPedido = {
      checkouts: { some: { referenceId } },
      intentEventId: { not: null },
      status: { in: STATUS_DO_COMPROVANTE },
    };
    const pagamentos = await this.prisma.payment.findMany({
      where: doPedido,
      select: { id: true },
    });
    await this.prisma.$transaction([
      this.prisma.payment.updateMany({
        where: { ...doPedido, id: { in: pagamentos.map((p) => p.id) } },
        data: {
          status: PaymentStatus.PAID,
          method: PaymentMethod.PIX,
          // quem pagou declarou, com o comprovante: lançamento de fora
          receivedFrom: PaymentReceived.EXTERNAL,
          payload: {
            comprovanteFilePath: caminho,
            comprovanteFileType: arquivo.mimetype,
          },
        },
      }),
      this.prisma.paymentCheckout.updateMany({
        where: { referenceId },
        data: { status: CheckoutStatus.INACTIVE },
      }),
    ]);

    await this.inscricaoPaga.concluir(referenceId);

    // a leitura demora uns segundos e não decide nada: fora da resposta
    this.anotarTriagem(
      pagamentos.map((p) => p.id),
      arquivo,
      checkout,
    ).catch((erro) =>
      this.logger.error(
        `Triagem do comprovante de ${referenceId} falhou: ${erro?.message}`,
      ),
    );

    return this.pixDoCheckout(eventId, userId, referenceId);
  }

  /** O resultado da leitura do comprovante, no payload de cada pagamento */
  private async anotarTriagem(
    paymentIds: string[],
    arquivo: Express.Multer.File,
    checkout: {
      pixCode: string | null;
      chargedAmountCents: number | null;
      createdAt: Date;
    },
  ) {
    const triagem = await triarComprovante(arquivo.buffer, arquivo.mimetype, {
      valorEmCentavos: checkout.chargedAmountCents,
      geradoEm: checkout.createdAt,
      codigoPix: checkout.pixCode,
      // o mesmo código de transação em outro pagamento: comprovante reaproveitado
      jaUsado: async (e2e) =>
        (await this.prisma.payment.count({
          where: {
            id: { notIn: paymentIds },
            payload: { path: ['triagem', 'e2e'], equals: e2e },
          },
        })) > 0,
    });

    for (const id of paymentIds) {
      const atual = await this.prisma.payment.findUnique({
        where: { id },
        select: { payload: true },
      });
      await this.prisma.payment.update({
        where: { id },
        data: {
          payload: {
            ...((atual?.payload as Record<string, unknown>) ?? {}),
            triagem,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }
  }

  /**
   * "Já paguei": pergunta ao gateway agora, em vez de esperar o aviso dele.
   *
   * É o que resolve o caso do aviso que não chega (endereço não cadastrado no
   * painel, sandbox) com o inscrito olhando para a tela. A baixa passa por
   * `updatePaymentWebhook`, o mesmo caminho do aviso — então a conferência de
   * valor e o recorte por gateway valem aqui também.
   *
   * Uma pergunta ao gateway por cobrança a cada `INTERVALO_DA_CONFERENCIA`.
   * Cada clique custa duas ou três chamadas na conta da igreja, e a conta tem
   * limite: alguém insistindo no botão faria o PayPal recusar (429) as
   * chamadas da igreja inteira — inclusive as baixas de quem já pagou. Dentro
   * do intervalo, a resposta é o que está no banco.
   */
  async conferirPix(eventId: string, userId: string, referenceId: string) {
    const checkout = await this.checkoutPix(eventId, userId, referenceId);

    await this.perguntarAoGateway(eventId, { ...checkout, referenceId });

    return this.pixDoCheckout(eventId, userId, referenceId);
  }

  /**
   * Pergunta ao gateway se a cobrança foi paga e aplica pelo caminho do aviso.
   * No máximo uma pergunta por cobrança a cada `intervalo` (ver
   * `conferirPix`).
   */
  private async perguntarAoGateway(
    eventId: string,
    checkout: {
      referenceId: string;
      checkoutId: string;
      configId: string | null;
      provider: PaymentProvider;
      payment: { status: PaymentStatus };
    },
    intervalo = INTERVALO_DA_CONFERENCIA,
  ) {
    const agora = Date.now();
    const ultima = ultimaConferenciaDoPix.get(checkout.referenceId) ?? 0;
    const podePerguntar = agora - ultima >= intervalo;

    if (podePerguntar && checkout.payment.status !== PaymentStatus.PAID) {
      ultimaConferenciaDoPix.set(checkout.referenceId, agora);
      // ponytail: memória do processo; com mais de uma instância do backend o
      // intervalo vale por instância — mover para o banco ou Redis aí
      if (ultimaConferenciaDoPix.size > 5000) ultimaConferenciaDoPix.clear();

      const event = await this.prisma.event.findUnique({
        where: { id: eventId },
        select: { churchId: true },
      });
      if (!event) throw new NotFoundException('Event not found');

      const resolvido = await this.casaDoCheckout(checkout, event.churchId);

      try {
        const charges = await resolvido.gateway.listCharges(
          checkout.referenceId,
          resolvido.context,
          checkout.checkoutId,
        );
        // nada cobrado ainda (o checkout hospedado do PagBank responde lista
        // vazia antes do pagamento): o `reduce` sem valor inicial estouraria
        if (!charges.length) return;
        const recente = charges.reduce((atual, item) =>
          item.createdAt > atual.createdAt ? item : atual,
        );

        // "aguardando" não é novidade: gravar seria só carimbar a cobrança
        if (recente.status !== PaymentStatus.WAITING) {
          await this.updatePaymentWebhook(
            checkout.referenceId,
            recente.status,
            recente.method,
            recente.payload,
            {
              provider: resolvido.config.provider,
              configId: resolvido.config.id,
              churchId: resolvido.config.churchId,
            },
            recente.paidAmountCents,
          );
        }
      } catch (error) {
        // o gateway não conhece (mais) o pedido: nada a aplicar, a tela segue
        // com o que está no banco
        if (!(error instanceof GatewayResourceNotFoundError)) throw error;
      }
    }
  }

  /**
   * Inscrição só com pagamento, checkout aberto em outra aba: a tela da
   * inscrição espera aqui até o pagamento se resolver. Pergunta ao gateway
   * (o aviso dele pode não chegar, como em desenvolvimento) e diz em que pé
   * está: aguardando, recusado (a pessoa ainda pode tentar outro cartão na
   * aba do pagamento), confirmado, não coube (estornado ou a devolver) ou
   * cancelado.
   */
  async acompanharPagamento(
    eventId: string,
    userId: string,
    paymentId: string,
  ) {
    const ler = () =>
      this.prisma.payment.findFirst({
        where: {
          id: paymentId,
          userId,
          OR: [{ eventId }, { intentEventId: eventId }],
        },
        select: {
          status: true,
          intentEventId: true,
          reviewRequired: true,
          checkouts: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      });

    const antes = await ler();
    if (!antes) throw new NotFoundException('Pagamento não encontrado');

    const checkout = antes.checkouts[0];
    if (
      checkout &&
      antes.intentEventId &&
      AINDA_EM_ABERTO.includes(antes.status)
    ) {
      // gateway fora do ar, limite de chamadas (429), integração removida: a
      // tela segue com o que o banco sabe, e a próxima consulta tenta de novo
      try {
        await this.perguntarAoGateway(
          eventId,
          { ...checkout, payment: { status: antes.status } },
          INTERVALO_DO_ACOMPANHAMENTO,
        );
      } catch (erro) {
        this.logger.warn(
          `Acompanhamento de ${
            checkout.referenceId
          }: o gateway não respondeu (${(erro as Error)?.message})`,
        );
      }
    }
    // pago e ainda intenção: a conclusão caiu no meio (erro passageiro).
    // Sem isto a tela esperaria a rotina de `retomarParadas`, de até 15 min;
    // `concluir` é idempotente e seguro em paralelo com o aviso e o cron
    if (
      checkout &&
      antes.intentEventId &&
      antes.status === PaymentStatus.PAID &&
      !antes.reviewRequired
    ) {
      await this.inscricaoPaga.concluir(checkout.referenceId);
    }

    const agora = (await ler()) ?? antes;
    const naoCoube =
      !!agora.intentEventId &&
      (agora.status === PaymentStatus.REFUNDED ||
        (agora.status === PaymentStatus.PAID && agora.reviewRequired));

    return {
      state: naoCoube
        ? 'NOT_INCLUDED'
        : agora.status === PaymentStatus.PAID && !agora.intentEventId
        ? 'CONFIRMED'
        : agora.status === PaymentStatus.CANCELED
        ? 'CANCELED'
        : agora.status === PaymentStatus.DECLINED
        ? 'DECLINED'
        : 'WAITING',
      refunded: agora.status === PaymentStatus.REFUNDED,
    };
  }

  private async checkoutPix(
    eventId: string,
    userId: string,
    referenceId: string,
  ) {
    const checkout = await this.prisma.paymentCheckout.findFirst({
      where: {
        referenceId,
        pixCode: { not: null },
        // a intenção (inscrição só com pagamento) ainda não tem evento
        payment: { userId, OR: [{ eventId }, { intentEventId: eventId }] },
      },
      include: {
        payment: {
          select: {
            id: true,
            status: true,
            intentEventId: true,
            reviewRequired: true,
            payload: true,
          },
        },
      },
    });

    if (!checkout) throw new NotFoundException('Pagamento Pix não encontrado');

    return checkout;
  }

  /**
   * Recorte do retorno: a casa que se autenticou só mexe no que é dela.
   *
   * A referência é um uuid nosso e não se adivinha, mas isto não custa nada e
   * fecha o caso em que ela é conhecida: uma notificação autenticada pela
   * credencial de uma igreja não dá baixa em cobrança de outra.
   *
   * O ramo de `configId: null` é o histórico — checkouts anteriores à coluna,
   * todos do PagBank.
   */
  private filtroDaCasa(escopo?: EscopoDaCasa) {
    if (!escopo) return {};

    return {
      OR: [
        { configId: escopo.configId },
        /**
         * Checkout anterior à coluna `configId` — todos do PagBank. Aqui não
         * há credencial gravada para comparar, então o recorte tem que vir da
         * igreja dona do evento.
         *
         * Sem ela, a casa bastava: um admin que configura o PagBank da sua
         * igreja tem token e segredo de URL, e com eles assinaria um "pago"
         * para a referência antiga de qualquer outra igreja. O uuid da
         * referência não sai em resposta nenhuma e é o que segurava isso — mas
         * segredo por obscuridade não é recorte.
         */
        {
          configId: null,
          provider: escopo.provider,
          payment: {
            eventUserRole: {
              eventOnUsers: { event: { churchId: escopo.churchId } },
            },
          },
        },
      ],
    };
  }

  /**
   * O comprovante de um pagamento, lido do bucket pela API. Quem pode ver já
   * foi conferido na rota (tesouraria, admin e tesoureiro ou admin do evento,
   * pela igreja do evento do pagamento).
   *
   * O caminho vem de `comprovanteFilePath`. Os comprovantes de antes de
   * 30/11/2026 só têm a url pública: o caminho sai dela, e só se for de
   * comprovante — o payload não escolhe que arquivo do bucket ler.
   */
  async comprovante(paymentId: string) {
    const pagamento = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: { payload: true },
    });
    const payload = (pagamento?.payload ?? {}) as Record<string, any>;
    const caminho: string | undefined =
      payload.comprovanteFilePath ??
      caminhoDaUrlDoBucket(payload.comprovanteFileUrl);

    if (!caminho || !/^events\/[^/]+\/payments\/receipt-/.test(caminho)) {
      throw new NotFoundException('Comprovante não encontrado');
    }

    return {
      conteudo: await baixarDoBucket(caminho),
      contentType:
        (payload.comprovanteFileType as string) || 'application/octet-stream',
    };
  }

  async updatePaymentWebhook(
    referenceId: string,
    status: PaymentStatus,
    method: PaymentMethod,
    payload: any,
    escopo?: EscopoDaCasa,
    pagoEmCentavos?: number | null,
  ) {
    try {
      if (
        status === PaymentStatus.REFUNDED &&
        (await this.estornarPago(referenceId, escopo))
      ) {
        return { message: 'Webhook de pagamento atualizado com sucesso' };
      }

      let temIntencao = false;
      await this.prisma.$transaction(
        async (tx) => {
          const paymentCheckout = await tx.paymentCheckout.findMany({
            where: { referenceId, ...this.filtroDaCasa(escopo) },
            include: { payment: true },
          });
          if (!paymentCheckout || paymentCheckout.length === 0) {
            throw new NotFoundException('Payment not found');
          }
          // antes da idempotência: o reenvio do "pago" também conclui a
          // intenção que tenha ficado no meio
          temIntencao = paymentCheckout.some((pc) => pc.payment.intentEventId);
          if (paymentCheckout[0].payment.status === PaymentStatus.PAID) {
            return; // idempotência
          }

          // "Pago" só vale se o valor bate com o que foi cobrado — e com o
          // que a cobrança deve hoje, que pode ter subido depois do link
          const statusConferido = conferirValorPago(
            status,
            pagoEmCentavos,
            paymentCheckout[0].chargedAmountCents,
            referenceId,
            await devidoHojeDoCheckout(
              tx,
              referenceId,
              paymentCheckout[0].provider,
            ),
          );

          // inscrição só com pagamento: a tentativa trocada por uma nova só
          // volta se foi paga; outro aviso não a ressuscita. A estornada por
          // não caber é final: um "pago" atrasado a devolveria a PAID e
          // `concluir` estornaria de novo
          if (
            temIntencao &&
            (paymentCheckout[0].payment.status === PaymentStatus.REFUNDED ||
              (paymentCheckout[0].payment.status === PaymentStatus.CANCELED &&
                statusConferido !== PaymentStatus.PAID))
          ) {
            return;
          }

          // marcar como recebido
          //
          // `tx`, e não `this.prisma`: com o cliente de fora, estas duas
          // escritas rodavam soltas, cada uma se confirmando por conta
          // própria. A leitura acima continuava valendo dentro da transação e
          // as escritas, fora — então o `return` de idempotência protegia
          // contra reenvio, mas nada protegia contra falha no meio: um erro
          // entre uma e outra deixava o pagamento marcado como pago com o
          // checkout ainda ativo, e o próximo clique em "pagar" reabria a
          // cobrança de quem já tinha pagado.
          await tx.payment.updateMany({
            where: { id: { in: paymentCheckout.map((pc) => pc.payment.id) } },
            data: {
              method,
              status: statusConferido,
              payload,
              // é aqui que a cobrança ganha origem: o dado veio do gateway, e
              // a partir de agora quem manda no status é ele, não a tela
              receivedFrom: PaymentReceived.SYSTEM,
              // o gateway do checkout que respondeu, para a auditoria
              provider: paymentCheckout[0].provider,
            },
          });
          /**
           * O checkout fecha quando o dinheiro entra — e só então.
           *
           * Antes fechava em qualquer notificação, o que era inofensivo
           * enquanto só o retorno de "pago" chegava aqui. Com o aviso de
           * pedido criado também sendo aplicado, fechar nele derrubava o
           * checkout de um Pix que ainda nem tinha sido pago: o próximo
           * clique em "pagar" abriria uma segunda cobrança para a mesma
           * inscrição, e quem pagasse as duas pagaria duas vezes.
           *
           * O retorno de "pago" continua achando a cobrança pelo
           * `referenceId`, esteja o checkout ativo ou não.
           */
          if (statusConferido === PaymentStatus.PAID) {
            await tx.paymentCheckout.updateMany({
              where: { referenceId, ...this.filtroDaCasa(escopo) },
              data: { status: CheckoutStatus.INACTIVE },
            });
          }
        },
        {
          timeout: 20000, // 20 segundos
          maxWait: 10000, // tempo máximo esperando conexão
        },
      );
      // inscrição só com pagamento: o dinheiro entrou, a intenção vira
      // inscrição (ou estorno)
      if (temIntencao && status === PaymentStatus.PAID) {
        await this.inscricaoPaga.concluir(referenceId);
      }
      return { message: 'Webhook de pagamento atualizado com sucesso' };
    } catch (error) {
      this.logger.error(
        `Erro ao atualizar webhook de pagamento: ${(error as Error)?.message}`,
      );
    }
  }
  /**
   * Estorno ou contestação de um pagamento já pago. Antes o retorno parava no
   * "já está pago" e a inscrição seguia paga com o dinheiro devolvido.
   *
   * O aviso sozinho não basta para desfazer uma baixa: o estado é conferido
   * no gateway que criou o checkout, com a credencial da igreja. Devolve se a
   * cobrança era paga (e então o resto do retorno não tem o que fazer).
   */
  private async estornarPago(
    referenceId: string,
    escopo?: EscopoDaCasa,
  ): Promise<boolean> {
    const checkouts = await this.prisma.paymentCheckout.findMany({
      where: { referenceId, ...this.filtroDaCasa(escopo) },
      include: { payment: { select: { status: true, eventId: true } } },
    });
    const checkout = checkouts[0];
    if (!checkout || checkout.payment.status !== PaymentStatus.PAID) {
      return false;
    }

    const evento = await this.prisma.event.findUnique({
      where: { id: checkout.payment.eventId ?? '' },
      select: { churchId: true },
    });
    const casa = await this.casaDoCheckout(checkout, evento?.churchId ?? '');
    const charges = await casa.gateway.listCharges(
      referenceId,
      casa.context,
      checkout.checkoutId,
    );
    const maisRecente = charges.length
      ? charges.reduce((atual, item) =>
          item.createdAt > atual.createdAt ? item : atual,
        )
      : null;

    if (maisRecente?.status !== PaymentStatus.REFUNDED) {
      this.logger.warn(
        `Aviso de estorno para ${referenceId} sem estorno no gateway (${
          maisRecente?.status ?? 'sem cobrança'
        }); mantido como pago.`,
      );
      return true;
    }

    await this.prisma.payment.updateMany({
      where: {
        id: { in: checkouts.map((c) => c.paymentId) },
        status: PaymentStatus.PAID,
      },
      data: {
        status: PaymentStatus.REFUNDED,
        payload: maisRecente.payload as Prisma.InputJsonValue,
        provider: checkout.provider,
      },
    });
    return true;
  }

  async updatePaymentCheckoutWebhook(
    checkoutId: string,
    status: CheckoutStatus,
    escopo?: EscopoDaCasa,
  ) {
    try {
      await this.prisma.$transaction(async (tx) => {
        const paymentCheckout = await tx.paymentCheckout.findMany({
          where: { checkoutId, ...this.filtroDaCasa(escopo) },
        });
        if (!paymentCheckout || paymentCheckout.length === 0) {
          throw new NotFoundException('Payment checkout not found');
        }
        await tx.paymentCheckout.updateMany({
          where: { checkoutId, ...this.filtroDaCasa(escopo) },
          data: { status },
        });
      });
      return { message: 'Webhook de checkout atualizado com sucesso' };
    } catch (error) {
      this.logger.error(
        `Erro ao atualizar webhook de checkout: ${(error as Error)?.message}`,
      );
    }
  }

  /**
   * @param paymentId vem do caminho da rota, nunca do corpo — ver o DTO.
   */
  async updatePaymentStatus(
    paymentId: string,
    payload: UpdatePaymentStatusDto,
    /** quem deu baixa: assina o termo do pagamento em dinheiro */
    operadorId?: string,
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        eventUserRole: {
          include: {
            eventOnUsers: {
              include: { event: { select: { id: true, name: true } } },
            },
            // o preço do ingresso: o desconto muda o valor devido
            role: { select: { price: true } },
          },
        },
        productItems: { select: { unitPrice: true, quantity: true } },
      },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found');
    }
    if (
      payment.status === PaymentStatus.PAID &&
      payload.status !== PaymentStatus.REFUNDED
    ) {
      throw new BadRequestException(
        'Não é possível alterar um pagamento já pago, exceto para reembolso',
      );
    }
    // compra avulsa de produto não tem inscrição: o evento vem do pagamento
    const eventId =
      payment.eventUserRole?.eventOnUsers?.event?.id ?? payment.eventId;
    let caminho: string | undefined;
    let fileType: string | undefined;
    if (payload.receiptFile) {
      // O front filtra, mas o `accept` do input não é garantia nenhuma — já
      // chegou aqui .txt de drag-and-drop do app Fotos, que virou comprovante
      // "enviado" e não abre em lugar nenhum.
      if (!ACCEPTED_RECEIPT_MIME_TYPES.includes(payload.receiptFile.mimetype)) {
        throw new BadRequestException(
          'O comprovante precisa ser PNG, JPG ou PDF',
        );
      }
      fileType = payload.receiptFile.mimetype;
      // Arquivo privado, sem URL pública: o comprovante tem nome, banco e
      // valor de quem pagou. Quem lê é a API (`comprovante`), depois de
      // conferir quem pede — como o currículo. Até 30/11/2026 ia por
      // `uploadImageFirebase`, com link aberto a qualquer pessoa.
      caminho = `events/${eventId}/payments/receipt-${paymentId}-${Date.now()}`;
      await salvarNoBucket(caminho, payload.receiptFile.buffer, fileType);
    } else if (
      operadorId &&
      payload.method === PaymentMethod.CASH &&
      payload.status === PaymentStatus.PAID &&
      ehLancamentoManual(payment.status, payload.status) &&
      !temComprovante(payment.payload)
    ) {
      /**
       * Dinheiro não tem comprovante: no lugar do arquivo vai o termo de quem
       * recebeu em mãos, com os dados dele e a responsabilidade pelo valor.
       */
      fileType = 'application/pdf';
      caminho = `events/${eventId}/payments/receipt-${paymentId}-${Date.now()}`;
      await salvarNoBucket(
        caminho,
        await this.termoEmDinheiro(payment, eventId, operadorId),
        fileType,
      );
    }

    // tirar do cancelado ou do estornado devolve os produtos à compra: a
    // conferência do estoque e o status novo vão juntos, como no checkout
    await emTransacaoSerializavel(this.prisma, async (tx) => {
      if (!STATUS_QUE_LIBERAM_ESTOQUE.includes(payload.status)) {
        const { reativados, recusa } = await reativarCompras(tx, [paymentId]);
        if (recusa && !reativados.length) {
          throw new BadRequestException(recusa);
        }
      }

      await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: payload.status,
          method: payload.method,
          // só quando a mão de alguém trouxe o dinheiro; ver `ehLancamentoManual`
          ...(ehLancamentoManual(payment.status, payload.status) && {
            receivedFrom: PaymentReceived.EXTERNAL,
            // o dinheiro veio pela mão de alguém, não pelo gateway que tinha
            // respondido antes (uma recusa, um Pix expirado): sem limpar, a
            // auditoria atribuiria ao PayPal um pagamento recebido em mãos
            provider: null,
          }),
          // desconto é da inscrição; compra avulsa de produto não tem onde
          // guardar, e o update aninhado estouraria sem a relação
          // Ausente é "não mexi"; zero é "sem desconto" e grava nulo. Antes só
          // um id gravava, e escolher "Nenhum" não tirava o desconto.
          ...(payload.discountPercent !== undefined &&
            payment.eventUserRole && {
              eventUserRole: {
                update: { discountPercent: payload.discountPercent || null },
              },
              /**
               * O valor acompanha o desconto. Antes só a cobrança o aplicava
               * (`centavosACobrar`): o painel, os cards, o dashboard e a
               * tesouraria liam o `amount` cheio, e dar desconto não mudava
               * número nenhum na tela.
               */
              amount: valorDoIngresso(
                payment.eventUserRole.role.price,
                payment.productItems,
                payload.discountPercent,
              ),
            }),
          payload: {
            ...(typeof payment.payload === 'object' && payment.payload !== null
              ? payment.payload
              : {}),
            // Só sobrescreve quando veio arquivo novo: `comprovanteFileUrl:
            // undefined` some na serialização do Json e apagaria o comprovante
            // já enviado em qualquer edição posterior (o reembolso, por ex.).
            // o tipo fica salvo para o front saber renderizar sem chutar: a url
            // gerada no upload não tem extensão
            // o caminho substitui a url pública antiga, que deixa de existir
            ...(caminho && {
              comprovanteFilePath: caminho,
              comprovanteFileUrl: undefined,
              comprovanteFileType: fileType,
            }),
          },
        },
      });
    });
    // ivalidar os checkouts que contem esse pagamento em todos os pagamentos relacionados
    await this.prisma.$transaction(async (tx) => {
      const activeCheckouts = await tx.paymentCheckout.findMany({
        where: {
          paymentId: paymentId,
          status: CheckoutStatus.ACTIVE,
        },
      });

      const checkoutIdsToInvalidate = [
        ...new Set(activeCheckouts.map((c) => c.checkoutId)),
      ];

      if (checkoutIdsToInvalidate.length > 0) {
        await tx.paymentCheckout.updateMany({
          where: {
            checkoutId: { in: checkoutIdsToInvalidate },
            status: CheckoutStatus.ACTIVE,
          },
          data: { status: CheckoutStatus.INACTIVE },
        });
      }
    });

    // await this.prisma.paymentCheckout.updateMany({
    //   where: {
    //     paymentId: paymentId,
    //     status: CheckoutStatus.ACTIVE,
    //   },
    //   data: { status: CheckoutStatus.INACTIVE },
    // });
  }

  /** O termo de recebimento em dinheiro desta baixa (`termoDeRecebimento`) */
  private async termoEmDinheiro(
    payment: { id: string; amount: number; userId: string | null },
    eventId: string | null,
    operadorId: string,
  ) {
    const pessoa = { fullName: true, cpf: true, email: true, cellphone: true };
    const [pagador, recebedor, evento] = await Promise.all([
      payment.userId
        ? this.prisma.user.findUnique({
            where: { id: payment.userId },
            select: pessoa,
          })
        : null,
      this.prisma.user.findUnique({
        where: { id: operadorId },
        select: pessoa,
      }),
      eventId
        ? this.prisma.event.findUnique({
            where: { id: eventId },
            select: { name: true },
          })
        : null,
    ]);
    if (!recebedor) {
      throw new NotFoundException('Usuário da baixa não encontrado');
    }

    return termoDeRecebimento({
      pagamentoId: payment.id,
      valor: payment.amount,
      evento: evento?.name ?? 'não informado',
      pagador: {
        nome: pagador?.fullName ?? 'não informado',
        cpf: pagador?.cpf,
      },
      recebedor: {
        nome: recebedor.fullName,
        cpf: recebedor.cpf,
        email: recebedor.email,
        celular: recebedor.cellphone,
      },
      em: new Date(),
    });
  }

  /**
   * A trilha do dinheiro do evento: quem mexeu, no quê e vindo de onde.
   *
   * Vem de `payment_logs`, e não de `logs`: lá cada mudança é um retrato em
   * JSON de uma tabela: aqui a linha já traz valor, status e origem, que é o
   * que se lê para entender por que uma cobrança está como está.
   *
   * Os nomes são resolvidos numa consulta só para a página inteira. O da
   * pessoa vem do cadastro atual; quando o cadastro sumiu, a linha continua
   * valendo pelo valor e pelo status — o histórico do dinheiro não depende de
   * o inscrito ainda existir.
   */
  async findPaymentLogs(eventId: string, query: ListPaymentLogsDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;

    const where: Prisma.PaymentLogWhereInput = {
      eventId,
      ...(query.paymentId && { paymentId: query.paymentId }),
      ...(query.userId && { userId: query.userId }),
      ...(query.source && { source: query.source }),
      ...((query.from || query.to) && {
        createdAt: {
          ...(query.from && { gte: new Date(query.from) }),
          ...(query.to && { lte: new Date(query.to) }),
        },
      }),
    };

    const [linhas, total] = await Promise.all([
      this.prisma.paymentLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.paymentLog.count({ where }),
    ]);

    const pessoas = await this.nomesDasPessoas(linhas);

    return {
      items: linhas.map((linha) => ({
        ...linha,
        /** quem deve; nulo quando a linha não é sobre uma pessoa */
        userName: linha.userId ? pessoas.get(linha.userId) ?? null : null,
        /** quem executou; nulo no cron e no retorno do gateway */
        actorName: linha.actorId ? pessoas.get(linha.actorId) ?? null : null,
      })),
      total,
      page,
      limit,
    };
  }

  /** Uma consulta para a página inteira: quem deve e quem executou, juntos */
  private async nomesDasPessoas(
    linhas: { userId: string | null; actorId: string | null }[],
  ) {
    const ids = new Set<string>();
    linhas.forEach((linha) => {
      if (linha.userId) ids.add(linha.userId);
      if (linha.actorId) ids.add(linha.actorId);
    });

    if (ids.size === 0) return new Map<string, string>();

    const pessoas = await this.prisma.user.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, fullName: true },
    });

    return new Map(pessoas.map((p) => [p.id, p.fullName.trim()]));
  }

  /**
   * Uma linha por pagamento: cada inscrição (com os produtos que foram junto)
   * e cada compra avulsa de produto.
   *
   * `purchaseType` diz qual é qual. A compra avulsa não tem grupo nem regra,
   * e é por ele que o painel a separa numa aba própria.
   */
  async findPaymentsByEvent(eventId?: string, userId?: string) {
    const [inscricoes, comprasAvulsas] = await Promise.all([
      this.prisma.eventOnUsers.findMany({
        where: {
          ...(eventId && { eventId }),
          ...(userId && { userId }),
        },
        include: {
          rolesRegistration: {
            select: {
              discountPercent: true,
              payment: {
                include: {
                  // quem compra o quê: é por aqui que a organização separa
                  // as camisas de cada um na entrega
                  productItems: { select: SELECT_ITEM_DE_PRODUTO },
                },
              },
              role: {
                select: {
                  groupId: true,
                  description: true,
                  price: true,
                  group: { select: { name: true } },
                },
              },
            },
          },

          user: {
            select: SELECT_PESSOA_DO_PAGAMENTO,
          }, // se não tiver eventid, traz os dados do evento tb
          event: eventId
            ? false
            : {
                select: {
                  id: true,
                  name: true,
                  data: true,
                },
              },
        },
      }),
      this.prisma.payment.findMany({
        where: {
          ...(eventId && { eventId }),
          ...(userId && { userId }),
          roleRegistrationId: null,
          // compra avulsa de produto, ou diferença de troca de ingresso
          OR: [
            { productItems: { some: {} } },
            { differenceOfId: { not: null } },
          ],
        },
        include: {
          productItems: { select: SELECT_ITEM_DE_PRODUTO },
          differenceOf: { select: { eventUserRole: { select: SELECT_REGRA } } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const linhasDeInscricao = inscricoes.flatMap((eou) =>
      eou.rolesRegistration
        .filter((rr) => rr.payment) // evita null
        .map((rr) => ({
          ...eou.user,
          ...rr.payment, // cada pagamento vira um item separado
          purchaseType: 'REGISTRATION' as const,
          groupId: rr.role?.groupId,
          groupName: rr.role?.group?.name,
          roleName: rr.role?.description,
          discountPercent: rr.discountPercent,
          // o preço cheio do ingresso: o painel mostra quanto o desconto tirou
          rolePrice: rr.role?.price,
        })),
    );

    if (!comprasAvulsas.length) return this.comQuemDeuBaixa(linhasDeInscricao);

    // o pagamento guarda só o id da pessoa: os dados dela vêm numa consulta
    // só, para a página inteira
    const pessoas = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(comprasAvulsas.map((p) => p.userId!))] } },
      select: SELECT_PESSOA_DO_PAGAMENTO,
    });
    const pessoaPorId = new Map(pessoas.map((pessoa) => [pessoa.id, pessoa]));

    const linhasAvulsas = comprasAvulsas.map(({ differenceOf, ...compra }) => {
      // a diferença fica no grupo do ingresso de que ela é diferença
      const regra = differenceOf?.eventUserRole?.role;
      return {
        ...pessoaPorId.get(compra.userId!),
        ...compra,
        purchaseType: compra.differenceOfId
          ? ('DIFFERENCE' as const)
          : ('PRODUCTS' as const),
        ...(regra && {
          groupId: regra.groupId,
          groupName: regra.group?.name,
          roleName: regra.description,
        }),
      };
    });

    return this.comQuemDeuBaixa([...linhasDeInscricao, ...linhasAvulsas]);
  }

  /**
   * Quem marcou como pago, nas baixas manuais.
   *
   * Sai de `payment_logs`, que já grava quem fez cada mudança no dinheiro, e
   * não de uma coluna nova. A linha que conta é a da passagem para pago
   * (`statusBefore` diferente de pago): depois disso o pagamento ainda muda —
   * a entrega dos produtos, por exemplo — e essa escrita também leva
   * `statusAfter: PAID`, com outra pessoa no `actorId`.
   *
   * Baixa feita antes de existir o `payment_logs` fica sem nome: `paidBy` nulo.
   */
  private async comQuemDeuBaixa<
    T extends {
      id?: string;
      status?: PaymentStatus;
      receivedFrom?: PaymentReceived;
    },
  >(linhas: T[]) {
    const manuais = linhas
      .filter(
        (l) =>
          l.id &&
          l.status === PaymentStatus.PAID &&
          l.receivedFrom === PaymentReceived.EXTERNAL,
      )
      .map((l) => l.id!);

    const baixas = manuais.length
      ? await this.prisma.paymentLog.findMany({
          where: {
            paymentId: { in: manuais },
            model: 'Payment',
            statusAfter: PaymentStatus.PAID,
            OR: [
              { statusBefore: null },
              { statusBefore: { not: PaymentStatus.PAID } },
            ],
            actorId: { not: null },
          },
          orderBy: { createdAt: 'desc' },
          select: { paymentId: true, actorId: true, createdAt: true },
        })
      : [];

    // a mais recente de cada pagamento (a lista vem da mais nova para a mais velha)
    const porPagamento = new Map<string, (typeof baixas)[number]>();
    for (const baixa of baixas) {
      if (!porPagamento.has(baixa.paymentId!)) {
        porPagamento.set(baixa.paymentId!, baixa);
      }
    }

    const atores = porPagamento.size
      ? await this.prisma.user.findMany({
          where: {
            id: {
              in: [
                ...new Set([...porPagamento.values()].map((b) => b.actorId!)),
              ],
            },
          },
          select: { id: true, fullName: true },
        })
      : [];
    const nomePorId = new Map(atores.map((a) => [a.id, a.fullName]));

    return linhas.map((linha) => {
      const baixa = linha.id ? porPagamento.get(linha.id) : undefined;

      return {
        ...linha,
        ...('payload' in linha && {
          payload: payloadParaATela((linha as { payload?: unknown }).payload),
        }),
        paidBy: baixa
          ? {
              id: baixa.actorId!,
              // administrador removido depois: o registro continua, sem nome
              fullName: nomePorId.get(baixa.actorId!) ?? null,
              at: baixa.createdAt,
            }
          : null,
      };
    });
  }

  async findPaymentsByUser(userId: string, eventId?: string) {
    return this.prisma.payment.findMany({
      where: {
        userId,
        ...(eventId && { eventId }),
        // a intenção (inscrição só com pagamento) ainda não é do evento
        intentEventId: null,
      },
      include: {
        checkouts: true,
        eventUserRole: {
          include: {
            role: true,
            eventOnUsers: {
              include: {
                event: true,
              },
            },
          },
        },
      },
    });
  }

  async refundPayment(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    if (payment.status !== PaymentStatus.PAID) {
      throw new BadRequestException('Only PAID payments can be refunded');
    }

    return this.prisma.payment.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.REFUNDED,
        // o estorno manual da inscrição paga que não coube: feito, sai da fila
        reviewRequired: false,
      },
    });
  }
  /**
   * Registra (ou desfaz) a entrega dos produtos de uma compra.
   *
   * A entrega é da compra inteira: quem leva duas camisas paga uma vez e
   * recebe as duas de uma vez.
   *
   * Só compra paga pode ser entregue — entregar antes de receber é justamente
   * o que o controle existe para impedir. Desfazer, ao contrário, vale em
   * qualquer status: é a correção de um registro errado, e quando um pagamento
   * é estornado a entrega precisa poder voltar atrás.
   */
  async updateProductsDelivery(
    paymentId: string,
    delivered: boolean,
    adminId?: string,
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        status: true,
        _count: { select: { productItems: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Pagamento não encontrado');
    }

    if (payment._count.productItems === 0) {
      throw new BadRequestException(
        'Esta compra não tem produtos para entregar',
      );
    }

    if (delivered && payment.status !== PaymentStatus.PAID) {
      throw new BadRequestException(
        'Só dá para registrar a entrega depois que o pagamento estiver pago',
      );
    }

    return this.prisma.payment.update({
      where: { id: paymentId },
      data: {
        productsDeliveredAt: delivered ? new Date() : null,
        productsDeliveredById: delivered ? adminId ?? null : null,
      },
      select: {
        id: true,
        productsDeliveredAt: true,
        productsDeliveredById: true,
      },
    });
  }

  /**
   * @param requesterId quem pediu o extrato. O admin de uma igreja não pode
   * ver o que a pessoa deve nas outras: sem este recorte bastava o id de um
   * inscrito para ler a vida financeira dele no sistema inteiro.
   */
  async findUserEventsWithRoles(userId: string, requesterId?: string) {
    const requester = requesterId
      ? await this.prisma.user.findUnique({
          where: { id: requesterId },
          select: SELECT_TENANT,
        })
      : null;

    // a própria pessoa vê tudo o que é dela; o painel vê só as igrejas dele
    const churchIds =
      requesterId === userId || isSuperAdmin(requester)
        ? null
        : // as igrejas do perfil e as dos eventos de que é admin
          [
            ...(tenantChurchIds(requester) ?? []),
            ...(
              await alcanceDoAdminDeEvento(this.prisma, requesterId as string)
            ).churchIds,
          ];

    /**
     * Com a loja pública, dá para comprar sem estar inscrito — e a compra
     * precisa aparecer aqui, senão a pessoa não teria por onde pagá-la. O
     * pagamento não tem relação com o evento no schema, por isso os ids vêm
     * numa consulta à parte.
     */
    const eventosComCompraAvulsa = (
      await this.prisma.payment.findMany({
        where: { userId, roleRegistrationId: null, productItems: { some: {} } },
        select: { eventId: true },
        distinct: ['eventId'],
      })
    )
      .map((pagamento) => pagamento.eventId)
      .filter((id): id is string => !!id);

    const events = await this.prisma.event.findMany({
      where: {
        ...(churchIds ? { churchId: { in: churchIds } } : {}),
        OR: [
          {
            users: {
              some: {
                userId,
                rolesRegistration: { some: {} },
              },
            },
          },
          {
            waitlist: {
              some: {
                userId,
                roleRegistrationId: { not: null },
              },
            },
          },
          ...(eventosComCompraAvulsa.length
            ? [{ id: { in: eventosComCompraAvulsa } }]
            : []),
        ],
      },
      select: {
        id: true,
        name: true,
        data: true,
        // O módulo da igreja dona do evento: é ele que decide se a tela mostra
        // ou esconde tudo que fala de pagamento neste cartão. Sem vir daqui, a
        // tela teria que perguntar igreja por igreja para montar a lista.
        church: { select: SELECT_MODULOS },
        churchId: true,
        // o certificado de participação: ligado, e a pessoa fez check-in
        endDate: true,
        certConfig: { select: { enabled: true } },
        checkins: {
          where: { userId, status: { not: CheckinStatus.PENDING } },
          select: { id: true },
        },

        users: {
          where: { userId },
          select: {
            minorApprovalStatus: true,
            signedTermUrl: true,
            minorApprovalRejectionReason: true,
            rolesRegistration: {
              select: {
                // o desconto entra no valor que a tela mostra (ver `amount`
                // em `registeredRoles`)
                discountPercent: true,
                role: {
                  select: {
                    id: true,
                    description: true,
                    price: true,
                    group: { select: { name: true } },
                  },
                },
                payment: {
                  select: {
                    status: true,
                    method: true,
                    // ingresso (com o desconto) + produtos
                    amount: true,
                    productItems: { select: SELECT_ITEM_DE_PRODUTO },
                  },
                },
              },
            },
          },
        },

        waitlist: {
          where: {
            userId,
            roleRegistrationId: { not: null },
          },
          select: {
            rolesRegistration: {
              select: {
                id: true,
                description: true,
                price: true,
                group: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    // compras avulsas de produto: não passam pela inscrição, então não vêm no
    // `select` acima
    const comprasAvulsas = events.length
      ? await this.prisma.payment.findMany({
          where: {
            userId,
            eventId: { in: events.map((event) => event.id) },
            roleRegistrationId: null,
            // e a diferença de troca de ingresso, que também se paga à parte
            OR: [
              { productItems: { some: {} } },
              { differenceOfId: { not: null } },
            ],
          },
          select: {
            id: true,
            eventId: true,
            status: true,
            method: true,
            amount: true,
            createdAt: true,
            productItems: { select: SELECT_ITEM_DE_PRODUTO },
            differenceOf: {
              select: { eventUserRole: { select: SELECT_REGRA } },
            },
          },
          orderBy: { createdAt: 'asc' },
        })
      : [];

    // a taxa de serviço de cada igreja, uma consulta por igreja e não por evento
    const taxasPorIgreja = new Map(
      await Promise.all(
        [...new Set(events.map((e) => e.churchId))].map(
          async (churchId) =>
            [
              churchId,
              await this.registry.taxasDeServicoDaIgreja(churchId),
            ] as const,
        ),
      ),
    );

    // plano e gateway ligado, a mesma pergunta da página do evento
    // (`chargesOnline`): só o plano mostrava "Pagar" em igreja sem gateway, e o
    // clique dava 503
    const cobraPorIgreja = new Map(
      await Promise.all(
        [...new Set(events.map((e) => e.churchId))].map(
          async (churchId) =>
            [
              churchId,
              await this.registry.igrejaCobraOnline(churchId),
            ] as const,
        ),
      ),
    );

    return events.map((event) => ({
      eventId: event.id,
      eventName: event.name,
      data: event.data,
      // o nome antigo, para a tela
      modulePayment: cobraPorIgreja.get(event.churchId) ?? false,
      // a taxa de serviço repassada ao inscrito (Pix na tela / checkout), para
      // o modal de pagamento mostrar junto do valor; nula sem repasse
      serviceFee: taxasPorIgreja.get(event.churchId) ?? null,
      /** 🔹 Dá para baixar o certificado: ligado, presente e evento terminado */
      certificateAvailable:
        !!event.certConfig?.enabled &&
        event.checkins.length > 0 &&
        eventoTerminou(event.endDate),

      /** 🔹 Liberação de menor de idade — NOT_REQUIRED quando não há inscrição do usuário neste evento */
      minorApprovalStatus:
        event.users[0]?.minorApprovalStatus ?? 'NOT_REQUIRED',
      signedTermUrl: event.users[0]?.signedTermUrl ?? null,
      minorApprovalRejectionReason:
        event.users[0]?.minorApprovalRejectionReason ?? null,

      registeredRoles: event.users.flatMap((u) =>
        u.rolesRegistration.map((r) => ({
          roleId: r.role.id,
          description: r.role.description,
          group: r.role.group.name,
          price: r.role.price,
          paymentStatus: r.payment?.status ?? 'WAITING',
          paymentMethod: r.payment?.method ?? null,
          /**
           * O que a pessoa paga: ingresso + produtos, **com** o desconto da
           * inscrição — o mesmo que a cobrança calcula (o desconto vale só
           * sobre o ingresso). Desde 08/12/2026 o `Payment.amount` já é
           * gravado assim (`valorDoIngresso`); antes era cheio e a conta do
           * desconto morava aqui.
           */
          amount: r.payment?.amount ?? r.role.price,
          products: r.payment?.productItems ?? [],
        })),
      ),

      productPurchases: comprasAvulsas
        .filter((compra) => compra.eventId === event.id)
        .map(({ eventId: _evento, differenceOf, ...compra }) => ({
          ...compra,
          /** diferença de troca de ingresso: o ingresso novo; nulo na compra */
          difference: differenceOf?.eventUserRole
            ? {
                group: differenceOf.eventUserRole.role.group.name,
                description: differenceOf.eventUserRole.role.description,
              }
            : null,
        })),

      waitlistRoles: event.waitlist.map((w) => ({
        roleId: w.rolesRegistration!.id,
        description: w.rolesRegistration!.description,
        group: w.rolesRegistration!.group.name,
        price: w.rolesRegistration!.price,
      })),
    }));
  }
}
