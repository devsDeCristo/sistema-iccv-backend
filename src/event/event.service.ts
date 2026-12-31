import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import * as sharp from 'sharp';
import { buscarImagem, podeBaixarImagem } from 'src/common/imagem-externa';

import {
  CheckoutStatus,
  ChurchModule,
  ChurchStatus,
  Event,
  EventStatus,
  MinorApprovalStatus,
  PaymentMethod,
  PaymentReceived,
  PaymentStatus,
  Prisma,
  PrismaService,
} from '../prisma';
import {
  ClonarEventoDto,
  EventDto,
  ProductPurchaseDto,
  GuardianApprovalDto,
} from './dto/event.dto';
import {
  ProdutoRecebido,
  STATUS_QUE_LIBERAM_ESTOQUE,
  conferirEstoque,
  disponivel,
  montarPedido,
  podeComprarNaLoja,
  validarFotos,
  validarProdutos,
} from './event-products';
import { grupoFechado, janelaRecebida } from './event-groups';
import { montarRelatorio } from './relatorio-de-inscricoes';
import { htmlDaFaixa, htmlDoRelatorio } from './relatorio-de-inscricoes-pdf';
import { periodoPorExtenso } from 'src/certificado/certificado-regras';
import { juntarSobreFundo } from 'src/pdf/camadas';
import {
  STATUS_JA_PAGOS,
  alocacoesForaDosGrupos,
  diferencaEmCentavos,
  ehPago,
  pagoSemCobranca,
  parearTroca,
  valorDoIngresso,
} from './troca-de-ingresso';
import { ADMIN_AREA_ROLES, Role } from 'src/auth/roles';
import {
  ModuloDoEvento,
  modulosDesligados,
  NOME_DO_MODULO,
  normalizarModulos,
} from './event-modules';
import { normalizarMostrarQuadrante } from './event-quadrante';
import {
  SELECT_TENANT,
  perfilEfetivo,
  userChurchScope,
  pessoasDasIgrejas,
  assertChurchAccess,
  churchIdsComPerfil,
  isSuperAdmin,
  perfilNaIgreja,
  tenantChurchIds,
} from 'src/auth/tenant';
import {
  eventosDoTesoureiro,
  tesoureiroDoEvento,
} from 'src/auth/tesoureiro-do-evento';
import { adminDoEvento, eventosDoAdmin } from 'src/auth/admin-do-evento';
import { paraLista } from 'src/user/dados-sensiveis';
import { AvisoDeAcesso, avisarAcessoAoEvento } from './aviso-de-acesso';
import {
  filtroDeEventoEmTeste,
  podeVerEventoEmTeste,
  semVagas,
} from './event-visibility';
import { exigeAceiteDeTermo, idadeDoTermo } from './event-terms';
import { certificadoParaGravar } from '../certificado/dto/configurar-certificado.dto';
import { contaBloqueadaNaSessao } from 'src/auth/bloqueio';
import { MailService } from 'src/mail/mail.service';
import { LOGO_DO_EMAIL } from 'src/mail/logo';
import {
  copiarNoStorage,
  resolveDocumentExtension,
  resolveImageExtension,
  uploadImageFirebase,
} from 'src/utils/uploadImgFirebase';
import { calculateAge } from 'src/utils/age';
import { PaymentGatewayRegistry } from 'src/gateways/core/payment-gateway.registry';
import { fileToDataUri } from 'src/utils/documentBase64';
import { notificarEvento } from 'src/notificacoes/notificar';
import {
  SELECT_MODULOS,
  cobraOnline,
  exigirModulo,
  modulosDa,
} from 'src/planos/modulos';

type EventWithGroupRole = Prisma.EventGetPayload<{
  include: {
    products: { include: { variants: true } };
    groupRoles: {
      include: {
        roles: {
          include: {
            _count: { select: { EventOnUsers: true; Waitlist: true } };
          };
        };
      };
    };
  };
}>;

/** Dados mínimos usados para montar o e-mail de confirmação */
type EmailUser = { id: string; fullName: string; email: string };
type EmailEvent = {
  id: string;
  /// de qual igreja é o evento: é o líder dela que assina o e-mail
  churchId: string;
  name: string;
  startDate: Date;
  endDate: Date;
  data: Prisma.JsonValue;
};

/** Escapa texto antes de interpolar em HTML (e-mails) */
function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';

  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const IMAGE_FETCH_TIMEOUT_MS = 8000;
const IMAGE_FETCH_MAX_BYTES = 8 * 1024 * 1024;
/**
 * TTL longo de propósito: a chave do cache carrega o `updateAt` do evento
 * (ver `imageCacheKey`), então uma troca de logo/capa gera chave nova e
 * invalida sozinha — inclusive nas outras réplicas, que não veem o `update`.
 */
const IMAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Falha transitória (timeout, DNS, conexão derrubada) não pode virar entrada
 * de 24h, mas também não pode ficar sem cache: cada request repetiria um fetch
 * que custa ~1,5s. Meio termo curto.
 */
const IMAGE_CACHE_ERROR_TTL_MS = 30 * 1000;
const IMAGE_CACHE_MAX_ENTRIES = 50;

/** Quem é da equipe do evento, como o formulário mostra */
const PESSOA_DA_EQUIPE = {
  id: true,
  fullName: true,
  email: true,
  profilePhotoUrl: true,
} as const;

@Injectable()
export class EventService {
  private readonly logger = new Logger(EventService.name);

  /** Cache em memória (url -> dataURI) para evitar rebaixar a mesma imagem a cada request */
  private readonly imageCache = new Map<
    string,
    { value: string | null; expiresAt: number }
  >();

  constructor(
    private prisma: PrismaService,
    private emailService: MailService,
    private registry: PaymentGatewayRegistry,
  ) {}

  async registerUserInEvent(
    userId: string,
    eventId: string,
    registrationRoleIds: string[],
    options?: {
      tx?: Prisma.TransactionClient;
      attempt?: number;
      movingFromWaitlist?: boolean;
      /** quem disparou a inscrição pela API; ausente em chamadas internas */
      requesterId?: string;
      /** aceite do termo do evento, marcado na tela de inscrição */
      acceptedTerms?: boolean;
      /**
       * Sem o e-mail de confirmação. A troca de inscrição pelo admin
       * (`updateUserFromEvent`) inscreve dentro da transação dela, que ainda
       * pode ser desfeita: grupo novo cheio vira lista de espera aqui e
       * recusa lá, e o e-mail "lista de espera" saía de algo que não
       * aconteceu.
       */
      semEmail?: boolean;
    },
  ) {
    const MAX_RETRIES = 5;
    const tx = options?.tx;
    const attempt = options?.attempt ?? 1;

    if (!userId || !eventId) {
      throw new BadRequestException('Usuário e evento devem ser informados');
    }

    const uniqueRoleIds = Array.from(new Set(registrationRoleIds ?? []));

    if (!uniqueRoleIds.length) {
      throw new BadRequestException('Nenhuma regra de inscrição foi informada');
    }

    if (uniqueRoleIds.length !== (registrationRoleIds ?? []).length) {
      // mesma resposta de antes: ids repetidos nunca casam com o findMany de roles
      throw new BadRequestException('Role(s) inválido(s)');
    }

    let aceitouTermo = false;

    /**
     * Grupo fechado — desligado, antes de abrir ou depois de encerrar — barra
     * quem se inscreve sozinho. O admin inscrevendo outra pessoa pelo painel
     * passa, e a lista de espera andando também: é assim que alguém entra num
     * grupo interno, ou na vaga que abriu depois do prazo.
     */
    const respeitarJanela = options?.requesterId === userId;

    // evento em teste não recebe inscrição de quem não enxerga o evento: sem
    // isso bastaria ter o id em mãos para entrar num evento ainda em ensaio
    if (options?.requesterId) {
      await this.assertEventIsVisible(eventId, options.requesterId);
      await this.assertPodeInscrever(options.requesterId, userId, eventId);
      aceitouTermo = await this.assertTermoAceito(
        eventId,
        options.requesterId,
        userId,
        options.acceptedTerms,
      );
    }

    /**
     * Inscrição só com pagamento: quem se inscreve sozinho, pela página do
     * evento, numa igreja que exige e cobra online, não ganha a vaga agora —
     * ganha a cobrança (ver `docs/inscricao-so-com-pagamento.md`). O painel,
     * a lista de espera e a troca de grupo chegam aqui sem ser a própria
     * pessoa, ou com `tx`, e seguem como sempre.
     */
    const intencao =
      !tx &&
      options?.requesterId === userId &&
      (await this.registry.igrejaExigePagamentoNaHoraDoEvento(eventId));

    try {
      const result = tx
        ? await this._registerUserInEventTx(
            tx,
            userId,
            eventId,
            registrationRoleIds,
            aceitouTermo,
            respeitarJanela,
          )
        : await this.prisma.$transaction(
            async (trx) =>
              this._registerUserInEventTx(
                trx,
                userId,
                eventId,
                registrationRoleIds,
                aceitouTermo,
                respeitarJanela,
                { intencao },
              ),
            { isolationLevel: 'Serializable', maxWait: 10000, timeout: 30000 },
          );

      if (
        options?.movingFromWaitlist === true &&
        result.results.every((r) => r.type === 'WAITLIST')
      ) {
        return result.results;
      }
      if (options?.semEmail) return result.results;
      // a inscrição que espera o pagamento ainda não existe: o e-mail dela sai
      // na confirmação (`InscricaoPagaService`)
      const tickets = result.results.filter(
        (r) => r.type !== 'PENDING_PAYMENT',
      );
      if (!tickets.length) return result.results;
      // fire-and-forget: falha de e-mail não deve derrubar o processo
      this.sendEmailConfirmation({
        user: result.user,
        event: result.event,
        tickets,
      }).catch((error) =>
        this.logger.error(
          `Falha ao enviar e-mail de confirmação (user=${userId}, event=${eventId})`,
          error instanceof Error ? error.stack : String(error),
        ),
      );

      return result.results;
    } catch (error: any) {
      //  retry apenas para conflito de serialização
      // Prisma reporta conflito serializable como P2034 (write conflict/deadlock);
      // '40001' é o SQLSTATE cru, mantido para o caso de erro não encapsulado.
      const isSerializationConflict =
        error?.code === '40001' || error?.code === 'P2034';

      // Se a transaction é do chamador, ela já foi abortada: retry aqui não resolve.
      if (isSerializationConflict && !tx && attempt <= MAX_RETRIES) {
        return this.registerUserInEvent(userId, eventId, registrationRoleIds, {
          ...options,
          attempt: attempt + 1,
        });
      }
      throw error;
    }
  }

  /**
   * Compra de produtos do evento. Só para quem tem inscrição confirmada: quem
   * está apenas na lista de espera não compra — nem na inscrição, nem depois.
   *
   * Duas formas, conforme `attachToRegistration`:
   *
   * - **Junto da inscrição** (a oferta logo depois de se inscrever): os itens
   *   entram no pagamento do ingresso, se ele ainda está em aberto, e vão no
   *   mesmo checkout — pagar o ingresso é pagar os produtos.
   * - **Compra avulsa** (pela página do evento, ou quando o ingresso já não
   *   aceita itens): vira um pagamento próprio, sem ingresso. Precisa ser
   *   separado porque o ingresso pode já estar pago, e somar produto num
   *   pagamento quitado deixaria o valor devido escondido atrás de um "pago".
   *
   * Nos dois casos baixa manual, estorno, dashboard e reconciliação continuam
   * valendo: para eles é só mais um pagamento do evento.
   */
  async comprarProdutos(
    userId: string,
    eventId: string,
    body: ProductPurchaseDto,
    options?: {
      requesterId?: string;
      attempt?: number;
      porOutraPessoa?: boolean;
    },
  ) {
    const MAX_RETRIES = 5;
    const attempt = options?.attempt ?? 1;
    // a nova tentativa não traz o `requesterId`; a resposta vem junto
    const porOutraPessoa =
      options?.porOutraPessoa ??
      (!!options?.requesterId && options.requesterId !== userId);

    if (options?.requesterId) {
      await this.assertEventIsVisible(eventId, options.requesterId);
      await this.assertPodeInscrever(options.requesterId, userId, eventId);
    }

    const pedido = montarPedido(body.items);

    // inscrição só com pagamento: a compra da própria pessoa só nasce paga
    // (ver `registerUserInEvent`); a feita pelo painel segue como sempre
    const intencao =
      !porOutraPessoa &&
      (await this.registry.igrejaExigePagamentoNaHoraDoEvento(eventId));

    try {
      // Serializable pelo mesmo motivo da inscrição: duas pessoas levando a
      // última camisa P ao mesmo tempo leriam as duas "resta 1"
      return await this.prisma.$transaction(
        (tx) =>
          this._comprarProdutosTx(
            tx,
            userId,
            eventId,
            pedido,
            body.attachToRegistration ?? false,
            porOutraPessoa,
            intencao,
          ),
        { isolationLevel: 'Serializable', maxWait: 10000, timeout: 30000 },
      );
    } catch (error: any) {
      const isSerializationConflict =
        error?.code === '40001' || error?.code === 'P2034';

      if (isSerializationConflict && attempt <= MAX_RETRIES) {
        return this.comprarProdutos(userId, eventId, body, {
          // as travas de acesso já passaram na primeira tentativa
          attempt: attempt + 1,
          porOutraPessoa,
        });
      }

      throw error;
    }
  }

  private async _comprarProdutosTx(
    tx: Prisma.TransactionClient,
    userId: string,
    eventId: string,
    pedido: Map<string, number>,
    juntoDaInscricao: boolean,
    porOutraPessoa: boolean,
    /** inscrição só com pagamento: a compra vira cobrança, sem reservar estoque */
    intencao = false,
  ) {
    const variantIds = [...pedido.keys()];

    // o ingresso que ainda espera o pagamento recebe os produtos da oferta da
    // inscrição: é o mesmo pedido, e conta como inscrição para a loja
    const ingressoPendente =
      intencao && juntoDaInscricao
        ? await this.ingressoPendenteQueAceitaProdutos(tx, userId, eventId)
        : null;

    const [variantes, inscricoesConfirmadas, evento] = await Promise.all([
      tx.eventProductVariant.findMany({
        where: { id: { in: variantIds }, product: { eventId } },
        include: { product: { select: { name: true, price: true } } },
      }),
      tx.eventOnUsersRolesRegistration.count({ where: { userId, eventId } }),
      tx.event.findUnique({
        where: { id: eventId },
        select: { data: true, status: true },
      }),
    ]);

    // desligado some da área do usuário; a rota não pode continuar vendendo
    if (evento?.status === EventStatus.INACTIVE) {
      throw new BadRequestException('A loja deste evento está fechada');
    }

    if (
      !podeComprarNaLoja(
        inscricoesConfirmadas > 0 || !!ingressoPendente,
        evento?.data,
        porOutraPessoa,
      )
    ) {
      throw new ForbiddenException(
        'As compras da loja deste evento são exclusivas para quem tem inscrição confirmada',
      );
    }

    if (variantes.length !== variantIds.length) {
      throw new BadRequestException('Produto inválido para este evento');
    }

    conferirEstoque(
      variantes.map((variante) => ({
        id: variante.id,
        name: variante.name,
        stock: variante.stock,
        productName: variante.product.name,
      })),
      await this.vendidosPorVariante(eventId, tx, variantIds),
      pedido,
    );

    // em centavos: somar reais em ponto flutuante deixa 0,1 + 0,2 no banco
    const totalEmCentavos = variantes.reduce(
      (soma, variante) =>
        soma +
        Math.round(variante.product.price * 100) * pedido.get(variante.id)!,
      0,
    );

    /**
     * Compra de valor zero nasce paga, sem passar pelo gateway. Na loja
     * pública, qualquer conta nova levaria o brinde inteiro — e sem estoque
     * definido, sem fim. Gratuito é de quem tem inscrição.
     */
    if (totalEmCentavos === 0 && !inscricoesConfirmadas && !ingressoPendente) {
      throw new ForbiddenException(
        'Produtos gratuitos são exclusivos para quem tem inscrição confirmada',
      );
    }

    // com a inscrição só com pagamento, produto pago não entra num ingresso já
    // confirmado (ele voltaria a "pagar depois"): vira compra própria, paga já
    const ingresso =
      ingressoPendente || (intencao && totalEmCentavos > 0)
        ? null
        : juntoDaInscricao
        ? await this.ingressoQueAceitaProdutos(tx, userId, eventId)
        : null;

    let pagamento: { id: string; roleRegistrationId: string | null };
    let valor: number;

    if (ingressoPendente) {
      valor =
        (Math.round(ingressoPendente.amount * 100) + totalEmCentavos) / 100;

      pagamento = await tx.payment.update({
        where: { id: ingressoPendente.id },
        data: { amount: valor },
        select: { id: true, roleRegistrationId: true },
      });
    } else if (intencao && totalEmCentavos > 0) {
      valor = totalEmCentavos / 100;

      // compra avulsa que só nasce paga: a tentativa anterior sem pagar sai,
      // como na inscrição
      await tx.paymentCheckout.updateMany({
        where: {
          status: CheckoutStatus.ACTIVE,
          payment: {
            userId,
            intentEventId: eventId,
            intentRoleId: null,
            status: PaymentStatus.WAITING,
          },
        },
        data: { status: CheckoutStatus.INACTIVE },
      });
      await tx.payment.updateMany({
        where: {
          userId,
          intentEventId: eventId,
          intentRoleId: null,
          status: PaymentStatus.WAITING,
        },
        data: { status: PaymentStatus.CANCELED },
      });

      pagamento = await tx.payment.create({
        data: {
          userId,
          intentEventId: eventId,
          amount: valor,
          status: PaymentStatus.WAITING,
          method: PaymentMethod.OTHER,
          receivedFrom: PaymentReceived.PENDING,
        },
        select: { id: true, roleRegistrationId: true },
      });
    } else if (ingresso) {
      valor = (Math.round(ingresso.amount * 100) + totalEmCentavos) / 100;

      pagamento = await tx.payment.update({
        where: { id: ingresso.id },
        data: {
          amount: valor,
          // o ingresso gratuito nasce pago; com produto, volta a esperar
          ...(ingresso.status === PaymentStatus.PAID &&
            totalEmCentavos > 0 && {
              status: PaymentStatus.WAITING,
              method: PaymentMethod.OTHER,
            }),
        },
        select: { id: true, roleRegistrationId: true },
      });
    } else {
      valor = totalEmCentavos / 100;

      /**
       * Pagamento sem ingresso: `roleRegistrationId` nulo. O único do
       * pagamento é (usuário, evento, regra), e no Postgres nulos não colidem,
       * então a mesma pessoa pode ter quantas compras avulsas quiser.
       */
      pagamento = await tx.payment.create({
        data: {
          userId,
          eventId,
          amount: valor,
          status:
            totalEmCentavos > 0 ? PaymentStatus.WAITING : PaymentStatus.PAID,
          method:
            totalEmCentavos > 0 ? PaymentMethod.OTHER : PaymentMethod.CASH,
          // a cobrança nasce sem origem: ninguém pagou por lugar nenhum ainda.
          // Quem carimba SYSTEM é o retorno do gateway
          receivedFrom: PaymentReceived.PENDING,
        },
        select: { id: true, roleRegistrationId: true },
      });
    }

    for (const variante of variantes) {
      await tx.paymentProductItem.create({
        data: {
          paymentId: pagamento.id,
          variantId: variante.id,
          quantity: pedido.get(variante.id)!,
          // o preço de agora fica gravado: mudar o produto depois não muda
          // o que esta pessoa escolheu pagar
          unitPrice: variante.product.price,
        },
      });
    }

    return {
      paymentId: pagamento.id,
      roleRegistrationId: pagamento.roleRegistrationId,
      /** verdadeiro quando virou um pagamento próprio, sem ingresso */
      separatePayment: !ingresso && !ingressoPendente,
      /** inscrição só com pagamento: a compra só vale depois de paga */
      pendingPayment: intencao && totalEmCentavos > 0,
      productsTotal: totalEmCentavos / 100,
      amount: valor,
    };
  }

