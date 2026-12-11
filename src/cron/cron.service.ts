import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  CheckoutStatus,
  PaymentProvider,
  PaymentReceived,
  Prisma,
  PaymentStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma';
import { runAsJob } from 'src/context/request.context';
import {
  GatewayResolvido,
  PaymentGatewayRegistry,
} from 'src/gateways/core/payment-gateway.registry';
import { GatewayResourceNotFoundError } from 'src/gateways/core/gateway.errors';
import { ehPixEstatico } from 'src/gateways/core/pix-estatico';
import { conferirValorPago } from 'src/payment/amount-check';
import { devidoHojeDoCheckout } from 'src/payment/payment.service';
import { SEM_COBRANCA_ONLINE } from 'src/planos/modulos';
import { InscricaoPagaService } from 'src/event/inscricao-paga.service';

/** O que a rodada fez, para quem a disparou pelo painel poder ler na tela */
export interface ResumoDaReconciliacao {
  /** cobranças pendentes que entraram na rodada */
  conferidas: number;
  /** as que voltaram do gateway com status diferente do que estava aqui */
  atualizadas: number;
}

/** Uma cobrança pendente e a casa a quem perguntar por ela */
interface CobrancaPendente {
  referenceId: string;
  /** O id no gateway — o PayPal só consulta por ele, não pela referência */
  checkoutId: string;
  provider: PaymentProvider;
  configId: string | null;
  /** O que foi pedido à casa, para conferir o que voltou pago */
  chargedAmountCents: number | null;
  createdAt: Date;
  eventId: string | null;
}

/**
 * Depois disto, "o gateway não conhece o pedido" é definitivo. O link vale 1
 * hora; o prazo largo cobre o gateway que responde "não existe" para um
 * checkout ainda dentro da validade (o PagBank responde 404 enquanto ninguém
 * pagou).
 */
const PRAZO_PARA_DESISTIR = 24 * 60 * 60 * 1000;

/** Sessões, entradas e atividades: 1 ano (ver `purgarHistoricoDeAcesso`) */
export const RETENCAO_DO_ACESSO_DIAS = 365;
const LOTE_DA_LIMPEZA = 5000;

@Injectable()
export class CronService {
  private readonly logger = new Logger(CronService.name);