  /**
   * O ingresso que ainda pode receber produtos: em aberto, sem checkout ativo
   * e sem produto dentro. Um checkout ativo já tem o valor fechado na casa de
   * pagamento — somar produto nele faria a pessoa pagar o link antigo e a
   * conferência de valor (`chargedAmountCents`) recusar a baixa. E um ingresso
   * que já recebeu produtos não recebe de novo: a segunda compra é outra
   * compra, e aparece como tal.
   *
   * O ingresso gratuito nasce pago e também serve.
   */
  private async ingressoQueAceitaProdutos(
    tx: Prisma.TransactionClient,
    userId: string,
    eventId: string,
  ) {
    const ingressos = await tx.payment.findMany({
      where: {
        userId,
        eventId,
        roleRegistrationId: { not: null },
        productItems: { none: {} },
        checkouts: { none: { status: CheckoutStatus.ACTIVE } },
        OR: [
          { status: PaymentStatus.WAITING },
          { status: PaymentStatus.PAID, amount: 0 },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 1,
    });

    return ingressos[0] ?? null;
  }

  /**
   * O ingresso que ainda espera o pagamento (inscrição só com pagamento) e
   * pode receber os produtos da oferta: o mais recente, sem cobrança aberta e
   * sem produto dentro — as mesmas regras de `ingressoQueAceitaProdutos`.
   */
  private async ingressoPendenteQueAceitaProdutos(
    tx: Prisma.TransactionClient,
    userId: string,
    eventId: string,
  ) {
    return tx.payment.findFirst({
      where: {
        userId,
        intentEventId: eventId,
        intentRoleId: { not: null },
        status: PaymentStatus.WAITING,
        productItems: { none: {} },
        checkouts: { none: { status: CheckoutStatus.ACTIVE } },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, amount: true },
    });
  }

  /**
   * O limite do termo mudou com o evento já tendo inscritos: quem passou a
   * precisar do termo (17 anos, ao subir de 16 para 18) volta a pendente, e
   * quem deixou de precisar fica liberado. Sem isso a regra só valia para as
   * inscrições feitas depois do switch. Quem não muda de lado fica como está,
   * com o termo e a revisão que já tinha.
   */
  private async reclassificarMenores(
    eventId: string,
    inicioDoEvento: Date,
    limite: number,
  ): Promise<Prisma.PrismaPromise<any>[]> {
    const inscricoes = await this.prisma.eventOnUsers.findMany({
      where: { eventId },
      select: {
        userId: true,
        minorApprovalStatus: true,
        user: { select: { birthday: true } },
      },
    });

    const passamAExigir: string[] = [];
    const deixamDeExigir: string[] = [];
    for (const inscricao of inscricoes) {
      const menor =
        calculateAge(inscricao.user.birthday, inicioDoEvento) < limite;
      const exige =
        inscricao.minorApprovalStatus !== MinorApprovalStatus.NOT_REQUIRED;
      if (menor && !exige) passamAExigir.push(inscricao.userId);
      if (!menor && exige) deixamDeExigir.push(inscricao.userId);
    }

    return [
      ...(passamAExigir.length
        ? [
            this.prisma.eventOnUsers.updateMany({
              where: { eventId, userId: { in: passamAExigir } },
              data: { minorApprovalStatus: MinorApprovalStatus.PENDING },
            }),
          ]
        : []),
      ...(deixamDeExigir.length
        ? [
            this.prisma.eventOnUsers.updateMany({
              where: { eventId, userId: { in: deixamDeExigir } },
              data: {
                minorApprovalStatus: MinorApprovalStatus.NOT_REQUIRED,
                minorApprovalReviewedById: null,
                minorApprovalReviewedAt: null,
                minorApprovalRejectionReason: null,
                guardianAtEvent: false,
              },
            }),
          ]
        : []),
    ];
  }

  /** Também usada por `InscricaoPagaService`, na confirmação da inscrição paga */
  async _registerUserInEventTx(
    tx: PrismaService | Prisma.TransactionClient,
    userId: string,
    eventId: string,
    registrationRoleIds: string[],
    /** aceite do termo do evento, já conferido por quem chamou */
    aceitouTermo = false,
    /** grupo fechado recusa a inscrição; ver `registerUserInEvent` */
    respeitarJanela = false,
    /**
     * Inscrição só com pagamento (`docs/inscricao-so-com-pagamento.md`).
     * Sem nada aqui, a inscrição é a de sempre.
     *
     * - `intencao`: o ingresso pago vira só a cobrança, sem vaga;
     * - `pagamentos`: a confirmação dessa cobrança — a regra ganha a
     *   inscrição e o pagamento já pago (regra → id), em vez de um novo;
     * - `semEspera`: grupo cheio recusa, em vez de pôr na lista de espera
     *   (quem já pagou não espera: recebe o estorno).
     */
    opcoes: {
      intencao?: boolean;
      pagamentos?: Map<string, string>;
      semEspera?: boolean;
    } = {},
  ) {
    //-------------------------- verificações iniciais --------------------------//
    // 1️⃣ Verifica usuário e evento (em paralelo)
    // seleciona apenas o necessário: evita carregar hash de senha do usuário
    const [user, event] = await Promise.all([
      tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          fullName: true,
          email: true,
          birthday: true,
          // na mesma busca: quem se inscreve sozinho com a conta bloqueada é
          // barrado aqui, sem esperar a próxima troca de tela
          block: { select: { userId: true } },
        },
      }),
      tx.event.findUnique({
        where: { id: eventId },
        select: {
          id: true,
          churchId: true,
          name: true,
          startDate: true,
          endDate: true,
          data: true,
          status: true,
        },
      }),
    ]);

    if (!user) throw new NotFoundException('Usuario não encontrado');
    if (!event) throw new NotFoundException('Evento não encontrado');
    // desligado não recebe inscrição de ninguém — nem do admin pelo painel,
    // nem da lista de espera andando. Vale para o evento recém-clonado, que
    // nasce desligado enquanto é configurado. A loja já fechava assim.
    if (event.status === EventStatus.INACTIVE) {
      throw new BadRequestException(
        'As inscrições deste evento estão fechadas',
      );
    }
    // só quem se inscreve sozinho: o admin inscrevendo a pessoa pelo painel
    // não usa a sessão dela, e o bloqueio não mexe em inscrição
    if (respeitarJanela && user.block) throw contaBloqueadaNaSessao();

    // Elegibilidade de menor de idade é fixada na idade que o participante
    // terá na data do evento, não na data em que se inscreve — quem se
    // inscreve meses antes já sabe se vai precisar do termo.
    const minorApprovalStatus: MinorApprovalStatus =
      calculateAge(user.birthday, event.startDate) < idadeDoTermo(event.data)
        ? MinorApprovalStatus.PENDING
        : MinorApprovalStatus.NOT_REQUIRED;

    // Nada de vincular a pessoa à igreja do evento: inscrito não pertence a
    // igreja nenhuma, e a mesma pessoa se inscreve em eventos de várias. O que
    // a torna visível para cada painel é a inscrição em si (`userChurchScope`).

    // 2️⃣ Busca roles solicitadas (já com grupo)
    const roles = await tx.rolesRegistration.findMany({
      where: {
        id: { in: registrationRoleIds },
        group: { eventId },
      },
      include: { group: true },
    });

    if (roles.length !== registrationRoleIds.length) {
      throw new BadRequestException('Role(s) inválido(s)');
    }

    // 3️⃣ Regra: roles devem ser de grupos diferentes
    const groupIds = roles.map((r) => r.groupId);
    if (new Set(groupIds).size !== groupIds.length) {
      throw new BadRequestException(
        'As regras devem pertencer a grupos diferentes',
      );
    }

    // antes da vaga: grupo fechado não recebe nem na lista de espera
    if (respeitarJanela) {
      for (const role of roles) {
        const motivo = grupoFechado(role.group, new Date(), event.endDate);
        if (motivo) throw new BadRequestException(motivo);
      }
    }

    // 4️⃣ Busca inscrições e waitlist existentes em UMA query lógica
    const [existingRegistrations, existingWaitlist] = await Promise.all([
      tx.eventOnUsersRolesRegistration.findMany({
        where: { userId, eventId },
        select: {
          roleRegistrationId: true,
          role: { select: { groupId: true } },
        },
      }),
      tx.waitlist.findMany({
        where: {
          userId,
          eventId,
          roleRegistrationId: { in: registrationRoleIds },
        },
        select: { roleRegistrationId: true },
      }),
    ]);

    // 5️⃣ Regra: não pode repetir role
    const existingRoleIds = new Set(
      existingRegistrations.map((r) => r.roleRegistrationId),
    );

    if (registrationRoleIds.some((id) => existingRoleIds.has(id))) {
      throw new BadRequestException(
        'Usuário já registrado em grupos no evento',
      );
    }

    // 6️⃣ Regra: não pode ter dois roles do mesmo grupo no mesmo evento
    const existingGroupIds = new Set(
      existingRegistrations.map((r) => r.role.groupId),
    );

    if (roles.some((r) => existingGroupIds.has(r.groupId))) {
      throw new BadRequestException(
        'Usuário já registrado em uma regra do mesmo grupo neste evento',
      );
    }

    // 7️⃣ Regra: não pode estar na waitlist
    if (existingWaitlist.length > 0) {
      throw new BadRequestException(
        'Usuário já está na lista de espera para algumas regras de grupo no evento',
      );
    }

    //-------------------------- realiza inscrição --------------------------//

    const results: {
      roleId: string;
      type: 'WAITLIST' | 'REGISTERED' | 'PENDING_PAYMENT';
      data: unknown;
    }[] = [];

    // Uma tentativa nova substitui as que ficaram sem pagar: elas não valem
    // mais, e o link delas sai do ar daqui (no gateway ele vence sozinho). Se
    // um pagamento delas ainda chegar, a confirmação trata como qualquer
    // outro: inscreve se houver vaga, devolve se não.
    //
    // O voucher gasto numa tentativa anterior segue para a nova do mesmo
    // ingresso: sem isto, refazer a inscrição jogava fora o desconto já pago
    // com o código (de uso único).
    const descontoAnterior = new Map<string, number>();
    if (opcoes.intencao) {
      const comVoucher = await tx.payment.findMany({
        where: {
          userId,
          intentEventId: eventId,
          intentRoleId: { not: null },
          intentDiscountPercent: { not: null },
          status: { in: [PaymentStatus.WAITING, PaymentStatus.DECLINED] },
        },
        select: { intentRoleId: true, intentDiscountPercent: true },
      });
      for (const { intentRoleId, intentDiscountPercent } of comVoucher) {
        descontoAnterior.set(
          intentRoleId!,
          Math.max(
            descontoAnterior.get(intentRoleId!) ?? 0,
            intentDiscountPercent!,
          ),
        );
      }

      // só as de ingresso: a compra avulsa de produto segue valendo
      const anteriores = {
        userId,
        intentEventId: eventId,
        intentRoleId: { not: null },
        status: PaymentStatus.WAITING,
      };
      await tx.paymentCheckout.updateMany({
        where: { status: CheckoutStatus.ACTIVE, payment: anteriores },
        data: { status: CheckoutStatus.INACTIVE },
      });
      await tx.payment.updateMany({
        where: anteriores,
        data: { status: PaymentStatus.CANCELED },
      });
    }

    // contagem de vagas de todos os grupos antes do loop
    // (regra 3 garante 1 role por grupo, então a contagem não muda a cada iteração)
    const counts = await Promise.all(
      groupIds.map((groupId) =>
        tx.eventOnUsersRolesRegistration.count({
          where: { eventId, role: { groupId } },
        }),
      ),
    );

    const countByGroupId = new Map(
      groupIds.map((groupId, index) => [groupId, counts[index]]),
    );

    //Processa role por role */;
    for (const role of roles) {
      //verifica capacidade do grupo */
      const count = countByGroupId.get(role.groupId) ?? 0;

      if (role.group.capacity !== null && count >= role.group.capacity) {
        if (opcoes.semEspera) {
          throw new BadRequestException(
            `As vagas de ${role.group.name} acabaram`,
          );
        }
        // caso esteja cheio, coloca na waitlist

        const waitlist = await tx.waitlist.create({
          data: {
            userId,
            eventId,
            roleRegistrationId: role.id,
          },
        });

        results.push({ roleId: role.id, type: 'WAITLIST', data: waitlist });
        continue;
      }
      // Inscrição só com pagamento: o ingresso pago vira a cobrança, e a vaga
      // fica livre até o dinheiro entrar. `eventId` nulo deixa a cobrança
      // fora de toda lista e total do evento (ver `Payment.intentEventId`).
      if (opcoes.intencao && role.price > 0) {
        const desconto = descontoAnterior.get(role.id);
        const pagamento = await tx.payment.create({
          data: {
            userId,
            intentEventId: eventId,
            intentRoleId: role.id,
            intentTermsAccepted: aceitouTermo,
            intentDiscountPercent: desconto,
            amount: valorDoIngresso(role.price, [], desconto),
            status: PaymentStatus.WAITING,
            method: PaymentMethod.OTHER,
            receivedFrom: PaymentReceived.PENDING,
          },
          select: { id: true },
        });
        results.push({
          roleId: role.id,
          type: 'PENDING_PAYMENT',
          data: { paymentId: pagamento.id },
        });
        continue;
      }

      //verifica se ja esta registrado no grupo

      //caso tenha vaga, registra no evento e cria um role de inscrição */

      // o carimbo só entra quando houve aceite agora: quem se inscreve de novo
      // em outro grupo sem passar pelo termo não apaga o aceite anterior
      const aceite = aceitouTermo ? { termsAcceptedAt: new Date() } : {};

      await tx.eventOnUsers.upsert({
        where: { userId_eventId: { userId, eventId } },
        update: aceite,
        create: { userId, eventId, minorApprovalStatus, ...aceite },
      });

      const registration = await tx.eventOnUsersRolesRegistration.create({
        data: {
          userId,
          eventId,
          roleRegistrationId: role.id,
        },
      });

      /**
       * A cobrança nasce em comando próprio, e não aninhada na inscrição.
       *
       * O middleware do Prisma só enxerga a operação de cima: criada por
       * dentro, ela nunca chegava ao log. Eram 661 cobranças no banco e zero
       * registros de criação — o nascimento do débito, que é o começo da
       * história do dinheiro, era o único momento invisível.
       */
      const jaPago = opcoes.pagamentos?.get(role.id);
      if (jaPago) {
        // a confirmação: o pagamento que nasceu como intenção vira o da
        // inscrição, e daqui em diante é um pagamento como outro qualquer
        const intencao = await tx.payment.findUnique({
          where: { id: jaPago },
          select: { intentDiscountPercent: true },
        });
        await tx.payment.update({
          where: { id: jaPago },
          data: {
            eventId,
            roleRegistrationId: role.id,
            intentEventId: null,
            intentRoleId: null,
            intentDiscountPercent: null,
          },
        });
        // o voucher aplicado na intenção passa para a inscrição, onde mora o
        // desconto de todo ingresso
        if (intencao?.intentDiscountPercent) {
          await tx.eventOnUsersRolesRegistration.update({
            where: {
              userId_eventId_roleRegistrationId: {
                userId,
                eventId,
                roleRegistrationId: role.id,
              },
            },
            data: { discountPercent: intencao.intentDiscountPercent },
          });
        }
      } else {
        await tx.payment.create({
          data: {
            userId,
            eventId,
            roleRegistrationId: role.id,
            amount: role.price,
            status: role.price > 0 ? PaymentStatus.WAITING : PaymentStatus.PAID,
            method: role.price > 0 ? PaymentMethod.OTHER : PaymentMethod.CASH,
            receivedFrom: PaymentReceived.PENDING,
          },
        });
      }

      results.push({ roleId: role.id, type: 'REGISTERED', data: registration });
    }

    return { user, event, results };
  }

  private async renderTickets(tickets: any[] = []): Promise<string> {
    if (!tickets.length) return '';

    const roleIds = tickets.map((t) => t.roleId).filter(Boolean);

    const rolesRegistrations = await this.prisma.rolesRegistration.findMany({
      where: { id: { in: roleIds } },
      select: {
        id: true,
        description: true,
        group: { select: { name: true } },
        // todas as inscrições da role pertencem ao mesmo evento,
        // então basta 1 registro para obter os dados do evento
        EventOnUsers: {
          take: 1,
          select: {
            eventOnUsers: { select: { event: { select: { data: true } } } },
          },
        },
      },
    });

    const statusMap: Record<string, string> = {
      REGISTERED: 'INSCRITO',
      WAITLIST: 'LISTA DE ESPERA',
    };

    const items = tickets
      .map((ticket) => {
        const role = rolesRegistrations.find((r) => r.id === ticket.roleId);

        const roleName = escapeHtml(role?.description ?? 'N/A');
        const groupName = escapeHtml(role?.group?.name ?? 'N/A');
        const local = escapeHtml(
          role?.EventOnUsers[0]?.eventOnUsers?.event?.data?.['localName'] ?? '',
        );
        const statusLabel = escapeHtml(statusMap[ticket.type] ?? ticket.type);

        // o ingresso é um bilhete: corpo creme, picote e o canhoto com o status
        const canhoto =
          ticket.type === 'WAITLIST'
            ? { fundo: '#edaa3b', letra: '#1f1530' }
            : { fundo: '#1f1530', letra: '#ffffff' };

        return `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 8px">
          <tr>
            <td bgcolor="#fcf4e6" valign="middle" style="font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #fcf4e6; border-radius: 12px 0 0 12px; padding: 16px 20px; color: #1c1628">
              <strong style="font-size: 14px; line-height: 20px">${groupName}</strong><br />
              <span style="font-size: 13px; line-height: 20px; color: #564e60">${roleName}${
          local ? `<br />${local}` : ''
        }</span>
            </td>
            <td bgcolor="${
              canhoto.fundo
            }" width="104" align="center" valign="middle" style="font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: ${
          canhoto.fundo
        }; border-left: 2px dashed #fcf4e6; border-radius: 0 12px 12px 0; padding: 16px 12px; color: ${
          canhoto.letra
        }">
              <strong style="font-size: 13px; line-height: 18px">${statusLabel}</strong>
            </td>
          </tr>
        </table>
      `;
      })
      .join('');

    return items;
  }

  /**
   * Faixa do evento, logo abaixo do cabeçalho da marca: a logo do evento sobre
   * a capa, como o app mostra o evento na tela, e um fio na cor principal do
   * evento. Capa e logo são opcionais em `event.data`, então cada combinação
   * tem seu próprio bloco — <img src=""> vira ícone de imagem quebrada no
   * cliente de e-mail.
   */
  private renderEventBanner(data: any): string {
    const rawCover = this.safeImageUrl(data?.coverUrl);
    const cover = escapeHtml(rawCover);
    const logo = escapeHtml(this.safeImageUrl(data?.logoUrl));

    if (!cover && !logo) return '';

    // a capa também entra dentro de url('') no style: aspas e parênteses
    // fechariam a função CSS, então vão em percent-encode
    const coverCss = escapeHtml(
      rawCover.replace(
        /['"()\\]/g,
        (char) =>
          ({
            "'": '%27',
            '"': '%22',
            '(': '%28',
            ')': '%29',
            '\\': '%5C',
          }[char] ?? char),
      ),
    );

    const logoImg = logo
      ? `<img src="${logo}" alt="" height="72" style="display: block; height: 72px; max-height: 72px; width: auto; max-width: 80%; margin: 0 auto; border: 0" />`
      : '';

    // sem logo a capa entra como imagem de verdade: `background` em <td> é
    // ignorado pelo Outlook desktop, e aí sobraria só a faixa escura.
    const content =
      cover && !logo
        ? `<img src="${cover}" alt="" width="600" style="display: block; width: 100%; max-width: 600px; height: auto; border: 0" />`
        : logoImg;

    const cellStyle = cover
      ? `background-color: #1f1530; background-image: url('${coverCss}'); background-size: cover; background-position: center; ${
          logo ? 'padding: 28px 24px' : 'font-size: 0; line-height: 0'
        }`
      : 'background-color: #1f1530; padding: 28px 24px';

    // a cor vai para dentro do style: só passa se for hexadecimal
    const cor = /^#[0-9a-f]{6}$/i.test(data?.colors?.primary ?? '')
      ? data.colors.primary
      : '';

    return `
            <tr>
              <td align="center" bgcolor="#1f1530"${
                cover ? ` background="${cover}"` : ''
              } style="${cellStyle}">
                ${content}
              </td>
            </tr>${
              cor
                ? `
            <tr>
              <td bgcolor="${cor}" height="5" style="background-color: ${cor}; height: 5px; font-size: 0; line-height: 0">&nbsp;</td>
            </tr>`
                : ''
            }`;
  }

  /**
   * Rodapé assinado por quem responde pela igreja do evento.
   *
   * Igreja sem líder vinculado não assina nada: e-mail sem assinatura é melhor
   * do que e-mail assinado por quem não responde por aquele evento. Quem
   * vincula é a tela de igrejas (`ChurchService`).
   */
  private renderSignature(
    lider?: { fullName: string; email: string; cellphone: string } | null,
  ): string {
    if (!lider) return '';

    // o celular é gravado só com os dígitos; a máscara é assunto de quem mostra
    const celular = (lider.cellphone ?? '').replace(
      /^(\d{2})(\d{4,5})(\d{4})$/,
      '($1) $2-$3',
    );
    const contato = [lider.email, celular]
      .filter(Boolean)
      .map(escapeHtml)
      .join(' &middot; ');

    return `
      <p style="margin: 20px 0 0; font-size: 14px; line-height: 22px; color: #1c1628">
        <strong>${escapeHtml(lider.fullName)}</strong> — Líder Espiritual<br />
        <span style="font-size: 13px; color: #564e60">${contato}</span>
      </p>`;
  }

  async sendEmailConfirmation({
    user,
    event,
    tickets = [],
  }: {
    user: EmailUser;
    event: EmailEvent;
    tickets?: any[];
  }) {
    const data = (event.data ?? {}) as any;

    const LOCAL = [
      data?.localName,
      [data?.city, data?.state].filter(Boolean).join(', '),
      data?.neighborhood,
      data?.address,
    ]
      .filter(Boolean)
      .join(' - ')
      .concat(data?.zipCode ? ` - CEP: ${data.zipCode}` : '')
      .concat(data?.number ? ` - ${data.number}` : '');

    // Quem assina é o líder espiritual da igreja que organiza o evento. A
    // assinatura era fixa no template, então o e-mail de toda igreja saía com
    // o nome do pastor de uma delas.
    const { spiritualLeader: lider } =
      (await this.prisma.church.findUnique({
        where: { id: event.churchId },
        select: {
          spiritualLeader: {
            select: { fullName: true, email: true, cellphone: true },
          },
        },
      })) ?? {};

    // valores vão direto para dentro do HTML do template -> precisam ser escapados
    const emailData = {
      eventTitle: escapeHtml(event.name),
      eventDescription: escapeHtml(data?.description ?? ''),
      userName: escapeHtml(user.fullName),
      // sem locale, sai no do servidor (en-US: mês/dia/ano)
      eventDate: [event.startDate, event.endDate]
        .map((d) =>
          new Date(d).toLocaleDateString('pt-BR', {
            timeZone: 'America/Sao_Paulo',
          }),
        )
        .join(' a '),
      INSERT_TICKETS: await this.renderTickets(tickets),
      EVENT_BANNER: this.renderEventBanner(data),
      // evento sem endereço preenchido não mostra a linha
      LOCAL: LOCAL
        ? `<p style="margin: 8px 0 0"><span style="font-size: 12px; line-height: 18px; font-weight: 600; color: #8a5a00">Local:</span><br /><span style="font-size: 14px; line-height: 22px">${escapeHtml(
            LOCAL,
          )}</span></p>`
        : '',
      ASSINATURA: this.renderSignature(lider),
    };

    const html = this.emailService.loadTemplate(
      'registration-confirmation',
      emailData,
    );

    await this.emailService.sendMail({
      to: user.email,
      subject: `Confirmação de inscrição no evento ${event.name}`,
      html,
      attachments: LOGO_DO_EMAIL,
    });
  }

  async removeRelation(idUser: string, idEvent: string) {
    const relationExists = await this.prisma.eventOnUsers.findFirst({
      where: { userId: idUser, eventId: idEvent },
    });
    if (!relationExists) {
      throw new NotFoundException('Relation does not exists!');
    }
    await this.prisma.eventOnUsers
      .delete({
        where: { userId_eventId: { userId: idUser, eventId: idEvent } },
      })
      .catch((err) => {
        this.logger.error(
          `Falha ao remover relação usuário/evento (user=${idUser}, event=${idEvent})`,
          err instanceof Error ? err.stack : String(err),
        );
        throw new InternalServerErrorException();
      });
  }

  /**
   * Os pagamentos ainda em aberto de uma regra passam a cobrar o preço dela
   * agora: o ingresso pelo preço novo, mais os produtos que foram junto (pelo
   * preço gravado na compra). Pago, em análise e estornado ficam como estão —
   * é dinheiro que já se moveu pelo valor antigo.
   *
   * Antes o checkout cobrava o preço novo (lê o da regra) e as telas e os
   * relatórios mostravam o `amount` antigo.
   *
   * Um update por pagamento, e não `$executeRaw`: a trilha de auditoria dos
   * pagamentos só enxerga as operações do Prisma.
   */
  private async reprecificarEmAberto(
    db: PrismaService | Prisma.TransactionClient,
    roleId: string,
    preco: number,
  ) {
    const emAberto = await db.payment.findMany({
      where: {
        roleRegistrationId: roleId,
        status: { notIn: STATUS_JA_PAGOS },
      },
      select: {
        id: true,
        productItems: { select: { unitPrice: true, quantity: true } },
        eventUserRole: { select: { discountPercent: true } },
      },
    });

    return emAberto.map((pagamento) =>
      db.payment.update({
        where: { id: pagamento.id },
        data: {
          amount: valorDoIngresso(
            preco,
            pagamento.productItems,
            pagamento.eventUserRole?.discountPercent,
          ),
        },
      }),
    );
  }

  /**
   * Troca de grupo pelo painel. A inscrição fica (termo do menor, aceite,
   * certificado) e só as regras mudam; o pagamento de cada regra que sai segue
   * para a regra que entra no lugar dela:
   *
   * - **em aberto**: passa a cobrar o ingresso novo;
   * - **pago ou em análise**: fica como está, ligado ao ingresso novo, e o que
   *   faltar (ingresso novo mais caro) vira uma cobrança da diferença
   *   (`differenceOfId`). Mais barato, nada a cobrar — a sobra a organização
   *   devolve por fora.
   *
   * Antes a inscrição inteira era apagada e refeita, e a cascata do banco
   * levava junto o pagamento já feito, o desconto e o termo do menor.
   */
  async updateUserFromEvent(
    userId: string,
    eventId: string,
    registrationRoleId: string[],
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        const inscricao = await tx.eventOnUsers.findUnique({
          where: { userId_eventId: { userId, eventId } },
          select: {
            rolesRegistration: {
              select: {
                roleRegistrationId: true,
                discountPercent: true,
                createdAt: true,
                waitlistedAt: true,
                role: {
                  select: { groupId: true, group: { select: { name: true } } },
                },
                payment: {
                  select: {
                    id: true,
                    status: true,
                    amount: true,
                    productItems: {
                      select: { unitPrice: true, quantity: true },
                    },
                    differences: { select: { status: true, amount: true } },
                  },
                },
              },
            },
          },
        });

        if (!inscricao) {
          throw new NotFoundException('Usuario não está registrado no evento');
        }

        const pedidas = new Set(registrationRoleId);
        const atuais = inscricao.rolesRegistration;
        const saem = atuais.filter((a) => !pedidas.has(a.roleRegistrationId));
        const entram = [...pedidas].filter(
          (id) => !atuais.some((a) => a.roleRegistrationId === id),
        );

        if (!saem.length && !entram.length) {
          return { inscricoes: [], saiuDosQuartos: [], saiuDosTransportes: [] };
        }

        // Os pagamentos de quem sai se soltam antes da regra sair: a cascata
        // do banco apagaria junto a cobrança, inclusive a paga
        const pagamentosQueSaem = saem
          .map((a) => a.payment?.id)
          .filter((id): id is string => !!id);
        if (pagamentosQueSaem.length) {
          await tx.payment.updateMany({
            where: { id: { in: pagamentosQueSaem } },
            data: { roleRegistrationId: null },
          });
        }
        await tx.eventOnUsersRolesRegistration.deleteMany({
          where: {
            userId,
            eventId,
            roleRegistrationId: { in: saem.map((a) => a.roleRegistrationId) },
          },
        });

        // as regras de sempre: grupos diferentes, vaga, evento ligado
        const registration = entram.length
          ? await this.registerUserInEvent(userId, eventId, entram, {
              tx,
              semEmail: true,
            })
          : [];
        if (registration.some((r: any) => r.type === 'WAITLIST')) {
          // se ainda ficou na waitlist, deve falar o tx
          throw new BadRequestException(
            'Não há vagas disponíveis no evento para o grupo selecionado',
          );
        }

        const novas = await tx.rolesRegistration.findMany({
          where: { id: { in: entram } },
          select: { id: true, groupId: true, price: true },
        });
        const { pares, sobram } = parearTroca(
          saem.map((a) => ({
            id: a.roleRegistrationId,
            groupId: a.role.groupId,
          })),
          novas,
        );

        for (const { de, para } of pares) {
          const antiga = saem.find((a) => a.roleRegistrationId === de)!;
          const nova = novas.find((n) => n.id === para)!;
          const pagamento = antiga.payment;

          // a data de entrada no grupo fica (relatório de inscrições: a troca
          // não é procura nova), e o desconto vai junto com o pagamento
          await tx.eventOnUsersRolesRegistration.update({
            where: {
              userId_eventId_roleRegistrationId: {
                userId,
                eventId,
                roleRegistrationId: para,
              },
            },
            data: {
              createdAt: antiga.createdAt,
              waitlistedAt: antiga.waitlistedAt,
              ...(pagamento && { discountPercent: antiga.discountPercent }),
            },
          });
          if (!pagamento) continue;

          // a cobrança que a inscrição acabou de criar dá lugar à antiga
          await tx.payment.deleteMany({
            where: { userId, eventId, roleRegistrationId: para },
          });

          // gratuito (ou 100% de desconto) é pago sem dinheiro nenhum: troca
          // como o em aberto
          const semCobranca = pagoSemCobranca(pagamento);

          if (!STATUS_JA_PAGOS.includes(pagamento.status) || semCobranca) {
            const valor = valorDoIngresso(
              nova.price,
              pagamento.productItems,
              antiga.discountPercent,
            );
            // em aberto: o link aberto com o valor antigo é anulado, e o
            // próximo "Pagar" gera outro com o ingresso novo
            await tx.paymentCheckout.updateMany({
              where: {
                paymentId: pagamento.id,
                status: CheckoutStatus.ACTIVE,
              },
              data: { status: CheckoutStatus.INACTIVE },
            });
            await tx.payment.update({
              where: { id: pagamento.id },
              data: {
                roleRegistrationId: para,
                amount: valor,
                // o gratuito que passa a custar volta a esperar, como no
                // produto comprado depois (`comprarProdutos`); o que fica
                // gratuito é pago, como a inscrição gratuita nasce
                ...(valor > 0
                  ? semCobranca && {
                      status: PaymentStatus.WAITING,
                      method: PaymentMethod.OTHER,
                    }
                  : !semCobranca && {
                      status: PaymentStatus.PAID,
                      method: PaymentMethod.CASH,
                    }),
              },
            });
            if (semCobranca) {
              // diferença de troca anterior ainda em aberto não tem mais de
              // quê ser diferença
              await tx.payment.deleteMany({
                where: {
                  differenceOfId: pagamento.id,
                  status: { notIn: STATUS_JA_PAGOS },
                },
              });
            }
            continue;
          }

          await tx.payment.update({
            where: { id: pagamento.id },
            data: { roleRegistrationId: para },
          });
          if (!ehPago(pagamento.status)) continue; // estornado: só acompanha

          // diferença de troca anterior ainda em aberto é refeita pela conta
          // de agora
          await tx.payment.deleteMany({
            where: {
              differenceOfId: pagamento.id,
              status: { notIn: STATUS_JA_PAGOS },
            },
          });
          const falta = diferencaEmCentavos({
            precoNovo: nova.price,
            pagamento,
            descontoPercent: antiga.discountPercent,
            diferencasPagas: pagamento.differences.filter((d) =>
              ehPago(d.status),
            ),
          });
          if (falta > 0) {
            await tx.payment.create({
              data: {
                userId,
                eventId,
                amount: falta / 100,
                status: PaymentStatus.WAITING,
                method: PaymentMethod.OTHER,
                receivedFrom: PaymentReceived.PENDING,
                differenceOfId: pagamento.id,
              },
            });
          }
        }

        // quem sai sem outro ingresso no lugar leva a cobrança junto — menos a
        // paga, que não tem para onde ir
        for (const de of sobram) {
          const antiga = saem.find((a) => a.roleRegistrationId === de)!;
          if (!antiga.payment) continue;
          // o gratuito não tem dinheiro a perder: sai como o em aberto
          if (
            ehPago(antiga.payment.status) &&
            !pagoSemCobranca(antiga.payment)
          ) {
            throw new BadRequestException(
              `O ingresso de ${antiga.role.group.name} já foi pago. Troque por um ingresso de outro grupo em vez de só retirar.`,
            );
          }
          await tx.payment.delete({ where: { id: antiga.payment.id } });
        }

        // Mudou de grupo: sai do quarto e do transporte restritos que não
        // aceitam nenhum dos grupos em que ficou (ver `alocacoesForaDosGrupos`)
        const grupos = (
          await tx.eventOnUsersRolesRegistration.findMany({
            where: { userId, eventId },
            select: { role: { select: { group: { select: { name: true } } } } },
          })
        ).map((r) => r.role.group.name);
        const [quartos, transportes] = await Promise.all([
          tx.bedrooms.findMany({
            where: { eventId, users: { some: { userId } } },
            select: { id: true, name: true, groupTags: true },
          }),
          tx.transport.findMany({
            where: { eventId, users: { some: { userId } } },
            select: { id: true, name: true, groupTags: true },
          }),
        ]);
        const saiDosQuartos = alocacoesForaDosGrupos(quartos, grupos);
        const saiDosTransportes = alocacoesForaDosGrupos(transportes, grupos);
        if (saiDosQuartos.length) {
          await tx.bedroomsOnUsers.deleteMany({
            where: {
              userId,
              bedroomsId: { in: saiDosQuartos.map((q) => q.id) },
            },
          });
        }
        if (saiDosTransportes.length) {
          await tx.transportOnUsers.deleteMany({
            where: {
              userId,
              transportId: { in: saiDosTransportes.map((t) => t.id) },
            },
          });
        }

        // a tela avisa de onde a pessoa saiu
        return {
          inscricoes: registration,
          saiuDosQuartos: saiDosQuartos.map((q) => q.name),
          saiuDosTransportes: saiDosTransportes.map((t) => t.name),
        };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  private handlerReturnAllEvents(events: any[], emPainel: boolean) {
    function transformData(events: Event[]) {
      return events.map((event: any) => {
        const data = {
          ...event,
          bedroom: event._count.bedrooms,
          team: event._count.Team,
          transport: event._count.transports,
          waitlist: event._count.waitlist,
          users: event._count.users,
          capacity: event.groupRoles.reduce(
            (acc: number, group: any) => acc + (group.capacity || 0),
            0,
          ),
        };
        delete data._count;
        delete data.groupRoles;
        // "ocultar vagas" vale para o catálogo; o painel administra os números
        if (!emPainel && event.data?.hideVacancies === true) {
          Object.assign(data, { users: null, waitlist: null, capacity: null });
        }
        return data;
      });
    }
    return transformData(events);
  }

  private handleformatUsers(data: any[], comFicha = false) {
    return data.map((item) => {
      /** 🔹 Agrupa roles por grupo */
      const groupsMap = new Map<string, any>();

      for (const rr of item.rolesRegistration) {
        const role = rr.role;
        const group = role.group;

        if (!groupsMap.has(group.id)) {
          groupsMap.set(group.id, {
            id: group.id,
            name: group.name,
            roles: [],
          });
        }

        groupsMap.get(group.id).roles.push({
          id: role.id,
          description: role.description,
          price: role.price,
          /** status do pagamento deste ingresso; nulo quando não há cobrança */
          paymentStatus: rr.payment?.status ?? null,
          /** pago sem dinheiro nenhum: gratuito ou 100% de desconto */
          pagoSemCobranca: !!rr.payment && pagoSemCobranca(rr.payment),
        });
      }

      /** 🔹 Quartos */
      const bedrooms = item.user.bedrooms.map((b) => ({
        id: b.bedrooms.id,
        name: b.bedrooms.name,
        capacity: b.bedrooms.capacity,
      }));

      /** 🔹 Times */
      const teams = item.user.TeamOnUsers.map((t) => ({
        id: t.team.id,
        name: t.team.name,
        capacity: t.team.capacity,
      }));

      // sem os campos da conta e, para quem não administra o evento, sem a
      // ficha de cuidado (ver `findUsers`)
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { bedrooms: _q, TeamOnUsers: _t, ...user } = paraLista(
        item.user,
        comFicha,
      );

      return {
        ...user,
        /** 🔹 Data/hora da inscrição no evento (não confundir com createdAt da conta) */
        registeredAt: item.createdAt,
        groupsRegistration: Array.from(groupsMap.values()),
        bedrooms,
        teams,
        /** 🔹 Liberação de menor de idade para este evento — ver MinorApprovalStatus */
        minorApprovalStatus: item.minorApprovalStatus,
        // o termo assinado tem o documento do responsável: ficha de cuidado
        signedTermUrl: comFicha ? item.signedTermUrl : null,
        minorApprovalReviewedById: item.minorApprovalReviewedById,
        minorApprovalReviewedAt: item.minorApprovalReviewedAt,
        minorApprovalRejectionReason: item.minorApprovalRejectionReason,
        guardianAtEvent: item.guardianAtEvent,
      };
    });
  }
  private handleformatUsersWaitlist(data: any[]) {
    const positionsByGroup = new Map<string, number>();

    return data.map((item) => {
      const rr = item.rolesRegistration;
      const role = {
        id: rr?.id,
        description: rr?.description,
        price: rr?.price,
      };
      const group = rr?.group;
      const groupId = group?.id ?? 'without-group';
      const position = (positionsByGroup.get(groupId) ?? 0) + 1;

      positionsByGroup.set(groupId, position);

      return {
        ...item.user,
        waitlistId: item.id,
        waitlistCreatedAt: item.createdAt,
        waitlistPosition: position,
        roleRegistrationId: item.roleRegistrationId,
        groupsRegistration: [
          {
            id: group?.id,
            name: group?.name,
            roles: [role],
          },
        ],
      };
    });
  }
  /**
   * Só devolve a URL se for http(s) — impede que valores gravados em `event.data`
   * (ex.: `javascript:...`) virem atributo de link/imagem no e-mail.
   */
  private safeImageUrl(url: unknown): string {
    if (typeof url !== 'string' || !url) return '';

    try {
      const parsed = new URL(url);

      return parsed.protocol === 'https:' || parsed.protocol === 'http:'
        ? url
        : '';
    } catch {
      return '';
    }
  }

  /**
   * A URL do Storage é estável (o upload sempre grava no mesmo path), então ela
   * sozinha não distingue a logo nova da antiga. O `updateAt` do evento entra na
   * chave para que qualquer edição invalide a imagem em todas as réplicas — o
   * cache é de processo, e só a réplica que atendeu o PUT saberia apagá-lo.
   */
  private imageCacheKey(url: string, version?: string): string {
    return version ? `${url}#${version}` : url;
  }

  private getCachedImage(key: string): string | null | undefined {
    const cached = this.imageCache.get(key);

    if (!cached) return undefined;

    if (cached.expiresAt <= Date.now()) {
      this.imageCache.delete(key);
      return undefined;
    }

    return cached.value;
  }

  private setCachedImage(
    key: string,
    value: string | null,
    ttlMs: number = IMAGE_CACHE_TTL_MS,
  ) {
    if (this.imageCache.size >= IMAGE_CACHE_MAX_ENTRIES) {
      const oldestKey = this.imageCache.keys().next().value;
      if (oldestKey) this.imageCache.delete(oldestKey);
    }

    this.imageCache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  /**
   * Baixa a imagem e devolve como data URI. Custa ~1,5s por imagem em cache
   * frio: o endpoint `?alt=media` do Firebase Storage tem TTFB de ~1,1s mesmo
   * para arquivos de poucos KB. Por isso só é chamado sob demanda — ver
   * `findOne`.
   *
   * @param version identificador da versão da imagem para a chave do cache.
   */
  private async getLogoImgFromUrl(
    logoUrl?: string,
    version?: string,
  ): Promise<string | null> {
    if (!logoUrl) return null;

    const cacheKey = this.imageCacheKey(logoUrl, version);

    const cached = this.getCachedImage(cacheKey);
    if (cached !== undefined) return cached;

    if (!podeBaixarImagem(logoUrl)) {
      this.logger.warn(`URL de imagem bloqueada: ${logoUrl}`);
      this.setCachedImage(cacheKey, null);
      return null;
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      IMAGE_FETCH_TIMEOUT_MS,
    );

    try {
      // confere cada redirect antes de segui-lo (ver `buscarImagem`)
      const response = await buscarImagem(logoUrl, controller.signal);

      if (!response?.ok) {
        this.setCachedImage(cacheKey, null);
        return null;
      }

      const contentType = response.headers.get('content-type') ?? 'image/png';

      if (!contentType.toLowerCase().startsWith('image/')) {
        this.setCachedImage(cacheKey, null);
        return null;
      }

      const buffer = Buffer.from(await response.arrayBuffer());

      if (buffer.byteLength > IMAGE_FETCH_MAX_BYTES) {
        this.logger.warn(
          `Imagem acima do limite (${buffer.byteLength} bytes): ${logoUrl}`,
        );
        this.setCachedImage(cacheKey, null);
        return null;
      }

      const dataUri = `data:${contentType};base64,${buffer.toString('base64')}`;
      this.setCachedImage(cacheKey, dataUri);

      return dataUri;
    } catch (error) {
      // sem cachear aqui, todo erro de rede vira um fetch novo (e lento) por
      // request; TTL curto porque a causa costuma ser transitória
      this.logger.warn(
        `Falha ao baixar imagem ${logoUrl}: ${
          error instanceof Error ? error.message : error
        }`,
      );
      this.setCachedImage(cacheKey, null, IMAGE_CACHE_ERROR_TTL_MS);

      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Logo e capa como data URI, baixadas em paralelo. Ver `handlerReturnEvent`. */
  private async buildEmbeddedImages(
    event: EventWithGroupRole,
    eventData: Record<string, any>,
  ) {
    const logoUrl =
      typeof eventData.logoUrl === 'string' ? eventData.logoUrl : undefined;
    const coverUrl =
      typeof eventData.coverUrl === 'string' ? eventData.coverUrl : undefined;

    // versão da imagem no cache: muda a cada edição do evento
    const version = event.updateAt?.getTime().toString();

    const [logoBase64, coverBase64] = await Promise.all([
      this.getLogoImgFromUrl(logoUrl, version),
      this.getLogoImgFromUrl(coverUrl, version),
    ]);

    return { logoBase64, coverBase64 };
  }

  /**
   * @param embedImages baixa logo e capa e devolve em `data.logoBase64` /
   * `data.coverBase64`. Só o gerador de PDF precisa disso (o `@react-pdf` não
   * busca imagem remota), e cada imagem custa ~1,5s em cache frio — então o
   * padrão é não embutir e as chaves nem aparecem na resposta. A UI usa
   * `data.logoUrl` / `data.coverUrl`, que o navegador carrega e cacheia sozinho.
   */
  private async handlerReturnEvent(
    event: EventWithGroupRole,
    embedImages = false,
    vendidos: Map<string, number> = new Map(),
  ) {
    const eventData = (event.data ?? {}) as Record<string, any>;

    const base64Data = embedImages
      ? await this.buildEmbeddedImages(event, eventData)
      : {};

    return {
      ...event,
      data: {
        ...eventData,
        ...base64Data,
      },
      groupRoles: event.groupRoles.map((group) => ({
        ...group,
        roles: group.roles.map((role) => {
          const { _count, ...rest } = role;

          return {
            ...rest,
            registered: _count?.EventOnUsers ?? 0,
            waitlisted: _count?.Waitlist ?? 0,
          };
        }),
      })),
      // `sold` para o painel (trava de remoção), `available` para a tela de
      // compra — nulo é sem limite
      products: event.products.map((produto) => ({
        ...produto,
        variants: produto.variants.map((variante) => {
          const sold = vendidos.get(variante.id) ?? 0;
          return {
            ...variante,
            sold,
            available: disponivel(variante.stock, sold),
          };
        }),
      })),
    };
  }

  /**
   * Unidades reservadas por variante do evento: a soma dos itens de
   * pagamentos que ainda valem. Não há contador gravado, e é de propósito —
   * cancelar, estornar ou remover a inscrição devolve a unidade sem que algum
   * caminho do código precise lembrar de devolver.
   */
  async vendidosPorVariante(
    eventId: string,
    tx: PrismaService | Prisma.TransactionClient = this.prisma,
    variantIds?: string[],
  ) {
    const linhas = await tx.paymentProductItem.groupBy({
      by: ['variantId'],
      where: {
        variant: { product: { eventId } },
        ...(variantIds && { variantId: { in: variantIds } }),
        // a intenção (inscrição só com pagamento) não reserva: só o pago conta
        payment: {
          status: { notIn: STATUS_QUE_LIBERAM_ESTOQUE },
          intentEventId: null,
        },
      },
      _sum: { quantity: true },
    });

    return new Map(
      linhas.map((linha) => [linha.variantId, linha._sum.quantity ?? 0]),
    );
  }

  /**
   * O diff de produtos da edição, no mesmo formato do de grupos: remove o que
   * sumiu, atualiza o que veio com id e cria o que veio sem.
   *
   * Produto ou variante que já teve item comprado não sai — nem com a compra
   * cancelada. A linha do item aponta para a variante (e o banco trava com
   * Restrict), e é ela que diz o que a pessoa escolheu.
   */
  private async operacoesDeProdutos(
    eventId: string,
    recebidos: ProdutoRecebido[],
  ): Promise<Prisma.PrismaPromise<unknown>[]> {
    validarProdutos(recebidos);

    const atuais = await this.prisma.eventProduct.findMany({
      where: { eventId },
      include: {
        variants: { include: { _count: { select: { items: true } } } },
      },
    });

    const atuaisPorId = new Map(atuais.map((produto) => [produto.id, produto]));
    const idsRecebidos = new Set(recebidos.map((p) => p.id).filter(Boolean));
    const ops: Prisma.PrismaPromise<unknown>[] = [];

    for (const produto of atuais) {
      if (idsRecebidos.has(produto.id)) continue;

      if (produto.variants.some((variante) => variante._count.items > 0)) {
        throw new BadRequestException(
          `O produto "${produto.name}" já foi comprado e não pode ser removido`,
        );
      }

      ops.push(this.prisma.eventProduct.delete({ where: { id: produto.id } }));
    }

    for (const produto of recebidos) {
      const dados = {
        name: produto.name.trim(),
        description: produto.description?.trim() || null,
        price: produto.price,
      };

      if (!produto.id) {
        ops.push(
          this.prisma.eventProduct.create({
            data: {
              ...dados,
              eventId,
              images: validarFotos(produto.images) ?? [],
              variants: {
                create: produto.variants.map((variante) => ({
                  name: variante.name.trim(),
                  stock: variante.stock ?? null,
                })),
              },
            },
          }),
        );
        continue;
      }

      const atual = atuaisPorId.get(produto.id);

      /**
       * Mesmo cuidado das regras: o id vem do corpo, e sem conferir que o
       * produto é deste evento um admin mudaria preço e foto de produto de
       * outra igreja mandando o id dele.
       */
      if (!atual) {
        throw new BadRequestException('Produto não pertence a este evento');
      }

      const fotos = validarFotos(produto.images);

      ops.push(
        this.prisma.eventProduct.update({
          where: { id: atual.id },
          data: { ...dados, ...(fotos !== undefined && { images: fotos }) },
        }),
      );

      const variantesAtuais = new Map(atual.variants.map((v) => [v.id, v]));
      const idsDeVariantes = new Set(
        produto.variants.map((v) => v.id).filter(Boolean),
      );

      for (const variante of atual.variants) {
        if (idsDeVariantes.has(variante.id)) continue;

        if (variante._count.items > 0) {
          throw new BadRequestException(
            `A variante "${variante.name}" de "${atual.name}" já foi comprada e não pode ser removida`,
          );
        }

        ops.push(
          this.prisma.eventProductVariant.delete({
            where: { id: variante.id },
          }),
        );
      }

      for (const variante of produto.variants) {
        const dadosDaVariante = {
          name: variante.name.trim(),
          stock: variante.stock ?? null,
        };

        if (!variante.id) {
          ops.push(
            this.prisma.eventProductVariant.create({
              data: { ...dadosDaVariante, productId: atual.id },
            }),
          );
          continue;
        }

        if (!variantesAtuais.has(variante.id)) {
          throw new BadRequestException('Variante não pertence a este produto');
        }

        ops.push(
          this.prisma.eventProductVariant.update({
            where: { id: variante.id },
            data: dadosDaVariante,
          }),
        );
      }
    }

    return ops;
  }

  // private async saveLogosFirebase(
  //   eventId: string,
  //   logoFile: Express.Multer.File,
  //   coverFile: Express.Multer.File,
  // ): Promise<{ coverUrl: string | null; logoUrl: string | null }> {
  //   const bucket = admin.storage().bucket();
  //   let logoUrl = null;
  //   let coverUrl = null;

  //   if (logoFile) {
  //     const logoPath = `events/${eventId}/logo/logo.svg`;
  //     const bucketName = admin.storage().bucket().name;

  //     const logoBucket = bucket.file(logoPath);
  //     await logoBucket.save(logoFile.buffer, {
  //       contentType: logoFile.mimetype,
  //     });

  //     const logoPublicPath = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(
  //       logoPath,
  //     )}?alt=media`;
  //     logoUrl = logoPublicPath;
  //   }
  //   if (coverFile) {
  //     const coverPath = `events/${eventId}/cover/cover.${
  //       coverFile.mimetype.split('/')[1]
  //     }`;
  //     const bucketName = admin.storage().bucket().name;
  //     const coverBucket = bucket.file(coverPath);
  //     await coverBucket.save(coverFile.buffer, {
  //       contentType: coverFile.mimetype,
  //     });

  //     const coverPublicPath = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(
  //       coverPath,
  //     )}?alt=media`;
  //     coverUrl = coverPublicPath;
  //   }
  //   return { coverUrl, logoUrl };
  // }

  /** Link do grupo é opcional: string vazia vira null no banco */
  private normalizeGroupLink(link?: string | null) {
    return link?.trim() || null;
  }

  /**
   * Garante que não exista outro evento com o mesmo nome (ignorando
   * maiúsculas/minúsculas e espaços nas pontas).
   */
  private async ensureEventNameIsAvailable(
    name: string,
    options: { ignoreEventId?: string; tx?: Prisma.TransactionClient } = {},
  ) {
    const client = options.tx ?? this.prisma;

    const existing = await client.event.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        ...(options.ignoreEventId
          ? { id: { not: options.ignoreEventId } }
          : {}),
      },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException('Já existe um evento com esse nome!');
    }
  }

  async create(data: EventDto, requesterId?: string) {
    // valida os arquivos antes de criar qualquer registro
    const coverExtension = data.coverFile
      ? resolveImageExtension(data.coverFile)
      : null;
    const logoExtension = data.logoFile
      ? resolveImageExtension(data.logoFile)
      : null;
    // só valida — o termo não sobe para o Storage, então não precisa de
    // extensão para montar path nenhum (ver comentário mais abaixo)
    if (data.termFile) resolveDocumentExtension(data.termFile);

    const name = data.name?.trim();

    if (!name) {
      throw new BadRequestException('O nome do evento é obrigatório');
    }

    /**
     * A igreja do evento sai dos vínculos de quem está criando: quem administra
     * uma só nem escolhe, quem administra duas precisa dizer qual. O super
     * admin não tem vínculo e escolhe entre todas.
     */
    let churchId: string | undefined;
    if (requesterId) {
      const requester = await this.prisma.user.findUnique({
        where: { id: requesterId },
        select: SELECT_TENANT,
      });

      if (!requester) {
        throw new NotFoundException('Usuário não encontrado');
      }

      if (isSuperAdmin(requester)) {
        churchId = data.churchId;
      } else {
        const minhas = churchIdsComPerfil(requester, [Role.ADMIN]);

        if (!minhas.length) {
          throw new ForbiddenException(
            'Você não administra nenhuma igreja para criar eventos',
          );
        }

        if (data.churchId && !minhas.includes(data.churchId)) {
          throw new ForbiddenException(
            'Você não administra a igreja escolhida',
          );
        }

        churchId =
          data.churchId ?? (minhas.length === 1 ? minhas[0] : undefined);

        if (!churchId) {
          throw new BadRequestException(
            'Escolha em qual das suas igrejas o evento será criado',
          );
        }
      }

      if (!churchId) {
        throw new BadRequestException(
          'Evento deve estar vinculado a uma igreja',
        );
      }

      // sem isto o `create` estoura violação de chave estrangeira do Prisma,
      // que sobe como 500 em vez de dizer que a igreja não existe
      const church = await this.prisma.church.findUnique({
        where: { id: churchId },
        select: { id: true },
      });

      if (!church) {
        throw new BadRequestException('Igreja não encontrada');
      }

      // o plano da igreja precisa ter Eventos (a rota não sabe a igreja: quem
      // administra uma só nem a manda). Dev e super admin veem todos os módulos
      if (!isSuperAdmin(requester)) {
        await exigirModulo(this.prisma, churchId, ChurchModule.EVENTS);
      }
    }

    if (!churchId) {
      throw new BadRequestException('Evento deve estar vinculado a uma igreja');
    }

    // antes de qualquer escrita: produto mal cadastrado não pode deixar um
    // evento pela metade, nem subir como erro 500 lá de dentro da transação
    validarProdutos(data.products ?? []);
    (data.products ?? []).forEach((produto) => validarFotos(produto.images));
    await this.validarEquipe(data);

    try {
      data.endDate = new Date(data.endDate);
      data.startDate = new Date(data.startDate);

      // quem entrar na equipe é avisado depois que o evento existir
      let avisosDaEquipe: AvisoDeAcesso[] = [];

      // 1. Cria o evento primeiro (sem upload).
      // A verificação de nome duplicado roda dentro da transaction em modo
      // Serializable para que dois cliques seguidos não criem eventos repetidos.
      const event = await this.prisma.$transaction(
        async (tx) => {
          await this.ensureEventNameIsAvailable(name, { tx });

          const criado = await tx.event.create({
            data: {
              type: data.type,
              endDate: data.endDate,
              startDate: data.startDate,
              name,
              data: data.data as Prisma.JsonObject,
              churchId,
              groupRoles: {
                create: data.groupRoles?.map((gr, position) => ({
                  name: gr.name,
                  position,
                  capacity: gr.capacity,
                  link: this.normalizeGroupLink(gr.link),
                  ...janelaRecebida(gr),
                  roles: {
                    create: gr.roles.map((r) => ({
                      price: r.price,
                      description: r.description,
                    })),
                  },
                })),
              },
              products: {
                create: (data.products ?? []).map((produto) => ({
                  name: produto.name.trim(),
                  description: produto.description?.trim() || null,
                  price: produto.price,
                  images: validarFotos(produto.images) ?? [],
                  variants: {
                    create: produto.variants.map((variante) => ({
                      name: variante.name.trim(),
                      stock: variante.stock ?? null,
                    })),
                  },
                })),
              },
              groupLink: data.groupLink,
              status: data.status ?? EventStatus.ACTIVE,
            },
          });
          avisosDaEquipe = await this.gravarEquipe(
            tx,
            criado.id,
            data,
            requesterId,
          );
          if (data.certificate) {
            await tx.eventCertificate.create({
              data: {
                eventId: criado.id,
                ...certificadoParaGravar(data.certificate),
              },
            });
          }
          return criado;
        },
        { isolationLevel: 'Serializable' },
      );

      // 2. Uploads fora da transaction

      const [coverResult, logoResult] = await Promise.all([
        data.coverFile
          ? uploadImageFirebase(
              data.coverFile,
              `events/${event.id}/cover/cover.${coverExtension}`,
            )
          : null,

        data.logoFile
          ? uploadImageFirebase(
              data.logoFile,
              `events/${event.id}/logo/logo.${logoExtension}`,
            )
          : null,
      ]);

      const coverUrl = coverResult?.url ?? null;
      const logoUrl = logoResult?.url ?? null;

      /**
       * O termo fica salvo como base64 direto no banco, e não no Storage —
       * são poucos arquivos por evento, e assim abrir o termo depois não
       * depende de uma URL externa. Upload para o Storage seria:
       *
       * const termResult = data.termFile
       *   ? await uploadImageFirebase(
       *       data.termFile,
       *       `events/${event.id}/term/term.${termExtension}`,
       *     )
       *   : null;
       * const minorTermUrl = termResult?.url ?? null;
       */
      const minorTermUrl = data.termFile ? fileToDataUri(data.termFile) : null;

      const dataDoEvento = (data.data as Prisma.JsonObject) ?? {};
      const jsonData: Prisma.JsonObject = {
        ...dataDoEvento,
        ...(dataDoEvento.modules !== undefined
          ? { modules: normalizarModulos(dataDoEvento.modules) }
          : {}),
        showQuadrante: normalizarMostrarQuadrante(dataDoEvento.showQuadrante),
        minorAgeLimit: idadeDoTermo(dataDoEvento),
        coverUrl,
        logoUrl,
        minorTermUrl,
      };

      // 3. Atualiza o evento com URLs
      const updatedEvent = await this.prisma.event.update({
        where: { id: event.id },
        data: {
          data: jsonData,
        },
      });

      this.avisarEquipe(event.id, avisosDaEquipe);
      // aberto ao público já na criação: os membros da igreja ficam sabendo
      if (updatedEvent.status === EventStatus.ACTIVE) {
        await notificarEvento(this.prisma, event.id, requesterId);
      }

      return updatedEvent;
    } catch (error) {
      // erros de negócio (ex.: nome duplicado) devem chegar ao front como estão
      if (error instanceof HttpException) {
        throw error;
      }

      // duas criações simultâneas com o mesmo nome: o Postgres aborta uma delas
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      ) {
        throw new ConflictException(
          'Outro evento com esse nome está sendo criado neste momento. Tente novamente.',
        );
      }

      this.logger.error(
        'Falha ao criar evento',
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException();
    }
  }

  /**
   * Relatório de inscrições (picos e tempo até esgotar) dos grupos pedidos;
   * sem `grupoIds`, de todos. A igreja já foi conferida pelo
   * `EventTenantGuard`, e o filtro por `eventId` impede id de grupo de outro
   * evento. Contas em `montarRelatorio`.
   */
  async relatorioDeInscricoes(eventId: string, grupoIds?: string[]) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
      },
    });
    if (!event) throw new NotFoundException('Evento não encontrado');

    const grupos = await this.prisma.groupRoles.findMany({
      where: {
        eventId,
        ...(grupoIds?.length ? { id: { in: grupoIds } } : {}),
      },
      select: {
        id: true,
        name: true,
        capacity: true,
        opensAt: true,
        closesAt: true,
      },
      orderBy: [{ position: 'asc' }, { name: 'asc' }],
    });
    if (!grupos.length) {
      throw new BadRequestException('Escolha ao menos um grupo do evento');
    }
    const ids = grupos.map((g) => g.id);

    const [inscricoes, espera] = await Promise.all([
      this.prisma.eventOnUsersRolesRegistration.findMany({
        where: { eventId, role: { groupId: { in: ids } } },
        select: {
          userId: true,
          createdAt: true,
          waitlistedAt: true,
          role: { select: { groupId: true } },
        },
      }),
      this.prisma.waitlist.findMany({
        where: { eventId, rolesRegistration: { groupId: { in: ids } } },
        select: {
          createdAt: true,
          rolesRegistration: { select: { groupId: true } },
        },
      }),
    ]);

    return {
      evento: event,
      todosOsGrupos: !grupoIds?.length,
      ...montarRelatorio(
        grupos,
        inscricoes.map((i) => ({
          userId: i.userId,
          createdAt: i.createdAt,
          waitlistedAt: i.waitlistedAt,
          groupId: i.role.groupId,
        })),
        espera.map((e) => ({
          createdAt: e.createdAt,
          groupId: e.rolesRegistration!.groupId,
        })),
      ),
    };
  }

  /** O relatório de inscrições em PDF, desenhado pelo Chrome da fila */
  async relatorioDeInscricoesPdf(eventId: string, grupoIds?: string[]) {
    // sob demanda: o puppeteer é ESM e pesado, e este serviço é carregado por
    // muita coisa (inclusive os testes) que nunca gera PDF. Caminho relativo:
    // o atalho `src/` não é reescrito no import dinâmico do build
    const { imprimir, prepararNavegador } = await import('../pdf/navegador');
    const [{ evento, todosOsGrupos, ...relatorio }] = await Promise.all([
      this.relatorioDeInscricoes(eventId, grupoIds),
      prepararNavegador(),
    ]);
    const doPdf = {
      name: evento.name,
      periodo: periodoPorExtenso(evento.startDate, evento.endDate),
    };

    const [faixa, paginas] = await Promise.all([
      imprimir(htmlDaFaixa(doPdf)),
      imprimir(htmlDoRelatorio(relatorio, todosOsGrupos, new Date())),
    ]);
    const final = await PDFDocument.create();
    final.setTitle(`Relatório de inscrições · ${evento.name}`);
    const [fundo] = await final.embedPdf(faixa);
    await juntarSobreFundo(final, fundo, paginas);

    const slug = evento.name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();

    return {
      buffer: Buffer.from(await final.save()),
      fileName: `relatorio-de-inscricoes-${slug || 'evento'}.pdf`,
    };
  }

  /**
   * Um evento novo com as configurações de outro: dados e textos, grupos e
   * ingressos, loja, certificado e a estrutura de quartos, equipes e
   * transportes — vazia. Inscrições, lista de espera, pagamentos, check-in,
   * notícias e tesouraria ficam no original. A equipe do evento (admins e
   * tesoureiros) também fica: entrar nela dispara e-mail de acesso, e clonar
   * não deve avisar ninguém — quem precisar é posto na edição.
   *
   * Passa pelo `create`, e com ele pelas mesmas travas: só quem administra a
   * igreja do original (ou o super admin) clona, o plano precisa ter Eventos e
   * o nome não pode repetir. Nasce inativo: ninguém é avisado de um evento que
   * o admin ainda vai revisar. As janelas de inscrição dos grupos andam junto
   * com o início: o lote que abria 30 dias antes continua abrindo 30 dias antes.
   */
  async clonar(idOrigem: string, dto: ClonarEventoDto, requesterId: string) {
    const origem = await this.prisma.event.findUnique({
      where: { id: idOrigem },
      include: {
        groupRoles: {
          include: { roles: true },
          orderBy: [{ position: 'asc' }, { name: 'asc' }],
        },
        products: { include: { variants: true } },
        certConfig: true,
        bedrooms: true,
        Team: true,
        transports: true,
      },
    });
    if (!origem) throw new NotFoundException('Evento não encontrado');

    const deslocamento =
      new Date(dto.startDate).getTime() - origem.startDate.getTime();
    const mover = (data: Date | null) =>
      data && new Date(data.getTime() + deslocamento).toISOString();

    const {
      coverUrl,
      logoUrl,
      logoUrlInverted,
      minorTermUrl = null,
      ...dados
    } = (origem.data ?? {}) as Record<string, any>;

    const novo = await this.create(
      {
        name: dto.name,
        startDate: dto.startDate,
        endDate: dto.endDate,
        type: origem.type,
        status: EventStatus.INACTIVE,
        groupLink: origem.groupLink,
        churchId: origem.churchId,
        data: dados,
        groupRoles: origem.groupRoles.map((grupo) => ({
          name: grupo.name,
          capacity: grupo.capacity,
          link: grupo.link,
          active: grupo.active,
          opensAt: mover(grupo.opensAt),
          closesAt: mover(grupo.closesAt),
          roles: grupo.roles.map(({ price, description }) => ({
            price,
            description,
          })),
        })),
        products: origem.products.map((produto) => ({
          name: produto.name,
          description: produto.description,
          price: produto.price,
          images: produto.images,
          variants: produto.variants.map(({ name, stock }) => ({
            name,
            stock,
          })),
        })),
        certificate: origem.certConfig && {
          enabled: origem.certConfig.enabled,
          workload: origem.certConfig.workload,
          signers: origem.certConfig.signers,
        },
      } as unknown as EventDto,
      requesterId,
    );

    // a capa e a logo ganham cópia própria no Storage (ver `copiarNoStorage`)
    const de = `events/${origem.id}/`;
    const para = `events/${novo.id}/`;
    const [capa, logo, logoInvertida] = await Promise.all(
      [coverUrl, logoUrl, logoUrlInverted].map((url) =>
        copiarNoStorage(url, de, para),
      ),
    );

    const estrutura = (itens: typeof origem.bedrooms) =>
      itens.map(({ name, capacity, note, tag, groupTags }) => ({
        eventId: novo.id,
        name,
        capacity,
        note,
        tag,
        groupTags,
      }));

    const [atualizado] = await this.prisma.$transaction([
      this.prisma.event.update({
        where: { id: novo.id },
        data: {
          data: {
            ...(novo.data as Prisma.JsonObject),
            coverUrl: capa,
            logoUrl: logo,
            logoUrlInverted: logoInvertida,
            minorTermUrl,
          },
        },
      }),
      this.prisma.bedrooms.createMany({ data: estrutura(origem.bedrooms) }),
      this.prisma.transport.createMany({
        data: estrutura(origem.transports),
      }),
      this.prisma.team.createMany({
        data: origem.Team.map(({ name, capacity, note }) => ({
          eventId: novo.id,
          name,
          capacity,
          note,
        })),
      }),
    ]);

    return atualizado;
  }

  async findInsightsEvents(requesterId?: string) {
    const requester = requesterId
      ? await this.prisma.user.findUnique({
          where: { id: requesterId },
          select: SELECT_TENANT,
        })
      : null;

    // os números do painel são das igrejas de quem está olhando
    const churchIds = tenantChurchIds(requester, ADMIN_AREA_ROLES);

    const events = await this.prisma.event.findMany({
      where: churchIds ? { churchId: { in: churchIds } } : {},
      select: {
        id: true,
        status: true,
        startDate: true,
        users: {
          select: {
            createdAt: true,
            user: {
              select: {
                worker: true,
              },
            },
          },
        },
      },
    });

    if (!events.length) {
      return {
        totalEvents: 0,
        totalEventsActive: 0,
        timeToFillHours: 0,
        timeToFillWorkerHours: 0,
        eventsInCurrentQuarter: 0,
      };
    }

    // 📊 Eventos por trimestre
    const trimestres = [0, 0, 0, 0];

    events.forEach((event) => {
      const month = new Date(event.startDate).getMonth();
      const quarter = Math.floor(month / 3);
      trimestres[quarter]++;
    });

    const totalEventos = trimestres.reduce((acc, val) => acc + val, 0);
    const eventsInCurrentQuarter = Number((totalEventos / 4).toFixed(2));

    // 📌 Totais
    const totalEvents = events.length;
    const totalEventsActive = events.filter(
      (e) => e.status === EventStatus.ACTIVE,
    ).length;

    // ⏱ Calcula tempo entre primeiro e último inscrito
    function getTimeToFill(users: { createdAt: Date }[]): number | null {
      if (users.length < 2) return null;

      let min = Infinity;
      let max = -Infinity;

      for (const u of users) {
        const t = new Date(u.createdAt).getTime();
        if (t < min) min = t;
        if (t > max) max = t;
      }

      return (max - min) / (1000 * 60 * 60);
    }

    let totalTimeUser = 0;
    let totalTimeWorker = 0;
    let countUser = 0;
    let countWorker = 0;

    events.forEach((event) => {
      const commonUsers = event.users.filter((u) => !u.user.worker);
      const workers = event.users.filter((u) => u.user.worker);

      const timeUser = getTimeToFill(commonUsers);
      const timeWorker = getTimeToFill(workers);

      if (timeUser !== null) {
        totalTimeUser += timeUser;
        countUser++;
      }

      if (timeWorker !== null) {
        totalTimeWorker += timeWorker;
        countWorker++;
      }
    });

    return {
      totalEvents,
      totalEventsActive,
      timeToFillHours: countUser
        ? Number((totalTimeUser / countUser).toFixed(2))
        : 0,
      timeToFillWorkerHours: countWorker
        ? Number((totalTimeWorker / countWorker).toFixed(2))
        : 0,
      eventsInCurrentQuarter,
    };
  }

  /** Barra quem não pode enxergar o evento — evento de teste responde 404 */
  /**
   * Inscrever é ato do próprio inscrito. Quem inscreve outra pessoa está
   * operando o painel, e para isso precisa ser do painel — sem esta checagem
   * bastava trocar o id na URL para pôr qualquer um em qualquer evento, com
   * vaga ocupada, cobrança gerada e e-mail de confirmação no nome dele.
   *
   * A igreja do evento já foi conferida pelo `EventTenantGuard`.
   */
  /**
   * Inscrever (ou comprar, anexar termo) em nome de outra pessoa é trabalho de
   * painel, e só para quem já está no cadastro da igreja de quem pede — o
   * mesmo recorte da lista de usuários, de onde a tela tira a pessoa.
   *
   * Sem essa segunda condição, o admin da igreja A inscrevia qualquer pessoa
   * pelo id num evento da A e, com isso, a trazia para o próprio escopo: daí
   * lia o cadastro completo dela. Foi metade do caminho da tomada de conta
   * corrigida em 09/10/2026 (ver `docs/usuarios.md`).
   */
  private async assertPodeInscrever(
    requesterId: string,
    userId: string,
    eventId: string,
  ) {
    if (requesterId === userId) return;

    const requester = await this.prisma.user.findUnique({
      where: { id: requesterId },
      select: SELECT_TENANT,
    });

    // o admin deste evento inscreve quem está no cadastro da igreja dele
    const doAdmin = (await adminDoEvento(this.prisma, requesterId, eventId))
      ? await this.prisma.event.findUnique({
          where: { id: eventId },
          select: { churchId: true },
        })
      : null;

    // o perfil efetivo, e não o gravado (que pode estar atrasado)
    if (
      !doAdmin &&
      !ADMIN_AREA_ROLES.includes(perfilEfetivo(requester) as Role)
    ) {
      throw new ForbiddenException(
        'Você só pode inscrever a si mesmo neste evento',
      );
    }

    if (isSuperAdmin(requester)) return;

    const noCadastro = await this.prisma.user.findFirst({
      where: {
        id: userId,
        ...(doAdmin
          ? pessoasDasIgrejas([doAdmin.churchId])
          : userChurchScope(requester)),
      },
      select: { id: true },
    });

    if (!noCadastro) {
      throw new ForbiddenException(
        'Esta pessoa não está no cadastro da sua igreja',
      );
    }
  }

  /**
   * O termo do evento é condição para a inscrição existir.
   *
   * Vale para quem se inscreve — inclusive admin inscrevendo a si mesmo. Admin
   * inscrevendo outra pessoa pelo painel passa direto: ninguém aceita termo em
   * nome de terceiro, e a inscrição fica sem carimbo de aceite.
   *
   * Devolve se há aceite a registrar.
   */
  private async assertTermoAceito(
    eventId: string,
    requesterId: string,
    userId: string,
    acceptedTerms?: boolean,
  ): Promise<boolean> {
    if (requesterId !== userId) return false;

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { data: true },
    });

    if (!exigeAceiteDeTermo(event?.data)) return false;

    if (acceptedTerms !== true) {
      throw new BadRequestException(
        'É preciso aceitar os termos do evento para se inscrever',
      );
    }

    return true;
  }

  private async assertEventIsVisible(eventId: string, requesterId?: string) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      // a igreja vem junto: o ensaio é da igreja, não do perfil efetivo — e
      // igreja em teste esconde os eventos dela como se fossem ensaio
      select: {
        status: true,
        churchId: true,
        church: { select: { status: true } },
      },
    });

    if (!event) {
      throw new NotFoundException('Event does not exist');
    }

    if (
      event.status !== EventStatus.TEST &&
      event.church?.status !== ChurchStatus.TEST
    ) {
      return;
    }

    /**
     * Perfil lido do banco, e não do JWT: o token dura 24h, então um admin
     * rebaixado continuaria enxergando o ensaio até ele expirar. Mesma escolha
     * do `RolesGuard`.
     */
    const requester = requesterId
      ? await this.prisma.user.findUnique({
          where: { id: requesterId },
          select: SELECT_TENANT,
        })
      : null;

    if (
      !podeVerEventoEmTeste(requester, event.churchId) &&
      // o admin deste evento enxerga o ensaio dele
      !(requesterId && (await adminDoEvento(this.prisma, requesterId, eventId)))
    ) {
      throw new NotFoundException('Event does not exist');
    }
  }

  /**
   * @param requesterId usuário autenticado que pediu a lista. Evento em teste
   * é ensaio de configuração, então some da lista de quem não é admin.
   * @param emPainel lista do painel administrativo, recortada pela igreja de
   * quem pediu. Na área do usuário o admin é um inscrito como outro qualquer:
   * navega pelo catálogo inteiro, de todas as igrejas.
   */
  async findAll(
    filters?: Partial<EventDto>,
    requesterId?: string,
    emPainel = false,
  ) {
    const requester = requesterId
      ? await this.prisma.user.findUnique({
          where: { id: requesterId },
          select: SELECT_TENANT,
        })
      : null;

    const igrejasDoPainel = tenantChurchIds(requester, ADMIN_AREA_ROLES);
    /**
     * No painel entram os eventos das igrejas que a pessoa administra e os
     * de que ela é tesoureira (`EventTreasurer`). Quem não administra igreja
     * nenhuma — o tesoureiro de evento — fica só com os dele, e não com o
     * catálogo inteiro.
     */
    const doTesoureiro =
      emPainel && requesterId
        ? (await eventosDoTesoureiro(this.prisma, requesterId)).map(
            (vinculo) => vinculo.event.id,
          )
        : [];
    // e os de que ela é admin (`EventAdmin`), ensaio inclusive
    const doAdmin =
      emPainel && requesterId
        ? (await eventosDoAdmin(this.prisma, requesterId)).map(
            (vinculo) => vinculo.event.id,
          )
        : [];
    const churchFilter =
      emPainel && !isSuperAdmin(requester)
        ? {
            OR: [
              { churchId: { in: igrejasDoPainel ?? [] } },
              { id: { in: doTesoureiro } },
              { id: { in: doAdmin } },
            ],
            // fora do plano o evento some do painel (o `ModuloGuard` já
            // recusa abri-lo); os dados continuam guardados
            church: { plan: { modules: { has: ChurchModule.EVENTS } } },
          }
        : {};

    // ensaio de configuração só aparece para quem administra aquela igreja
    // (ou aquele evento)
    //
    // Filtro vazio (super admin) não entra no `OR`: o Prisma descarta o `{}`
    // ali dentro, e o `OR` ficava só com os eventos de que ele é admin. Foi o
    // que fez o DEV que é admin de um evento enxergar só esse evento no painel.
    const ensaio = filtroDeEventoEmTeste(requester);
    const testFilter =
      doAdmin.length && Object.keys(ensaio).length
        ? { OR: [ensaio, { id: { in: doAdmin } }] }
        : ensaio;

    const events = await this.prisma.event
      .findMany({
        where: {
          name: { contains: filters?.name || undefined },
          // em `AND`: os dois filtros usam `OR`, e espalhados um apagava o
          // outro
          AND: [testFilter, churchFilter],
        },
        select: {
          id: true,
          type: true,
          name: true,
          startDate: true,
          endDate: true,
          status: true,
          data: true,
          // o super admin vê evento de todas as igrejas na mesma lista; sem o
          // nome junto não dá para saber de quem é cada um. A situação vai
          // junto porque o filtro de igrejas da home só oferece as ativas
          church: { select: { id: true, name: true, status: true } },
          groupRoles: {
            select: {
              capacity: true,
            },
          },
          _count: {
            select: {
              waitlist: true,
              bedrooms: true,
              Team: true,
              // a coluna Módulos da lista do painel mostra os três
              transports: true,
              users: true,
            },
          },
        },
      })
      .then((events) => this.handlerReturnAllEvents(events, emPainel));

    return events;
  }

  /**
   * @param requesterId usuário autenticado que abriu o evento. Ver `findAll`.
   * @param options.embedImages inclui logo e capa em base64 na resposta. Custa
   * ~1,5s por imagem em cache frio, então só quem gera PDF deve pedir — ver
   * `handlerReturnEvent`.
   * @param options.emPainel abertura pelo painel; na área do usuário o evento
   * de qualquer igreja abre normalmente, como para qualquer inscrito.
   */
  async findOne(
    id: string,
    requesterId?: string,
    options: { embedImages?: boolean; emPainel?: boolean } = {},
  ) {
    try {
      const requester = requesterId
        ? await this.prisma.user.findUnique({
            where: { id: requesterId },
            select: SELECT_TENANT,
          })
        : null;

      /**
       * `?painel=true` de quem não entra no painel vale como catálogo. Até
       * 30/11/2026 o parâmetro bastava: qualquer logado recebia a equipe do
       * evento (com os e-mails) e os links dos grupos de WhatsApp.
       */
      const emPainel =
        !!options.emPainel &&
        (ADMIN_AREA_ROLES.includes(perfilEfetivo(requester) as Role) ||
          (!!requesterId &&
            (!!(await tesoureiroDoEvento(this.prisma, requesterId, id)) ||
              (await adminDoEvento(this.prisma, requesterId, id)))));

      const event = await this.prisma.event.findUnique({
        where: { id },
        include: {
          // O plano da igreja dona do evento diz se ela cobra online (módulo
          // Eventos). A tela de inscrição decide por ele se oferece
          // pagamento ou confirma direto. O nome vai no cabeçalho das
          // planilhas exportadas da página
          church: { select: { name: true, status: true, ...SELECT_MODULOS } },
          groupRoles: {
            include: {
              roles: {
                include: {
                  _count: { select: { EventOnUsers: true, Waitlist: true } },
                },
              },
            },
            orderBy: [{ position: 'asc' }, { name: 'asc' }],
          },
          products: {
            include: { variants: { orderBy: { name: 'asc' } } },
            orderBy: { createdAt: 'asc' },
          },
          // a equipe do evento, para o formulário de edição (só no painel)
          ...(emPainel
            ? {
                admins: { select: { user: { select: PESSOA_DA_EQUIPE } } },
                treasurers: {
                  select: { kind: true, user: { select: PESSOA_DA_EQUIPE } },
                },
              }
            : {}),
        },
      });

      if (!event) {
        throw new NotFoundException('Event does not exist');
      }

      // ensaio de configuração (o evento, ou a igreja inteira em implantação):
      // existe só para quem administra esta igreja (ou este evento)
      if (
        (event.status === EventStatus.TEST ||
          event.church?.status === ChurchStatus.TEST) &&
        !podeVerEventoEmTeste(requester, event.churchId) &&
        !(requesterId && (await adminDoEvento(this.prisma, requesterId, id)))
      ) {
        throw new NotFoundException('Event does not exist');
      }

      // evento de outra igreja não existe para o painel — mas existe para o
      // catálogo, onde quem administra navega como qualquer inscrito
      const igrejas = emPainel
        ? tenantChurchIds(requester, ADMIN_AREA_ROLES)
        : null;
      if (
        igrejas &&
        !igrejas.includes(event.churchId) &&
        // admin ou tesouraria de outra igreja que é tesoureiro(a) ou admin
        // deste evento
        !(
          requesterId &&
          ((await tesoureiroDoEvento(this.prisma, requesterId, id)) ||
            (await adminDoEvento(this.prisma, requesterId, id)))
        )
      ) {
        throw new NotFoundException('Event does not exist');
      }

      /**
       * Esta igreja recebe pagamento pelo site agora?
       *
       * O módulo ligado não basta: sem gateway cadastrado e ativo o checkout
       * devolve 503. A tela de inscrição usa isto para dizer que a igreja não
       * recebe online, em vez de oferecer um pagamento que não tem por onde
       * acontecer.
       *
       * A bandeira entra no evento antes da montagem da resposta, e não em
       * volta dela: `handlerReturnEvent` é assíncrono, e envolver a chamada
       * num espalhamento devolveria a promessa — a resposta chegaria vazia.
       */
      const comCobranca = {
        ...event,
        // o link do grupo de WhatsApp é de quem se inscreveu no grupo: a
        // página do evento o lê dos grupos do inscrito, não daqui
        groupRoles: emPainel
          ? event.groupRoles
          : event.groupRoles.map((grupo) => ({ ...grupo, link: null })),
        // `modulePayment` segue o nome antigo para a tela: agora sai do plano
        church: {
          name: event.church.name,
          modulePayment: cobraOnline(event.church),
          chargesOnline: await this.registry.igrejaCobraOnline(event.churchId),
          // a taxa de serviço repassada ao inscrito, para a inscrição e a loja
          // mostrarem junto do valor; nula sem repasse
          serviceFee: await this.registry.taxasDeServicoDaIgreja(event.churchId),
          // inscrição só com pagamento valendo agora: a tela leva direto ao
          // pagamento, sem "pagar depois"
          paymentRequired: await this.registry.igrejaExigePagamentoNaHora(
            event.churchId,
          ),
        },
      };

      const resposta = await this.handlerReturnEvent(
        comCobranca,
        options.embedImages ?? false,
        await this.vendidosPorVariante(id),
      );
      const ocultarVagas =
        (event.data as Record<string, unknown> | null)?.hideVacancies === true;

      return emPainel || !ocultarVagas ? resposta : semVagas(resposta);
    } catch (error) {
      throw error;
    }
  }
  async findOneClear(id: string) {
    return await this.prisma.event.findFirst({
      where: { id },
      include: {
        groupRoles: {
          include: {
            roles: true,
          },
          orderBy: [{ position: 'asc' }, { name: 'asc' }],
        },
      },
    });
    //.then((event) => this.handlerReturnEvent(event));
  }

  /**
   * O mesmo status para vários eventos — a barra de seleção da lista de
   * eventos.
   *
   * Cada evento é conferido sozinho, como na edição: só admin da igreja dele
   * (ou super admin) altera. O que não pode é devolvido em `falhas`, com o
   * motivo, e não impede os outros. Trocar o status é só gravar o campo — a
   * edição completa (`update`) não faz nada além disso com ele.
   */
  async atualizarStatusEmMassa(
    requesterId: string,
    dto: { eventIds: string[]; status: EventStatus },
  ) {
    const requester = await this.prisma.user.findUnique({
      where: { id: requesterId },
      select: SELECT_TENANT,
    });

    const ids = [...new Set(dto.eventIds)];
    const eventos = await this.prisma.event.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        churchId: true,
        status: true,
        church: { select: SELECT_MODULOS },
      },
    });
    const porId = new Map(eventos.map((evento) => [evento.id, evento]));

    const permitidos: string[] = [];
    const falhas: { eventId: string; nome: string | null; motivo: string }[] =
      [];

    for (const id of ids) {
      const evento = porId.get(id);
      if (!evento) {
        falhas.push({
          eventId: id,
          nome: null,
          motivo: 'Evento não encontrado',
        });
        continue;
      }

      try {
        assertChurchAccess(requester, evento.churchId, {
          roles: [Role.ADMIN],
          message: 'Você não administra a igreja deste evento',
        });
        if (
          !isSuperAdmin(requester) &&
          !modulosDa(evento.church).includes(ChurchModule.EVENTS)
        ) {
          throw new Error('O plano da igreja não inclui o módulo Eventos');
        }
        permitidos.push(id);
      } catch (erro) {
        falhas.push({
          eventId: id,
          nome: evento.name,
          motivo: (erro as Error).message,
        });
      }
    }

    // um `updateMany` só, com os que passaram: ou todos eles mudam, ou nenhum
    const { count } = permitidos.length
      ? await this.prisma.event.updateMany({
          where: { id: { in: permitidos } },
          data: { status: dto.status },
        })
      : { count: 0 };

    if (dto.status === EventStatus.ACTIVE) {
      for (const id of permitidos) {
        if (porId.get(id)?.status !== EventStatus.ACTIVE) {
          await notificarEvento(this.prisma, id, requesterId);
        }
      }
    }

    return { atualizados: count, falhas };
  }

  async update(id: string, updateEvent: EventDto, requesterId?: string) {
    // valida os arquivos antes de qualquer escrita
    const coverExtension = updateEvent.coverFile
      ? resolveImageExtension(updateEvent.coverFile)
      : null;
    const logoExtension = updateEvent.logoFile
      ? resolveImageExtension(updateEvent.logoFile)
      : null;
    // só valida — ver comentário sobre o termo em base64 mais abaixo
    if (updateEvent.termFile) resolveDocumentExtension(updateEvent.termFile);

    const event = await this.prisma.event.findUnique({
      where: { id },
      include: {
        groupRoles: {
          include: {
            roles: { include: { _count: { select: { EventOnUsers: true } } } },
          },
        },
      },
    });

    if (!event) throw new NotFoundException('Event does not exist');

    // admin só edita evento da própria igreja
    let novaIgreja: string | undefined;
    if (requesterId) {
      const requester = await this.prisma.user.findUnique({
        where: { id: requesterId },
        select: SELECT_TENANT,
      });

      // o admin deste evento também edita (o `EventTenantGuard` já conferiu),
      // mas a equipe do evento é o admin da igreja quem define
      const soAdminDoEvento =
        !isSuperAdmin(requester) &&
        perfilNaIgreja(requester, event.churchId) !== Role.ADMIN &&
        (await adminDoEvento(this.prisma, requesterId, id));
      if (!soAdminDoEvento) {
        assertChurchAccess(requester, event.churchId, {
          roles: [Role.ADMIN],
          message: 'Você não administra a igreja deste evento',
        });
      } else if (
        updateEvent.adminIds !== undefined ||
        updateEvent.tesoureiros !== undefined
      ) {
        throw new ForbiddenException(
          'Só o admin da igreja define os admins e tesoureiros(as) do evento',
        );
      }

      // mover o evento de igreja é do super admin: o admin não tem para onde
      // mover, e o campo vem no mesmo formulário
      if (
        isSuperAdmin(requester) &&
        updateEvent.churchId &&
        updateEvent.churchId !== event.churchId
      ) {
        const church = await this.prisma.church.findUnique({
          where: { id: updateEvent.churchId },
          select: { id: true },
        });

        if (!church) {
          throw new BadRequestException('Igreja não encontrada');
        }

        // a tesouraria vai junto com o evento, mas o extrato é da igreja atual:
        // levá-lo mostraria o banco de uma igreja à outra
        const doBanco = await this.prisma.treasuryAllocation.count({
          where: { treasury: { eventId: id } },
        });
        if (doBanco) {
          throw new ConflictException(
            'A tesouraria deste evento tem movimentos do banco da igreja atual. Devolva-os em Tesouraria › Eventos (reabra a tesouraria, se estiver fechada) e mova o evento depois.',
          );
        }

        novaIgreja = updateEvent.churchId;
      }
    }

    // a equipe é conferida antes de qualquer escrita, uploads inclusive
    await this.validarEquipe(updateEvent);

    const name = updateEvent.name?.trim();

    if (!name) {
      throw new BadRequestException('O nome do evento é obrigatório');
    }

    // valida o nome antes dos uploads para não subir imagem de update que vai falhar
    await this.ensureEventNameIsAvailable(name, { ignoreEventId: id });

    // ================= UPLOADS (FORA DA TRANSACTION) =================
    let coverUrl = event.data?.['coverUrl'] ?? null;
    let logoUrl = event.data?.['logoUrl'] ?? null;
    let logoUrlInverted = event.data?.['logoUrlInverted'] ?? null;
    let minorTermUrl = event.data?.['minorTermUrl'] ?? null;

    const [coverResult, logoResult] = await Promise.all([
      updateEvent.coverFile
        ? uploadImageFirebase(
            updateEvent.coverFile,
            `events/${event.id}/cover/cover.${coverExtension}`,
          )
        : null,
      updateEvent.logoFile
        ? uploadImageFirebase(
            updateEvent.logoFile,
            `events/${event.id}/logo/logo.${logoExtension}`,
          )
        : null,
    ]);

    if (coverResult) coverUrl = coverResult.url;
    if (logoResult) logoUrl = logoResult.url;

    /**
     * Termo em base64 direto no banco — ver comentário equivalente em
     * `create`. Upload para o Storage seria:
     *
     * const termResult = updateEvent.termFile
     *   ? await uploadImageFirebase(
     *       updateEvent.termFile,
     *       `events/${event.id}/term/term.${termExtension}`,
     *     )
     *   : null;
     * if (termResult) minorTermUrl = termResult.url;
     */
    if (updateEvent.termFile)
      minorTermUrl = fileToDataUri(updateEvent.termFile);

    if (updateEvent.logoFile) {
      const blackBuffer = await sharp(updateEvent.logoFile.buffer)
        .negate({ alpha: false })
        .greyscale()
        .tint({ r: 0, g: 0, b: 0 })
        .png()
        .toBuffer();

      const blackFile: Express.Multer.File = {
        ...updateEvent.logoFile,
        buffer: blackBuffer,
        mimetype: 'image/png',
      };

      logoUrlInverted = (
        await uploadImageFirebase(
          blackFile,
          `events/${event.id}/logo/logoInvert.png`,
        )
      ).url;
    }

    const safeData = structuredClone(updateEvent.data ?? {}) as Record<
      string,
      any
    >;

    /**
     * `data` é gravado inteiro, então chave que não vem no corpo desaparece.
     * Para texto do formulário isso é o esperado — campo apagado é campo
     * vazio —, mas módulos e cores são configuração: um cliente que salve o
     * evento sem mandá-los religaria módulo desligado e apagaria a paleta sem
     * ninguém ter pedido. Ausente aqui quer dizer "não mexi nisso".
     */
    const dataAtual = (event.data ?? {}) as Record<string, any>;

    if (safeData.modules === undefined && dataAtual.modules !== undefined) {
      safeData.modules = dataAtual.modules;
    }

    if (safeData.colors === undefined && dataAtual.colors !== undefined) {
      safeData.colors = dataAtual.colors;
    }

    if (safeData.showQuadrante === undefined) {
      safeData.showQuadrante = dataAtual.showQuadrante;
    }

    if (safeData.publicStore === undefined) {
      safeData.publicStore = dataAtual.publicStore;
    }

    // ausente religaria a exibição das vagas que a igreja mandou esconder
    if (safeData.hideVacancies === undefined) {
      safeData.hideVacancies = dataAtual.hideVacancies;
    }
    safeData.showQuadrante = normalizarMostrarQuadrante(safeData.showQuadrante);

    // ausente é "não mexi": o limite do termo continua o que estava
    if (safeData.minorAgeLimit === undefined) {
      safeData.minorAgeLimit = dataAtual.minorAgeLimit;
    }
    safeData.minorAgeLimit = idadeDoTermo(safeData);

    // só as três chaves conhecidas, só booleano — o resto do objeto que vier
    // no corpo da requisição não vira módulo
    if (safeData.modules !== undefined) {
      safeData.modules = normalizarModulos(safeData.modules);
    }

    await this.assertModulosPodemDesligar(id, event.data, safeData.modules);
    const jsonData: Prisma.JsonObject = {
      ...safeData,
      coverUrl,
      logoUrl,
      logoUrlInverted,
      minorTermUrl,
    } as Prisma.JsonObject;

    const startDate = new Date(updateEvent.startDate);
    const endDate = new Date(updateEvent.endDate);

    // ================= TRANSACTION SOMENTE PARA BANCO =================
    const ops: Prisma.PrismaPromise<any>[] = [];

    if (safeData.minorAgeLimit !== idadeDoTermo(dataAtual)) {
      ops.push(
        ...(await this.reclassificarMenores(
          id,
          startDate,
          safeData.minorAgeLimit,
        )),
      );
    }

    // Atualiza o evento
    ops.push(
      this.prisma.event.update({
        where: { id },
        data: {
          type: updateEvent.type,
          name,
          startDate,
          endDate,
          status: updateEvent.status,
          groupLink: updateEvent.groupLink,
          data: jsonData,
          ...(novaIgreja ? { churchId: novaIgreja } : {}),
        },
      }),
    );

    // sem isto a igreja antiga continuava vendo os pagamentos do evento
    if (novaIgreja) {
      ops.push(
        this.prisma.treasury.updateMany({
          where: { eventId: id },
          data: { churchId: novaIgreja },
        }),
      );
    }

    if (updateEvent.groupRoles?.length) {
      const dbGroups = new Map(event.groupRoles.map((g) => [g.id, g]));

      const incomingGroups = new Map(
        updateEvent.groupRoles.filter((g) => g.id).map((g) => [g.id!, g]),
      );

      // REMOVER GRUPOS AUSENTES
      for (const group of dbGroups.values()) {
        if (!incomingGroups.has(group.id)) {
          const hasUsers = group.roles.some((r) => r._count.EventOnUsers > 0);
          if (hasUsers) {
            throw new BadRequestException(
              `Group "${group.name}" has registered users and cannot be removed`,
            );
          }
          ops.push(this.prisma.groupRoles.delete({ where: { id: group.id } }));
        }
      }

      // CRIAR / ATUALIZAR GRUPOS E ROLES
      // a posição na lista salva é a ordem do grupo
      for (const [position, group] of updateEvent.groupRoles.entries()) {
        let groupId = group.id;

        if (groupId && dbGroups.has(groupId)) {
          ops.push(
            this.prisma.groupRoles.update({
              where: { id: groupId },
              data: {
                name: group.name,
                capacity: group.capacity,
                link: this.normalizeGroupLink(group.link),
                ...janelaRecebida(group),
                position,
              },
            }),
          );
        } else {
          const created = await this.prisma.groupRoles.create({
            data: {
              name: group.name,
              capacity: group.capacity,
              link: this.normalizeGroupLink(group.link),
              ...janelaRecebida(group),
              position,
              eventId: id,
            },
          });
          groupId = created.id;
        }

        const dbRoles = dbGroups.get(groupId)?.roles ?? [];
        const incomingRoles = new Map(
          group.roles.filter((r) => r.id).map((r) => [r.id!, r]),
        );

        // REMOVER ROLES AUSENTES
        for (const role of dbRoles) {
          if (!incomingRoles.has(role.id)) {
            if (role._count.EventOnUsers > 0) {
              throw new BadRequestException(
                `Role "${role.description}" already has users and cannot be removed`,
              );
            }
            ops.push(
              this.prisma.rolesRegistration.delete({ where: { id: role.id } }),
            );
          }
        }

        // CRIAR / ATUALIZAR ROLES
        const idsDoGrupo = new Set(dbRoles.map((role) => role.id));

        for (const role of group.roles) {
          if (role.id) {
            /**
             * O id vem do corpo da requisição: sem conferir que ele é uma
             * regra deste grupo, um admin editando o próprio evento alterava
             * preço e descrição de regra de evento de outra igreja, só
             * mandando o id dela no lugar.
             */
            if (!idsDoGrupo.has(role.id)) {
              throw new BadRequestException(
                'Regra de inscrição não pertence a este evento',
              );
            }

            ops.push(
              this.prisma.rolesRegistration.update({
                where: { id: role.id },
                data: { description: role.description, price: role.price },
              }),
            );

            // preço novo vale para quem ainda não pagou; quem pagou fica
            // com o que pagou
            const precoAntes = dbRoles.find((r) => r.id === role.id)?.price;
            if (precoAntes !== role.price) {
              ops.push(
                ...(await this.reprecificarEmAberto(
                  this.prisma,
                  role.id,
                  role.price,
                )),
              );
            }
          } else {
            ops.push(
              this.prisma.rolesRegistration.create({
                data: {
                  description: role.description,
                  price: role.price,
                  groupId,
                },
              }),
            );
          }
        }
      }
    }

    // `undefined` é cliente que não conhece produtos: não mexe em nada. Lista
    // vazia é o admin removendo todos, e cai na mesma trava de vendidos.
    if (updateEvent.products !== undefined) {
      ops.push(...(await this.operacoesDeProdutos(id, updateEvent.products)));
    }

    // Executa TODAS as operações em uma transaction segura
    await this.prisma.$transaction(ops);

    // interativa, e não no array acima: `deleteMany` seguido de escrita na
    // forma em array perde as escritas no middleware de auditoria
    const avisosDaEquipe = await this.prisma.$transaction(async (tx) => {
      // omitido, o certificado fica como está
      if (updateEvent.certificate) {
        const certificado = certificadoParaGravar(updateEvent.certificate);
        await tx.eventCertificate.upsert({
          where: { eventId: id },
          create: { eventId: id, ...certificado },
          update: certificado,
        });
      }
      return this.gravarEquipe(tx, id, updateEvent, requesterId);
    });
    this.avisarEquipe(id, avisosDaEquipe);
    if (
      event.status !== EventStatus.ACTIVE &&
      updateEvent.status === EventStatus.ACTIVE
    ) {
      await notificarEvento(this.prisma, id, requesterId);
    }

    return this.findOneClear(id);
  }

  /** O e-mail de quem entrou na equipe: sem esperar, e sem derrubar nada */
  private avisarEquipe(eventId: string, avisos: AvisoDeAcesso[]) {
    avisarAcessoAoEvento(this.prisma, this.emailService, eventId, avisos).catch(
      (erro) =>
        this.logger.error(
          `Avisos da equipe do evento ${eventId}: ${(erro as Error).message}`,
        ),
    );
  }

  /**
   * A equipe do evento — admins e tesoureiros(as) — vem no cadastro e na
   * edição dele. Pode ser qualquer usuário do sistema, membro da igreja ou
   * não, e de qualquer perfil: o vínculo só soma, e vale o maior. A recusa
   * nunca conta o perfil de ninguém — só quem não existe e quem se repete.
   * Antes de qualquer escrita.
   */
  private async validarEquipe(
    equipe: Pick<EventDto, 'adminIds' | 'tesoureiros'>,
  ) {
    const adminIds = equipe.adminIds ?? [];
    const tesoureiros = (equipe.tesoureiros ?? []).map((t) => t.userId);
    if (
      new Set(adminIds).size !== adminIds.length ||
      new Set(tesoureiros).size !== tesoureiros.length
    ) {
      throw new BadRequestException('A mesma pessoa aparece duas vezes');
    }

    const ids = [...new Set([...adminIds, ...tesoureiros])];
    if (!ids.length) return;

    const existem = await this.prisma.user.count({
      where: { id: { in: ids } },
    });
    if (existem !== ids.length) {
      throw new BadRequestException(
        'Pessoa da equipe do evento não encontrada',
      );
    }
  }

  /**
   * Grava a equipe que veio: lista enviada substitui; omitida, nada muda.
   * Devolve quem avisar por e-mail — quem entrou agora, e o tesoureiro que
   * trocou de tipo —, para avisar depois que a transação gravar.
   */
  private async gravarEquipe(
    tx: Prisma.TransactionClient,
    eventId: string,
    equipe: Pick<EventDto, 'adminIds' | 'tesoureiros'>,
    createdById?: string,
  ): Promise<AvisoDeAcesso[]> {
    const avisos: AvisoDeAcesso[] = [];
    if (equipe.adminIds !== undefined) {
      const antes = new Set(
        (
          await tx.eventAdmin.findMany({
            where: { eventId },
            select: { userId: true },
          })
        ).map((a) => a.userId),
      );
      avisos.push(
        ...equipe.adminIds
          .filter((userId) => !antes.has(userId))
          .map((userId) => ({ userId, papel: 'ADMIN' as const, mudou: false })),
      );
      await tx.eventAdmin.deleteMany({
        where: { eventId, userId: { notIn: equipe.adminIds } },
      });
      for (const userId of equipe.adminIds) {
        await tx.eventAdmin.upsert({
          where: { eventId_userId: { eventId, userId } },
          create: { eventId, userId, createdById },
          update: {},
        });
      }
    }
    if (equipe.tesoureiros !== undefined) {
      const antes = new Map(
        (
          await tx.eventTreasurer.findMany({
            where: { eventId },
            select: { userId: true, kind: true },
          })
        ).map((t) => [t.userId, t.kind]),
      );
      for (const { userId, kind } of equipe.tesoureiros) {
        const tinha = antes.get(userId);
        if (tinha !== kind) {
          avisos.push({ userId, papel: kind, mudou: tinha !== undefined });
        }
      }
      await tx.eventTreasurer.deleteMany({
        where: {
          eventId,
          userId: { notIn: equipe.tesoureiros.map((t) => t.userId) },
        },
      });
      for (const { userId, kind } of equipe.tesoureiros) {
        await tx.eventTreasurer.upsert({
          where: { eventId_userId: { eventId, userId } },
          create: { eventId, userId, kind, createdById },
          update: { kind },
        });
      }
    }
    return avisos;
  }

  async removeUserFromEvent(
    idUser: string,
    idEvent: string,
    roleRegistrationId: string,
  ) {
    const [userExists, eventExists, registrationExists] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: idUser },
        select: { id: true },
      }),
      this.prisma.event.findUnique({
        where: { id: idEvent },
        select: { id: true },
      }),
      this.prisma.eventOnUsersRolesRegistration.findFirst({
        where: { userId: idUser, eventId: idEvent, roleRegistrationId },
        select: { userId: true, role: { select: { groupId: true } } },
      }),
    ]);

    if (!userExists) {
      throw new NotFoundException('User does not exist!');
    }
    if (!eventExists) {
      throw new NotFoundException('Event does not exist!');
    }
    if (!registrationExists) {
      throw new NotFoundException('Registration does not exist!');
    }

    /**
     * Remove do grupo da regra, não do evento: inscrita em outros grupos, a
     * pessoa continua neles, com quarto, ônibus, equipe e check-in. Só o
     * ingresso deste grupo sai, com o pagamento dele. Sendo o último grupo,
     * não sobra inscrição: aí sai do evento inteiro, como antes.
     */
    const grupoId = registrationExists.role?.groupId;
    const doGrupo = grupoId
      ? { role: { groupId: grupoId } }
      : { roleRegistrationId };
    const emOutrosGrupos = await this.prisma.eventOnUsersRolesRegistration.count(
      { where: { userId: idUser, eventId: idEvent, NOT: doGrupo } },
    );

    if (emOutrosGrupos > 0) {
      const deleted = await this.prisma.$transaction(async (tx) => {
        const regras = await tx.eventOnUsersRolesRegistration.findMany({
          where: { userId: idUser, eventId: idEvent, ...doGrupo },
          select: { roleRegistrationId: true },
        });
        const dosIngressos = {
          userId: idUser,
          eventId: idEvent,
          roleRegistrationId: { in: regras.map((r) => r.roleRegistrationId) },
        };
        const paymentCheckouts = await tx.paymentCheckout.deleteMany({
          where: { payment: dosIngressos },
        });
        const payments = await tx.payment.deleteMany({ where: dosIngressos });
        const registrations = await tx.eventOnUsersRolesRegistration.deleteMany(
          { where: dosIngressos },
        );
        return {
          paymentCheckouts: paymentCheckouts.count,
          payments: payments.count,
          registrations: registrations.count,
        };
      });
      return { message: 'User removed from group successfully', deleted };
    }

    const deleted = await this.prisma.$transaction(
      async (tx) => {
        /**
         * Só os pagamentos de ingresso saem com a inscrição. A compra avulsa
         * da loja não depende dela — e paga, é dinheiro recebido: apagar
         * levava junto o registro e a entrega. O checkout dela também fica,
         * senão o retorno de um link ainda aberto não acharia a quem dar baixa.
         */
        const dosIngressos = {
          userId: idUser,
          eventId: idEvent,
          roleRegistrationId: { not: null },
        };
        const paymentCheckouts = await tx.paymentCheckout.deleteMany({
          where: { payment: dosIngressos },
        });
        const payments = await tx.payment.deleteMany({
          where: dosIngressos,
        });
        const bedroomUsers = await tx.bedroomsOnUsers.deleteMany({
          where: { userId: idUser, bedrooms: { eventId: idEvent } },
        });
        // quem sai do evento sai do ônibus junto: sem isto o lugar continuava
        // ocupado por alguém que não está mais inscrito
        const transportUsers = await tx.transportOnUsers.deleteMany({
          where: { userId: idUser, transport: { eventId: idEvent } },
        });
        const teamUsers = await tx.teamOnUsers.deleteMany({
          where: { userId: idUser, team: { eventId: idEvent } },
        });
        const waitlist = await tx.waitlist.deleteMany({
          where: { userId: idUser, eventId: idEvent },
        });
        // o check-in não tem cascata: esquecido, a linha ficava órfã — na fila,
        // "chamar próximo" a pegava e dava erro; reinscrita, a pessoa voltava
        // com o check-in antigo já concluído
        const checkins = await tx.checkin.deleteMany({
          where: { userId: idUser, eventId: idEvent },
        });
        const registrations = await tx.eventOnUsersRolesRegistration.deleteMany(
          {
            where: { userId: idUser, eventId: idEvent },
          },
        );
        const eventUsers = await tx.eventOnUsers.deleteMany({
          where: { userId: idUser, eventId: idEvent },
        });

        return {
          paymentCheckouts: paymentCheckouts.count,
          payments: payments.count,
          bedroomUsers: bedroomUsers.count,
          transportUsers: transportUsers.count,
          teamUsers: teamUsers.count,
          waitlist: waitlist.count,
          checkins: checkins.count,
          registrations: registrations.count,
          eventUsers: eventUsers.count,
        };
      },
      { maxWait: 10000, timeout: 60000 },
    );

    return { message: 'User removed from event successfully', deleted };
  }

  /**
   * Desligar módulo que já tem coisa cadastrada esconde dado: o quarto continua
   * no banco, com gente dentro, e some da tela. Quem quiser desligar apaga
   * antes — e a recusa diz quantos existem, para a pessoa saber o tamanho do
   * serviço.
   */
  private async assertModulosPodemDesligar(
    eventId: string,
    dataAtual: unknown,
    modulosNovos: unknown,
  ) {
    const saindo = modulosDesligados(dataAtual, modulosNovos);
    if (!saindo.length) return;

    const quantos: Record<ModuloDoEvento, () => Promise<number>> = {
      bedrooms: () => this.prisma.bedrooms.count({ where: { eventId } }),
      teams: () => this.prisma.team.count({ where: { eventId } }),
      transport: () => this.prisma.transport.count({ where: { eventId } }),
    };

    for (const modulo of saindo) {
      const total = await quantos[modulo]();

      if (total > 0) {
        throw new BadRequestException(
          `Não dá para desligar ${NOME_DO_MODULO[modulo]}: o evento tem ${total} cadastrado(s). Apague antes de desligar o módulo.`,
        );
      }
    }
  }

  async remove(id: string, requesterId: string) {
    const requester = await this.prisma.user.findUnique({
      where: { id: requesterId },
      select: SELECT_TENANT,
    });

    if (!requester) {
      throw new NotFoundException('Usuário não encontrado');
    }

    // a trava real: o guard já barra pelo token, e aqui o perfil vem do banco,
    // para que um token antigo de quem deixou de ser dev não apague nada
    if (requester.role !== Role.DEV) {
      throw new UnauthorizedException(
        'Apagar evento é restrito ao perfil de desenvolvimento',
      );
    }

    const event = await this.prisma.event.findUnique({
      where: { id },
      select: { id: true, name: true, churchId: true },
    });

    if (!event) {
      throw new NotFoundException('Event does not exist!');
    }

    // só apaga evento de igreja que ele administra
    assertChurchAccess(requester, event.churchId, {
      roles: [Role.ADMIN],
      message: 'Você não administra a igreja deste evento',
    });

    const userCount = await this.prisma.eventOnUsers.count({
      where: { eventId: id },
    });

    if (userCount > 0) {
      // a mensagem chega inteira na tela, num toast: em inglês ela não dizia
      // nada para quem opera o painel, nem quantos inscritos impedem a exclusão
      throw new BadRequestException(
        `Este evento tem ${userCount} inscrito(s) e por isso não pode ser apagado. Remova as inscrições antes.`,
      );
    }

    // Na loja pública compra quem não se inscreve: sem inscritos, ainda pode
    // haver compra paga, ou com link de pagamento aberto
    const comprasEmAberto = await this.prisma.payment.count({
      where: { eventId: id, status: { notIn: STATUS_QUE_LIBERAM_ESTOQUE } },
    });

    if (comprasEmAberto > 0) {
      throw new BadRequestException(
        `Este evento tem ${comprasEmAberto} compra(s) na loja pagas ou aguardando pagamento e por isso não pode ser apagado. Cancele as pendentes antes.`,
      );
    }

    const deleted = await this.prisma.$transaction(
      async (tx) => {
        const paymentCheckouts = await tx.paymentCheckout.deleteMany({
          where: { payment: { eventId: id } },
        });
        const payments = await tx.payment.deleteMany({
          where: { eventId: id },
        });
        const bedroomUsers = await tx.bedroomsOnUsers.deleteMany({
          where: { bedrooms: { eventId: id } },
        });
        const transportUsers = await tx.transportOnUsers.deleteMany({
          where: { transport: { eventId: id } },
        });
        const teamUsers = await tx.teamOnUsers.deleteMany({
          where: { team: { eventId: id } },
        });
        const waitlist = await tx.waitlist.deleteMany({
          where: { eventId: id },
        });
        // o check-in não tem cascata e não saía com a inscrição: uma linha
        // esquecida aqui derrubava a exclusão inteira na chave estrangeira
        const checkins = await tx.checkin.deleteMany({
          where: { eventId: id },
        });
        const registrations = await tx.eventOnUsersRolesRegistration.deleteMany(
          {
            where: { eventId: id },
          },
        );
        const eventUsers = await tx.eventOnUsers.deleteMany({
          where: { eventId: id },
        });
        const roles = await tx.rolesRegistration.deleteMany({
          where: { group: { eventId: id } },
        });
        const groups = await tx.groupRoles.deleteMany({
          where: { eventId: id },
        });
        const bedrooms = await tx.bedrooms.deleteMany({
          where: { eventId: id },
        });
        const transports = await tx.transport.deleteMany({
          where: { eventId: id },
        });
        const teams = await tx.team.deleteMany({
          where: { eventId: id },
        });

        await tx.event.delete({ where: { id } });

        return {
          paymentCheckouts: paymentCheckouts.count,
          payments: payments.count,
          bedroomUsers: bedroomUsers.count,
          transportUsers: transportUsers.count,
          teamUsers: teamUsers.count,
          waitlist: waitlist.count,
          checkins: checkins.count,
          registrations: registrations.count,
          eventUsers: eventUsers.count,
          roles: roles.count,
          groups: groups.count,
          bedrooms: bedrooms.count,
          transports: transports.count,
          teams: teams.count,
        };
      },
      { maxWait: 10000, timeout: 60000 },
    );

    return {
      message: `Event ${event.name} deleted successfully`,
      eventId: event.id,
      deleted,
    };
  }

  /**
   * Anexa (ou reenvia, depois de uma recusa) o termo de autorização assinado
   * pelo responsável. Quem chama é o próprio inscrito ou quem administra a
   * igreja — a mesma regra de `registerUserInEvent`.
   */
  async uploadGuardianTerm(
    userId: string,
    eventId: string,
    file: Express.Multer.File | undefined,
    requesterId?: string,
  ) {
    if (!file) {
      throw new BadRequestException('Nenhum arquivo foi enviado');
    }

    if (requesterId) {
      await this.assertPodeInscrever(requesterId, userId, eventId);
    }

    const registration = await this.prisma.eventOnUsers.findUnique({
      where: { userId_eventId: { userId, eventId } },
      select: { minorApprovalStatus: true },
    });

    if (!registration) {
      throw new NotFoundException('Inscrição não encontrada');
    }

    if (registration.minorApprovalStatus === MinorApprovalStatus.NOT_REQUIRED) {
      throw new BadRequestException(
        'Este participante não precisa de autorização de responsável',
      );
    }

    resolveDocumentExtension(file); // só valida o mime type

    /**
     * Base64 direto no banco, e não Storage — cada termo assinado é um
     * arquivo só, e assim abrir depois não depende de uma URL externa.
     * Upload para o Storage seria:
     *
     * const extension = resolveDocumentExtension(file);
     * const { url } = await uploadImageFirebase(
     *   file,
     *   `events/${eventId}/users/${userId}/guardian-term/term.${extension}`,
     * );
     */
    const signedTermUrl = fileToDataUri(file);

    return this.prisma.eventOnUsers.update({
      where: { userId_eventId: { userId, eventId } },
      data: {
        signedTermUrl,
        // reenvio (inclusive depois de uma recusa) volta a aguardar revisão
        minorApprovalStatus: MinorApprovalStatus.PENDING,
        minorApprovalRejectionReason: null,
        minorApprovalReviewedById: null,
        minorApprovalReviewedAt: null,
        guardianAtEvent: false,
      },
    });
  }

  /**
   * Admin aprova ou recusa a liberação de um participante menor de idade.
   * Com os pais também no evento (`guardianAtEvent`), o termo é dispensado.
   */
  async reviewGuardianApproval(
    userId: string,
    eventId: string,
    body: GuardianApprovalDto,
    requesterId?: string,
  ) {
    const registration = await this.prisma.eventOnUsers.findUnique({
      where: { userId_eventId: { userId, eventId } },
      select: { minorApprovalStatus: true, signedTermUrl: true },
    });

    if (!registration) {
      throw new NotFoundException('Inscrição não encontrada');
    }

    if (registration.minorApprovalStatus === MinorApprovalStatus.NOT_REQUIRED) {
      throw new BadRequestException(
        'Este participante não precisa de autorização de responsável',
      );
    }

    const guardianAtEvent =
      body.status === MinorApprovalStatus.APPROVED && !!body.guardianAtEvent;

    if (
      body.status === MinorApprovalStatus.APPROVED &&
      !guardianAtEvent &&
      !registration.signedTermUrl
    ) {
      throw new BadRequestException(
        'Anexe o termo assinado ou informe que os pais estão no evento antes de aprovar a liberação',
      );
    }

    if (body.status === MinorApprovalStatus.REJECTED && !body.reason?.trim()) {
      throw new BadRequestException('Informe o motivo da recusa');
    }

    return this.prisma.eventOnUsers.update({
      where: { userId_eventId: { userId, eventId } },
      data: {
        minorApprovalStatus: body.status,
        minorApprovalReviewedById: requesterId ?? null,
        minorApprovalReviewedAt: new Date(),
        minorApprovalRejectionReason:
          body.status === MinorApprovalStatus.REJECTED
            ? body.reason!.trim()
            : null,
        guardianAtEvent,
      },
    });
  }

  /**
   * A lista de inscritos. Os campos da conta (e o dízimo) não saem nunca; a
   * ficha de cuidado (saúde, religião, emergência, observações, o termo do
   * menor) só sai para quem administra o evento — a tesouraria cuida de
   * pagamento. Até 30/11/2026 saía a linha inteira do usuário para todos.
   */
  async findUsers(eventId: string, requesterId?: string) {
    const comFicha = await this.administraOEvento(eventId, requesterId);

    return this.prisma.eventOnUsers
      .findMany({
        where: { eventId },
        orderBy: { createdAt: 'asc' },

        include: {
          user: {
            include: {
              bedrooms: {
                where: {
                  bedrooms: {
                    eventId,
                  },
                },
                include: {
                  bedrooms: true,
                },
              },

              TeamOnUsers: {
                where: {
                  team: {
                    eventId,
                  },
                },
                include: {
                  team: true,
                },
              },
            },
          },

          rolesRegistration: {
            include: {
              role: {
                include: {
                  group: true,
                },
              },
              // o status: a tela avisa antes de remover quem já pagou (a
              // remoção apaga o pagamento do ingresso junto); valor e
              // diferenças dizem se o pago foi sem cobrança (gratuito)
              payment: {
                select: {
                  status: true,
                  amount: true,
                  differences: { select: { status: true } },
                },
              },
            },
          },
        },
      })
      .then((data) => this.handleformatUsers(data, comFicha));
  }

  /** Super admin, admin da igreja do evento ou admin deste evento */
  private async administraOEvento(eventId: string, requesterId?: string) {
    if (!requesterId) return false;
    const [requester, evento] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: requesterId },
        select: SELECT_TENANT,
      }),
      this.prisma.event.findUnique({
        where: { id: eventId },
        select: { churchId: true },
      }),
    ]);
    if (isSuperAdmin(requester)) return true;
    if (evento && perfilNaIgreja(requester, evento.churchId) === Role.ADMIN) {
      return true;
    }
    return adminDoEvento(this.prisma, requesterId, eventId);
  }

  async findUsersInWaitlist(idEvent: string) {
    return this.prisma.waitlist
      .findMany({
        where: {
          eventId: idEvent,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              cpf: true,
              cellphone: true,
              badgeName: true,
              birthday: true,
              city: true,
              neighborhood: true,
              profilePhotoUrl: true,
            },
          },
          rolesRegistration: {
            select: {
              id: true,
              description: true,
              price: true,
              group: { select: { id: true, name: true } },
            },
          },
        },
      })
      .then((data) => this.handleformatUsersWaitlist(data));
  }
  async removeUserFromWaitlist(
    idUser: string,
    idEvent: string,
    roleRegistrationId: string,
  ) {
    const waitlistEntry = await this.prisma.waitlist.findFirst({
      where: { userId: idUser, eventId: idEvent, roleRegistrationId },
    });

    if (!waitlistEntry) {
      throw new NotFoundException('Waitlist entry does not exist!');
    }

    await this.prisma.waitlist
      .delete({
        where: { id: waitlistEntry.id },
      })
      .catch((err) => {
        this.logger.error(
          `Falha ao remover usuário da waitlist (user=${idUser}, event=${idEvent})`,
          err instanceof Error ? err.stack : String(err),
        );
        throw new InternalServerErrorException();
      });
  }
  async movedUserFromWaitlistToEvent(
    userId: string,
    userRemovedId: string,
    eventId: string,
    roleRegistrationId: string,
  ) {
    if (!userRemovedId || !userId) {
      throw new BadRequestException('User IDs must be provided!');
    }
    return await this.prisma.$transaction(
      async (tx) => {
        const waitlistEntry = await tx.waitlist.findFirst({
          where: { userId, eventId, roleRegistrationId },
        });

        if (!waitlistEntry) {
          throw new NotFoundException('Waitlist entry does not exist!');
        }

        await tx.waitlist.delete({
          where: { id: waitlistEntry.id },
        });

        // obter o grupo do rule
        const roleRegistration = await tx.rolesRegistration.findUnique({
          where: { id: roleRegistrationId },
          include: { group: true },
        });

        if (!roleRegistration) {
          throw new NotFoundException('Role registration not found!');
        }
        // remover  regitro do usuario removido para o mesmo grupo da role que vai ser registrada para o usuario da waitlist
        await tx.eventOnUsersRolesRegistration.deleteMany({
          where: {
            userId: userRemovedId,
            eventId,
            role: {
              groupId: roleRegistration.groupId,
            },
          },
        });
        //verifica se onevents tem agum role registrado para o usuario removido, se não tiver, remove a relação do usuario com o evento
        const saiuDoEvento = await tx.eventOnUsers.deleteMany({
          where: {
            userId: userRemovedId,
            eventId,
            rolesRegistration: { none: {} },
          },
        });
        // fora do evento, o check-in dele sai junto (ver `removeUserFromEvent`)
        if (saiuDoEvento.count) {
          await tx.checkin.deleteMany({
            where: { userId: userRemovedId, eventId },
          });
        }

        const registration = await this.registerUserInEvent(
          userId,
          eventId,
          [waitlistEntry.roleRegistrationId],
          { tx, movingFromWaitlist: true },
        );
        if (registration[0].type === 'WAITLIST') {
          // se ainda ficou na waitlist, deve falar o tx
          throw new BadRequestException(
            'Não há vagas disponíveis no evento para nesse grupo',
          );
        }

        // reposição de vaga, e não inscrição nova: o relatório separa as duas
        await tx.eventOnUsersRolesRegistration.update({
          where: {
            userId_eventId_roleRegistrationId: {
              userId,
              eventId,
              roleRegistrationId: waitlistEntry.roleRegistrationId!,
            },
          },
          data: { waitlistedAt: waitlistEntry.createdAt },
        });

        return registration;
      },
      { isolationLevel: 'Serializable', maxWait: 10000, timeout: 60000 },
    );
  }
  async removeUserFromEventWaitlist(
    idUser: string,
    idEvent: string,
    roleRegistrationId: string,
  ) {
    const waitlistEntries = await this.prisma.waitlist.findUnique({
      where: {
        userId_eventId_roleRegistrationId: {
          userId: idUser,
          eventId: idEvent,
          roleRegistrationId: roleRegistrationId,
        },
      },
    });

    if (!waitlistEntries) {
      throw new NotFoundException(
        'No waitlist entries found for this user in the event!',
      );
    }

    const response = await this.prisma.waitlist.delete({
      where: {
        userId_eventId_roleRegistrationId: {
          userId: idUser,
          eventId: idEvent,
          roleRegistrationId: roleRegistrationId,
        },
      },
    });
    return response;
  }
}