  /**
   * O cliente do módulo, e não um `new PrismaClient()` próprio: o middleware
   * de auditoria mora nele. Com o cliente solto, a reconciliação mudava status
   * de pagamento sem deixar uma única linha de log — e é justamente ela que
   * mexe no dinheiro sem ninguém pedir.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: PaymentGatewayRegistry,
    private readonly inscricaoPaga: InscricaoPagaService,
  ) {}

  /**
   * Inscrição só com pagamento: a intenção que ficou paga sem virar inscrição
   * nem estorno (o servidor caiu no meio) é retomada. Rotina curta e à parte
   * da reconciliação: quem pagou não espera três horas pela inscrição.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  retomarInscricoesPagas() {
    return runAsJob('retomarInscricoesPagas', () =>
      this.inscricaoPaga.retomarParadas(),
    );
  }

  @Cron(CronExpression.EVERY_3_HOURS)
  reconcilePayments() {
    // dentro de um contexto próprio: é o que dá nome, id e origem CRON às
    // escritas da rotina, separando-as de uma ação humana no log
    return runAsJob('reconcilePayments', () => this.reconciliar());
  }

  /**
   * A rotina em si, com dois gatilhos: o relógio, de três em três horas, e o
   * botão do painel, para quem não quer esperar por ele — um pagamento que já
   * foi pago lá e continua pendente aqui é o sintoma de webhook perdido, e
   * esperar três horas por ele é tempo demais com o inscrito na frente.
   *
   * `eventId` recorta a rodada: o botão sempre manda um, para que quem
   * administra uma igreja não dispare a conferência das cobranças das outras.
   * Sem filtro é a rodada completa, que é o que o relógio faz.
   */
  async reconciliar(filtro?: {
    eventId?: string;
  }): Promise<ResumoDaReconciliacao> {
    this.logger.log('⏳ Iniciando reconciliação de pagamentos...');

    // 1. Busca todos os pagamentos pendentes ou em análise no banco
    const pendentes = await this.prisma.payment.findMany({
      where: {
        checkouts: { some: {} },
        AND: [
          {
            OR: [
              {
                status: {
                  in: [PaymentStatus.WAITING, PaymentStatus.IN_ANALYSIS],
                },
              },
              // inscrição só com pagamento: a tentativa trocada por uma nova
              // sai daqui, mas o link dela pode ter sido pago no gateway. O
              // checkout dela expira em 24 h sem pagamento (`desistirSeVelho`)
              {
                status: PaymentStatus.CANCELED,
                intentEventId: { not: null },
              },
            ],
          },
          // a intenção é do evento dela também
          ...(filtro?.eventId
            ? [
                {
                  OR: [
                    { eventId: filtro.eventId },
                    { intentEventId: filtro.eventId },
                  ],
                },
              ]
            : []),
        ],
      },
      select: {
        eventId: true,
        intentEventId: true,
        checkouts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            referenceId: true,
            checkoutId: true,
            provider: true,
            configId: true,
            chargedAmountCents: true,
            createdAt: true,
            status: true,
          },
        },
      },
    });

    // Checkout já dado como morto não volta a ser perguntado. O Pix estático
    // nem vai: nenhum gateway sabe dele (a baixa é manual), e perguntar só
    // enchia o log e o dava por expirado em 24 h — um código que não vence
    const cobrancas: CobrancaPendente[] = pendentes.flatMap((pagamento) =>
      pagamento.checkouts
        .filter(
          (checkout) =>
            checkout.status !== CheckoutStatus.EXPIRED &&
            !ehPixEstatico(checkout.checkoutId),
        )
        .map((checkout) => ({
          ...checkout,
          // a intenção também para com o módulo desligado
          eventId: pagamento.eventId ?? pagamento.intentEventId,
        })),
    );

    // A igreja com o módulo de pagamento desligado fica de fora. Desligar o
    // módulo tem que parar tudo, e a reconciliação é justamente a parte que
    // continua rodando sozinha depois que ninguém está mais olhando a tela —
    // sem este filtro ela seguiria consultando a casa e dando baixa numa
    // igreja que, para o resto do sistema, não cobra mais.
    const desligadas = await this.eventosComModuloDesligado(cobrancas);
    const aReconciliar = cobrancas.filter(
      (cobranca) => !cobranca.eventId || !desligadas.has(cobranca.eventId),
    );

    const puladas = cobrancas.length - aReconciliar.length;

    this.logger.log(
      `Encontrados ${pendentes.length} pagamentos pendentes` +
        (puladas ? ` (${puladas} em igreja com o módulo desligado)` : ''),
    );

    // Uma credencial por configuração, e não uma por cobrança: sem isto a
    // rotina abre o envelope cifrado uma vez por linha pendente.
    const casas = new Map<string, GatewayResolvido | null>();

    let atualizadas = 0;

    // 2. Para cada pagamento, consulta a casa que gerou o checkout
    for (const cobranca of aReconciliar) {
      try {
        const casa = await this.casaDa(cobranca, casas);

        if (!casa) {
          this.logger.warn(
            `Sem credencial de ${cobranca.provider} para ${cobranca.referenceId}; pulando.`,
          );
          continue;
        }

        const charges = await casa.gateway.listCharges(
          cobranca.referenceId,
          casa.context,
          cobranca.checkoutId,
        );

        if (charges.length === 0) {
          await this.desistirSeVelho(cobranca);
          continue;
        }

        const chargeMaisRecente = charges.reduce((atual, item) =>
          item.createdAt > atual.createdAt ? item : atual,
        );

        // Só prossegue se o status for diferente do que está no banco
        const pagamentoNoBanco = await this.prisma.payment.findFirst({
          where: { checkouts: { some: { referenceId: cobranca.referenceId } } },
        });

        if (!pagamentoNoBanco) {
          this.logger.warn(
            `Pagamento com referenceId ${cobranca.referenceId} não encontrado no banco.`,
          );
          continue;
        }

        // "Pago" só vale se o valor bate: a rotina roda sozinha e é justamente
        // ela que confirmaria, sem ninguém olhando, uma cobrança quitada a
        // menos do que devia.
        const statusConferido = conferirValorPago(
          chargeMaisRecente.status,
          chargeMaisRecente.paidAmountCents,
          cobranca.chargedAmountCents,
          cobranca.referenceId,
          await devidoHojeDoCheckout(
            this.prisma,
            cobranca.referenceId,
            cobranca.provider,
          ),
        );

        // a intenção trocada por uma nova só volta se foi paga: "aguardando"
        // no gateway não a ressuscita
        const canceladaSemPagar =
          pagamentoNoBanco.status === PaymentStatus.CANCELED &&
          statusConferido !== PaymentStatus.PAID;

        if (pagamentoNoBanco.status === statusConferido || canceladaSemPagar) {
          this.logger.log(
            `Pagamento ${cobranca.referenceId} já está com status ${statusConferido}, pulando...`,
          );
          continue;
        }

        // 3. Atualiza o status no banco em payments e checkouts
        await this.prisma.$transaction(async (tx) => {
          await tx.payment.updateMany({
            where: {
              checkouts: { some: { referenceId: cobranca.referenceId } },
            },
            data: {
              status: statusConferido,
              method: chargeMaisRecente.method,
              payload: chargeMaisRecente.payload as any,
              // quem respondeu foi o gateway: a cobrança deixa de ser uma
              // linha sem origem e passa a ser governada por ele
              receivedFrom: PaymentReceived.SYSTEM,
              provider: cobranca.provider,
            },
          });

          if (statusConferido === PaymentStatus.PAID) {
            await tx.paymentCheckout.updateMany({
              where: { referenceId: cobranca.referenceId },
              data: { status: CheckoutStatus.INACTIVE },
            });
          }
        });

        // inscrição só com pagamento: o pago que só a rotina viu vira inscrição
        if (
          pagamentoNoBanco.intentEventId &&
          statusConferido === PaymentStatus.PAID
        ) {
          await this.inscricaoPaga.concluir(cobranca.referenceId);
        }

        atualizadas += 1;

        this.logger.log(
          `Pagamento ${cobranca.referenceId} atualizado para ${statusConferido}`,
        );
      } catch (error) {
        if (error instanceof GatewayResourceNotFoundError) {
          this.logger.warn(
            `Pagamento ${cobranca.referenceId} não encontrado em ${cobranca.provider}.`,
          );
          await this.desistirSeVelho(cobranca).catch((erro) =>
            this.logger.error(
              `Falha ao expirar ${cobranca.referenceId}: ${erro.message}`,
            ),
          );
          continue;
        }

        this.logger.error(
          `Erro ao consultar ${cobranca.provider} para referenceId ${cobranca.referenceId}: ${error.message}`,
        );
        continue;
      }
    }

    this.logger.log('✅ Reconciliação finalizada');

    return { conferidas: aReconciliar.length, atualizadas };
  }

  /**
   * O gateway não conhece (mais) o pedido — o do PayPal some da API quando
   * expira. Passado o prazo, o checkout vira EXPIRED e sai das próximas
   * rodadas; sem isto, toda rodada perguntava de novo pelo mesmo pedido.
   *
   * Só o checkout: a cobrança continua pendente, e o inscrito que voltar para
   * pagar ganha um checkout novo. Um aviso atrasado do gateway ainda dá baixa,
   * porque o webhook acha o checkout pela referência, seja qual for o status.
   */
  private async desistirSeVelho(cobranca: CobrancaPendente) {
    if (Date.now() - cobranca.createdAt.getTime() < PRAZO_PARA_DESISTIR) {
      return;
    }

    await this.prisma.paymentCheckout.updateMany({
      where: { referenceId: cobranca.referenceId },
      data: { status: CheckoutStatus.EXPIRED },
    });

    this.logger.log(
      `Checkout ${cobranca.referenceId} expirado: ${cobranca.provider} não o conhece mais.`,
    );
  }

  /**
   * Os eventos cuja igreja está com o módulo de pagamento desligado.
   *
   * Uma consulta só, sobre os eventos que de fato têm cobrança pendente, em vez
   * de uma por cobrança. Devolve os **desligados** e não os ligados de
   * propósito: cobrança sem evento (`eventId` nulo) não tem igreja a consultar,
   * e perguntar pelos ligados a deixaria de fora sem ninguém ter decidido isso.
   */
  private async eventosComModuloDesligado(
    cobrancas: CobrancaPendente[],
  ): Promise<Set<string>> {
    const eventIds = [
      ...new Set(cobrancas.map((c) => c.eventId).filter(Boolean)),
    ] as string[];

    if (!eventIds.length) return new Set();

    const eventos = await this.prisma.event.findMany({
      where: { id: { in: eventIds }, church: SEM_COBRANCA_ONLINE },
      select: { id: true },
    });

    return new Set(eventos.map((evento) => evento.id));
  }

  /**
   * A casa que gerou o checkout, com a credencial reaproveitada entre as
   * cobranças da mesma configuração.
   *
   * O `null` também entra no cache: uma igreja que apagou a credencial tem
   * todas as cobranças dela puladas, e sem guardar a ausência a rotina
   * consultaria o banco uma vez por linha para descobrir o mesmo nada.
   */
  private async casaDa(
    cobranca: CobrancaPendente,
    cache: Map<string, GatewayResolvido | null>,
  ): Promise<GatewayResolvido | null> {
    const chave = cobranca.configId ?? `legado:${cobranca.eventId}`;

    if (cache.has(chave)) return cache.get(chave)!;

    const resolvido = await this.resolver(cobranca);
    cache.set(chave, resolvido);

    return resolvido;
  }

  private async resolver(
    cobranca: CobrancaPendente,
  ): Promise<GatewayResolvido | null> {
    try {
      if (cobranca.configId) {
        return await this.registry.porConfigId(cobranca.configId);
      }

      // Checkout anterior à coluna `configId`: a credencial é a da igreja dona
      // do evento, na casa em que ele nasceu (PagBank, por definição).
      if (!cobranca.eventId) return null;

      const event = await this.prisma.event.findUnique({
        where: { id: cobranca.eventId },
        select: { churchId: true },
      });

      if (!event) return null;

      return await this.registry.porIgrejaEProvider(
        event.churchId,
        cobranca.provider,
      );
    } catch (erro: any) {
      this.logger.warn(
        `Não foi possível abrir a credencial de ${cobranca.provider}: ${erro?.message}`,
      );
      return null;
    }
  }

  /**
   * Tokens de redefinição de senha morrem sozinhos ao serem usados; sobra o
   * caso de quem pediu o código e nunca voltou. A varredura diária impede que
   * essas linhas fiquem paradas no banco depois de vencidas.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  purgeExpiredUserTokens() {
    return runAsJob('purgeExpiredUserTokens', async () => {
      const { count } = await this.prisma.userToken.deleteMany({
        where: { expiresAt: { lte: new Date() } },
      });

      if (count > 0) {
        this.logger.log(`🧹 ${count} token(s) vencido(s) removido(s)`);
      }
    });
  }

  /**
   * O histórico de acesso guarda 1 ano, e as quatro partes juntas: sessões,
   * telas abertas, tentativas de login (entradas) e registro de atividades.
   * São ligadas entre si (a entrada abre a sessão, a atividade aponta para a
   * sessão em que foi feita), e prazos diferentes quebrariam esse vínculo.
   *
   * O Marco Civil (Lei 12.965/2014, art. 15) exige guardar os registros de
   * acesso por pelo menos 6 meses; 1 ano dá folga. A LGPD pede que não fiquem
   * para sempre. O histórico do dinheiro (`PaymentLog`) não entra: tem prazo
   * próprio (fiscal). Ver `docs/sessoes.md`.
   *
   * Com TimescaleDB, atividades, entradas e telas são hypertables e a
   * retenção é dele (`add_retention_policy`, descarta a parte inteira de uma
   * vez — ver a migração `20261130160000_logs_timescale`); aqui sai só o que
   * for tabela comum. Sem Timescale, apaga em lotes: na primeira vez a tabela
   * de atividades pode ter anos de registro, e um `DELETE` único seguraria a
   * tabela por muito tempo.
   */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  purgarHistoricoDeAcesso() {
    return runAsJob('purgarHistoricoDeAcesso', async () => {
      const limite = new Date(
        Date.now() - RETENCAO_DO_ACESSO_DIAS * 86_400_000,
      );
      const emLotes = async (tabela: 'logs' | 'login_attempts') => {
        let total = 0;
        for (;;) {
          const apagadas = await this.prisma.$executeRaw`
            DELETE FROM ${Prisma.raw(`"${tabela}"`)} WHERE "id" IN (
              SELECT "id" FROM ${Prisma.raw(`"${tabela}"`)}
              WHERE "createdAt" < ${limite} LIMIT ${LOTE_DA_LIMPEZA}
            )`;
          total += apagadas;
          if (apagadas < LOTE_DA_LIMPEZA) return total;
        }
      };
      const doTimescale = await this.hypertables();
      const atividades = doTimescale.has('logs') ? 0 : await emLotes('logs');
      const entradas = doTimescale.has('login_attempts')
        ? 0
        : await emLotes('login_attempts');
      const telas = doTimescale.has('session_page_views')
        ? { count: 0 }
        : await this.prisma.sessionPageView.deleteMany({
            where: { createdAt: { lt: limite } },
          });
      // sessão aberta não sai, por mais antiga: só as que acabaram ou venceram
      const sessoes = await this.prisma.userSession.deleteMany({
        where: {
          OR: [{ endedAt: { lt: limite } }, { expiresAt: { lt: limite } }],
        },
      });
      if (atividades || entradas || telas.count || sessoes.count) {
        this.logger.log(
          `🧹 Histórico de acesso com mais de 1 ano removido: ${sessoes.count} sessão(ões), ${telas.count} tela(s), ${entradas} entrada(s), ${atividades} atividade(s)`,
        );
      }
    });
  }

  /** As tabelas que são hypertables (vazio num Postgres sem Timescale) */
  private async hypertables(): Promise<Set<string>> {
    const [{ tem }] = await this.prisma.$queryRaw<{ tem: boolean }[]>`
      SELECT to_regclass('timescaledb_information.hypertables') IS NOT NULL AS tem`;
    if (!tem) return new Set();
    const linhas = await this.prisma.$queryRaw<{ nome: string }[]>`
      SELECT hypertable_name AS nome FROM timescaledb_information.hypertables`;
    return new Set(linhas.map((l) => l.nome));
  }

  /**
   * O sininho não guarda tudo para sempre: some a notificação lida há mais de
   * 90 dias e a não lida com mais de 180. A `Notification` fica mais tempo,
   * porque é ela que impede a mesma origem de avisar de novo (o evento
   * desligado e religado); sem ninguém para ler e com mais de um ano, sai
   * também — o evento religado um ano depois pode avisar de novo.
   */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  purgeOldNotifications() {
    return runAsJob('purgeOldNotifications', async () => {
      const dias = (n: number) => new Date(Date.now() - n * 86_400_000);
      const { count } = await this.prisma.notificationRecipient.deleteMany({
        where: {
          OR: [
            { readAt: { lt: dias(90) } },
            { readAt: null, createdAt: { lt: dias(180) } },
          ],
        },
      });

      const orfas = await this.prisma.notification.deleteMany({
        where: { createdAt: { lt: dias(365) }, recipients: { none: {} } },
      });

      if (count > 0 || orfas.count > 0) {
        this.logger.log(
          `🧹 ${count} notificação(ões) antiga(s) removida(s), ${orfas.count} origem(ns) esquecida(s)`,
        );
      }
    });
  }
}
