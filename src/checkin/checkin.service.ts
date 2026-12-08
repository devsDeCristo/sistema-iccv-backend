import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { CheckinStatus, PrismaService } from '../prisma';
import { moduloAtivo } from '../event/event-modules';
import { CheckinGateway } from './checkin.gateway';

/** Etapas da fila, na ordem em que a recepção as executa. */
const QUEUE_STATUSES = [CheckinStatus.QUEUED, CheckinStatus.IN_PROGRESS];

/**
 * Quantos candidatos tentar ao chamar o próximo da fila. Com dois operadores
 * disputando a mesma pessoa, a primeira tentativa pode perder a corrida; a
 * segunda já pega outro. Cinco é folga de sobra para a escala de um evento.
 */
const NEXT_CANDIDATES = 5;

/**
 * Cobrança que ainda espera dinheiro: aguardando ou recusada. Paga, em
 * análise, estornada ou cancelada não é dívida para o financeiro cobrar.
 */
const EM_ABERTO = [PaymentStatus.WAITING, PaymentStatus.DECLINED];

const reais = (centavos: number) =>
  (centavos / 100).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });

/**
 * Ordena quarto por nome como gente lê: "Quarto 2" antes de "Quarto 10", que a
 * ordenação do banco colocaria depois.
 */
const porNome = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, 'pt-BR', { numeric: true, sensitivity: 'base' });

const hora = (data?: Date | null) =>
  data
    ? data.toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'America/Sao_Paulo',
      })
    : '';

@Injectable()
export class CheckinService {
  private readonly logger = new Logger(CheckinService.name);

  constructor(private prisma: PrismaService, private gateway: CheckinGateway) {}

  /**
   * Projeção usada nas duas telas. Quarto e equipe entram porque a recepção
   * informa isso ao entregar o crachá.
   */
  private readonly registrationSelect = {
    userId: true,
    eventId: true,
    user: {
      select: {
        id: true,
        fullName: true,
        badgeName: true,
        profilePhotoUrl: true,
        registrationNumber: true,
        cpf: true,
        cellphone: true,
        city: true,
        bedrooms: {
          select: {
            bedrooms: { select: { id: true, name: true, eventId: true } },
          },
        },
        TeamOnUsers: {
          select: {
            role: true,
            team: { select: { id: true, name: true, eventId: true } },
          },
        },
      },
    },
    rolesRegistration: {
      select: {
        role: {
          select: { description: true, group: { select: { name: true } } },
        },
      },
    },
  };

  /** Resolve os ids de operador gravados no check-in para nomes exibíveis. */
  private async operatorNames(checkins: { [key: string]: any }[]) {
    const ids = Array.from(
      new Set(
        checkins
          .flatMap((checkin) => [
            checkin?.badgeDeliveredById,
            checkin?.calledById,
            checkin?.doneById,
          ])
          .filter((id): id is string => !!id),
      ),
    );

    if (!ids.length) return new Map<string, string>();

    const operators = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, fullName: true },
    });

    return new Map(operators.map((op) => [op.id, op.fullName]));
  }

  /**
   * Quanto cada inscrito deve no evento, em centavos: as cobranças em aberto
   * dele, ingresso, produtos e diferença de troca. `amount` já é o devido, com
   * o desconto da inscrição.
   *
   * O recorte é o mesmo da lista de pagamentos do evento
   * (`findPaymentsByEvent`), onde o financeiro dá baixa: o ingresso pela
   * inscrição, e a compra avulsa e a diferença pelo evento. Uma cobrança que
   * contasse aqui e não aparecesse lá seria dívida sem botão de baixa, e a
   * pessoa nunca pegaria o crachá.
   */
  private async emAberto(eventId: string, userIds: string[]) {
    const pagamentos = await this.prisma.payment.findMany({
      where: {
        status: { in: EM_ABERTO },
        OR: [
          { eventUserRole: { is: { eventId, userId: { in: userIds } } } },
          {
            eventId,
            userId: { in: userIds },
            roleRegistrationId: null,
            OR: [
              { productItems: { some: {} } },
              { differenceOfId: { not: null } },
            ],
          },
        ],
      },
      select: { userId: true, amount: true },
    });

    const porUsuario = new Map<string, number>();
    for (const pagamento of pagamentos) {
      porUsuario.set(
        pagamento.userId,
        (porUsuario.get(pagamento.userId) ?? 0) +
          Math.round(pagamento.amount * 100),
      );
    }
    return porUsuario;
  }

  private mapParticipant(
    registration: any,
    checkin: any,
    operators: Map<string, string>,
    centavosEmAberto = 0,
  ) {
    const user = registration.user;
    const eventId = registration.eventId;
    const nome = (id?: string | null) =>
      id ? operators.get(id) || null : null;

    return {
      userId: user.id,
      fullName: user.fullName,
      badgeName: user.badgeName,
      profilePhotoUrl: user.profilePhotoUrl,
      registrationNumber: user.registrationNumber,
      cpf: user.cpf,
      cellphone: user.cellphone,
      city: user.city,
      roles: registration.rolesRegistration.map(
        (item: any) => item.role.description,
      ),
      groups: Array.from(
        new Set(
          registration.rolesRegistration
            .map((item: any) => item.role.group?.name)
            .filter(Boolean),
        ),
      ),
      // quarto e equipe só do evento em questão
      bedroom:
        user.bedrooms.find((item: any) => item.bedrooms.eventId === eventId)
          ?.bedrooms.name || null,
      teams: user.TeamOnUsers.filter(
        (item: any) => item.team.eventId === eventId,
      ).map((item: any) => ({ name: item.team.name, role: item.role })),
      status: checkin?.status || CheckinStatus.PENDING,
      /** o que falta pagar no evento, em reais: o financeiro dá baixa */
      amountDue: centavosEmAberto / 100,
      badgeDeliveredAt: checkin?.badgeDeliveredAt || null,
      calledAt: checkin?.calledAt || null,
      doneAt: checkin?.doneAt || null,
      notes: checkin?.notes || null,
      badgeDeliveredBy: nome(checkin?.badgeDeliveredById),
      calledBy: nome(checkin?.calledById),
      doneBy: nome(checkin?.doneById),
    };
  }

  /** Garante que a pessoa realmente está inscrita antes de qualquer etapa. */
  private async findRegistration(eventId: string, userId: string) {
    const registration = await this.prisma.eventOnUsers.findUnique({
      where: { userId_eventId: { userId, eventId } },
      select: this.registrationSelect,
    });

    if (!registration) {
      throw new NotFoundException('Participante não inscrito neste evento');
    }

    return registration;
  }

  private async participantResponse(eventId: string, userId: string) {
    const [registration, checkin, devido] = await Promise.all([
      this.findRegistration(eventId, userId),
      this.prisma.checkin.findUnique({
        where: { userId_eventId: { userId, eventId } },
      }),
      this.emAberto(eventId, [userId]),
    ]);

    const operators = await this.operatorNames([checkin].filter(Boolean));
    return this.mapParticipant(
      registration,
      checkin,
      operators,
      devido.get(userId),
    );
  }

  /**
   * Lista da recepção: sem termo devolve todos os inscritos do evento, porque a
   * tela mostra a lista inteira e filtra no cliente. Com termo, filtra por
   * nome, CPF ou número de inscrição — sempre restrita aos inscritos do evento.
   */
  async search(eventId: string, query?: string) {
    const termo = (query || '').trim();
    const somenteDigitos = termo.replace(/\D/g, '');
    const numeroInscricao = /^\d+$/.test(termo) ? Number(termo) : undefined;

    const filtros: any[] = [];
    if (termo) {
      filtros.push({ fullName: { contains: termo, mode: 'insensitive' } });
      if (somenteDigitos) {
        filtros.push({ cpf: { contains: somenteDigitos } });
      }
      if (numeroInscricao !== undefined) {
        filtros.push({ registrationNumber: numeroInscricao });
      }
    }

    const registrations = await this.prisma.eventOnUsers.findMany({
      where: {
        eventId,
        ...(filtros.length ? { user: { OR: filtros } } : {}),
      },
      select: this.registrationSelect,
      orderBy: { user: { fullName: 'asc' } },
    });

    const userIds = registrations.map((item) => item.userId);
    const [checkins, devido] = await Promise.all([
      this.prisma.checkin.findMany({
        where: { eventId, userId: { in: userIds } },
      }),
      this.emAberto(eventId, userIds),
    ]);

    const porUsuario = new Map(checkins.map((item) => [item.userId, item]));
    const operators = await this.operatorNames(checkins);

    return registrations.map((registration) =>
      this.mapParticipant(
        registration,
        porUsuario.get(registration.userId),
        operators,
        devido.get(registration.userId),
      ),
    );
  }

  /** Fila do posto de foto: quem já recebeu crachá e ainda não terminou. */
  async queue(eventId: string) {
    const checkins = await this.prisma.checkin.findMany({
      where: { eventId, status: { in: QUEUE_STATUSES } },
      // FIFO por chegada na recepção
      orderBy: { badgeDeliveredAt: 'asc' },
    });

    const registrations = await this.prisma.eventOnUsers.findMany({
      where: { eventId, userId: { in: checkins.map((item) => item.userId) } },
      select: this.registrationSelect,
    });

    const porUsuario = new Map(
      registrations.map((item) => [item.userId, item]),
    );
    const operators = await this.operatorNames(checkins);

    const participantes = checkins
      // a inscrição pode ter sido removida depois do check-in começar
      .filter((checkin) => porUsuario.has(checkin.userId))
      .map((checkin) =>
        this.mapParticipant(porUsuario.get(checkin.userId), checkin, operators),
      );

    return {
      waiting: participantes.filter(
        (item) => item.status === CheckinStatus.QUEUED,
      ),
      inProgress: participantes.filter(
        (item) => item.status === CheckinStatus.IN_PROGRESS,
      ),
    };
  }

  async stats(eventId: string) {
    const [totalInscritos, porStatus] = await Promise.all([
      this.prisma.eventOnUsers.count({ where: { eventId } }),
      this.prisma.checkin.groupBy({
        by: ['status'],
        where: { eventId },
        _count: { _all: true },
      }),
    ]);

    const contagem = (status: CheckinStatus) =>
      porStatus.find((item) => item.status === status)?._count._all || 0;

    const queued = contagem(CheckinStatus.QUEUED);
    const inProgress = contagem(CheckinStatus.IN_PROGRESS);
    const done = contagem(CheckinStatus.DONE);

    return {
      total: totalInscritos,
      queued,
      inProgress,
      done,
      // quem ainda não passou pela recepção; linha inexistente conta como pendente
      pending: Math.max(totalInscritos - queued - inProgress - done, 0),
    };
  }

  /**
   * Quartos que podem receber a pessoa, na ordem em que devem ser tentados:
   * primeiro os do grupo dela, depois os abertos.
   *
   * Quarto com `groupTags` é restrito — só entra quem é de um dos grupos. Sem
   * tag, é aberto e serve de sobra para quando os do grupo acabam. Quarto
   * restrito a outro grupo não entra na lista de jeito nenhum.
   *
   * Quarto sem capacidade definida fica fora: não há como saber se ainda cabe
   * alguém, e enfiar gente ali seria pior que deixar a recepção resolver.
   */
  private async candidateBedrooms(eventId: string, grupos: string[]) {
    const quartos = await this.prisma.bedrooms.findMany({
      where: { eventId },
      select: {
        id: true,
        name: true,
        capacity: true,
        groupTags: true,
        _count: { select: { users: true } },
      },
    });

    const comVaga = quartos.filter(
      (quarto) => !!quarto.capacity && quarto._count.users < quarto.capacity,
    );

    const doGrupo = comVaga
      .filter((quarto) => quarto.groupTags.some((tag) => grupos.includes(tag)))
      .sort(porNome);

    const abertos = comVaga
      .filter((quarto) => quarto.groupTags.length === 0)
      .sort(porNome);

    return [...doGrupo, ...abertos];
  }

  /**
   * Coloca a pessoa num quarto na hora da entrega do crachá.
   *
   * Enche um quarto por vez, na ordem dos nomes: o primeiro quarto do grupo vai
   * até a capacidade antes do segundo começar. Só quando os do grupo acabam é
   * que os abertos entram.
   *
   * Devolve o id do quarto alocado, ou null quando a pessoa já tinha quarto ou
   * não sobrou vaga em nenhum candidato.
   */
  private async allocateBedroom(
    eventId: string,
    userId: string,
    grupos: string[],
  ) {
    /**
     * Evento sem o módulo de quartos não aloca ninguém. Não é só falta de
     * quarto para escolher: a recepção que desligou o módulo não espera que o
     * check-in mexa nisso, e um quarto que sobrou de antes viraria destino de
     * quem entra na fila.
     */
    const evento = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { data: true },
    });

    if (!moduloAtivo(evento?.data, 'bedrooms')) return null;

    const jaTemQuarto = await this.prisma.bedroomsOnUsers.findFirst({
      where: { userId, bedrooms: { eventId } },
      select: { bedroomsId: true },
    });

    // quarto definido antes do evento manda: a alocação não remaneja ninguém
    if (jaTemQuarto) return null;

    for (const quarto of await this.candidateBedrooms(eventId, grupos)) {
      const alocado = await this.prisma.$transaction(async (tx) => {
        /**
         * Trava a linha do quarto antes de contar. É isto que impede dois
         * recepcionistas de ocuparem a última vaga ao mesmo tempo: sem o
         * lock, os dois contariam 3 de 4 e os dois entrariam.
         */
        await tx.$queryRaw`SELECT id FROM bedrooms WHERE id = ${quarto.id} FOR UPDATE`;

        const ocupantes = await tx.bedroomsOnUsers.count({
          where: { bedroomsId: quarto.id },
        });
        if (ocupantes >= quarto.capacity) return false;

        await tx.bedroomsOnUsers.create({
          data: { userId, bedroomsId: quarto.id },
        });
        return true;
      });

      if (alocado) return quarto.id;
    }

    return null;
  }

  /**
   * Libera a vaga que a entrega do crachá alocou — e somente ela. Quarto
   * definido à mão não tem `autoBedroomId` e fica onde está.
   */
  private async releaseAutoBedroom(
    eventId: string,
    userId: string,
    bedroomId?: string | null,
  ) {
    if (!bedroomId) return;

    await this.prisma.bedroomsOnUsers.deleteMany({
      where: { userId, bedroomsId: bedroomId },
    });
    await this.prisma.checkin.update({
      where: { userId_eventId: { userId, eventId } },
      data: { autoBedroomId: null },
    });
  }

  /**
   * Etapa 1 — recepção reconheceu o participante e entregou o crachá.
   * Ele entra na fila do posto de foto.
   *
   * O financeiro vem antes: com cobrança em aberto, o crachá não sai. A baixa
   * do pagamento é a liberação; quem pagou online já chega liberado.
   */
  async deliverBadge(eventId: string, userId: string, operatorId: string) {
    const registration = await this.findRegistration(eventId, userId);

    const devido = (await this.emAberto(eventId, [userId])).get(userId) ?? 0;
    if (devido > 0) {
      const valor = reais(devido);
      throw new ConflictException(
        `Há ${valor} em aberto. Passe no financeiro para dar baixa antes do crachá.`,
      );
    }

    const existente = await this.prisma.checkin.findUnique({
      where: { userId_eventId: { userId, eventId } },
    });

    if (!existente) {
      try {
        await this.prisma.checkin.create({
          data: {
            userId,
            eventId,
            status: CheckinStatus.QUEUED,
            badgeDeliveredAt: new Date(),
            badgeDeliveredById: operatorId,
          },
        });
      } catch (error: any) {
        // P2002: o outro operador criou a linha entre o findUnique e o create
        if (error?.code === 'P2002') {
          throw new ConflictException(
            'Outro operador acabou de entregar o crachá deste participante',
          );
        }
        throw error;
      }
    } else {
      const { count } = await this.prisma.checkin.updateMany({
        // o status no filtro é o que torna a operação segura entre operadores
        where: { userId, eventId, status: CheckinStatus.PENDING },
        data: {
          status: CheckinStatus.QUEUED,
          badgeDeliveredAt: new Date(),
          badgeDeliveredById: operatorId,
          calledAt: null,
          calledById: null,
          doneAt: null,
          doneById: null,
        },
      });

      if (count === 0) {
        const operators = await this.operatorNames([existente]);
        const quem = existente.badgeDeliveredById
          ? operators.get(existente.badgeDeliveredById)
          : null;

        throw new ConflictException(
          `Crachá já entregue${quem ? ` por ${quem}` : ''}${
            existente.badgeDeliveredAt
              ? ` às ${hora(existente.badgeDeliveredAt)}`
              : ''
          }`,
        );
      }
    }

    const grupos: string[] = Array.from(
      new Set(
        registration.rolesRegistration
          .map((item: any) => item.role.group?.name)
          .filter(Boolean),
      ),
    );

    /**
     * O quarto é consequência da entrega, não condição dela: se a alocação
     * falhar, o crachá continua entregue e a recepção resolve o quarto à mão.
     * Derrubar a entrega por causa disso pararia a fila.
     */
    try {
      const bedroomId = await this.allocateBedroom(eventId, userId, grupos);
      if (bedroomId) {
        await this.prisma.checkin.update({
          where: { userId_eventId: { userId, eventId } },
          data: { autoBedroomId: bedroomId },
        });
      }
    } catch (error) {
      this.logger.error(
        `Falha ao alocar quarto do usuario ${userId} no evento ${eventId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }

    this.gateway.notifyQueueChanged(eventId, 'badge-delivered', userId);
    return this.participantResponse(eventId, userId);
  }

  /** Etapa 2 — o posto de foto chama alguém específico da fila. */
  async call(eventId: string, userId: string, operatorId: string) {
    const { count } = await this.prisma.checkin.updateMany({
      where: { userId, eventId, status: CheckinStatus.QUEUED },
      data: {
        status: CheckinStatus.IN_PROGRESS,
        calledAt: new Date(),
        calledById: operatorId,
      },
    });

    if (count === 0) {
      const atual = await this.prisma.checkin.findUnique({
        where: { userId_eventId: { userId, eventId } },
      });

      if (!atual || atual.status === CheckinStatus.PENDING) {
        throw new ConflictException(
          'Este participante ainda não retirou o crachá na recepção',
        );
      }

      const operators = await this.operatorNames([atual]);
      const quem = atual.calledById ? operators.get(atual.calledById) : null;

      throw new ConflictException(
        atual.status === CheckinStatus.DONE
          ? 'O check-in deste participante já foi concluído'
          : `Participante já chamado${quem ? ` por ${quem}` : ''}${
              atual.calledAt ? ` às ${hora(atual.calledAt)}` : ''
            }`,
      );
    }

    this.gateway.notifyQueueChanged(eventId, 'called', userId);
    return this.participantResponse(eventId, userId);
  }

  /**
   * Etapa 2 — chama o primeiro da fila. Se dois operadores clicarem junto,
   * cada um leva um participante diferente em vez de os dois pegarem o mesmo.
   */
  async callNext(eventId: string, operatorId: string) {
    const candidatos = await this.prisma.checkin.findMany({
      where: { eventId, status: CheckinStatus.QUEUED },
      orderBy: { badgeDeliveredAt: 'asc' },
      take: NEXT_CANDIDATES,
      select: { userId: true },
    });

    for (const candidato of candidatos) {
      const { count } = await this.prisma.checkin.updateMany({
        where: {
          userId: candidato.userId,
          eventId,
          status: CheckinStatus.QUEUED,
        },
        data: {
          status: CheckinStatus.IN_PROGRESS,
          calledAt: new Date(),
          calledById: operatorId,
        },
      });

      if (count === 1) {
        this.gateway.notifyQueueChanged(eventId, 'called', candidato.userId);
        return this.participantResponse(eventId, candidato.userId);
      }
    }

    throw new NotFoundException('Não há ninguém aguardando na fila');
  }

  /**
   * Etapa 3 — foto tirada e dados conferidos. Aceita quem está `IN_PROGRESS` e
   * também quem ainda está `QUEUED`, para o caso do operador atender sem clicar
   * em "chamar" antes.
   */
  async complete(
    eventId: string,
    userId: string,
    operatorId: string,
    notes?: string,
  ) {
    const { count } = await this.prisma.checkin.updateMany({
      where: { userId, eventId, status: { in: QUEUE_STATUSES } },
      data: {
        status: CheckinStatus.DONE,
        doneAt: new Date(),
        doneById: operatorId,
        ...(notes !== undefined ? { notes } : {}),
      },
    });

    if (count === 0) {
      const atual = await this.prisma.checkin.findUnique({
        where: { userId_eventId: { userId, eventId } },
      });

      if (!atual || atual.status === CheckinStatus.PENDING) {
        throw new ConflictException(
          'Este participante ainda não retirou o crachá na recepção',
        );
      }

      const operators = await this.operatorNames([atual]);
      const quem = atual.doneById ? operators.get(atual.doneById) : null;

      throw new ConflictException(
        `Check-in já concluído${quem ? ` por ${quem}` : ''}${
          atual.doneAt ? ` às ${hora(atual.doneAt)}` : ''
        }`,
      );
    }

    this.gateway.notifyQueueChanged(eventId, 'completed', userId);
    return this.participantResponse(eventId, userId);
  }

  /**
   * Desfaz uma etapa. Erro de operação acontece no balcão, e sem isso a única
   * saída seria mexer no banco durante o evento.
   */
  async undo(eventId: string, userId: string) {
    const atual = await this.prisma.checkin.findUnique({
      where: { userId_eventId: { userId, eventId } },
    });

    if (!atual || atual.status === CheckinStatus.PENDING) {
      throw new ConflictException('Não há etapa de check-in para desfazer');
    }

    const anterior = {
      [CheckinStatus.DONE]: {
        status: CheckinStatus.IN_PROGRESS,
        doneAt: null,
        doneById: null,
      },
      [CheckinStatus.IN_PROGRESS]: {
        status: CheckinStatus.QUEUED,
        calledAt: null,
        calledById: null,
      },
      [CheckinStatus.QUEUED]: {
        status: CheckinStatus.PENDING,
        badgeDeliveredAt: null,
        badgeDeliveredById: null,
      },
    }[atual.status];

    const { count } = await this.prisma.checkin.updateMany({
      // volta só se ninguém mudou o status enquanto isso
      where: { userId, eventId, status: atual.status },
      data: anterior,
    });

    if (count === 0) {
      throw new ConflictException(
        'O status deste participante mudou. Atualize a tela e tente de novo.',
      );
    }

    // voltar de QUEUED para PENDING é desfazer a entrega do crachá, e o quarto
    // que ela alocou tem de voltar para a fila de vagas junto
    if (atual.status === CheckinStatus.QUEUED) {
      await this.releaseAutoBedroom(eventId, userId, atual.autoBedroomId);
    }

    this.gateway.notifyQueueChanged(eventId, 'undone', userId);
    return this.participantResponse(eventId, userId);
  }

  /**
   * Reverte a entrega do crachá: o participante volta para "não chegou", sem
   * etapa nenhuma de check-in.
   *
   * É diferente do `undo`, que volta uma etapa por vez. Aqui quem erra é a
   * recepção — entregou o crachá para a pessoa errada — e a etapa a desfazer é
   * a primeira, independente de o posto de foto já ter chamado ou concluído
   * depois. Voltar de etapa em etapa deixaria a pessoa parada num meio de
   * caminho que a recepção não tem como resolver.
   *
   * A observação do atendimento é preservada: se o posto de foto anotou algo,
   * a anotação continua valendo quando a pessoa voltar.
   */
  async undoBadgeDelivery(eventId: string, userId: string) {
    await this.findRegistration(eventId, userId);

    // lido antes do update: o próprio update limpa o campo e depois não haveria
    // como saber qual vaga liberar
    const antes = await this.prisma.checkin.findUnique({
      where: { userId_eventId: { userId, eventId } },
      select: { autoBedroomId: true },
    });

    const { count } = await this.prisma.checkin.updateMany({
      // se outro operador reverteu antes, o status já é PENDING e não há o que fazer
      where: { userId, eventId, status: { not: CheckinStatus.PENDING } },
      data: {
        status: CheckinStatus.PENDING,
        badgeDeliveredAt: null,
        badgeDeliveredById: null,
        calledAt: null,
        calledById: null,
        doneAt: null,
        doneById: null,
        autoBedroomId: null,
      },
    });

    if (count === 0) {
      throw new ConflictException(
        'Este participante não tem entrega de crachá para reverter',
      );
    }

    await this.releaseAutoBedroom(eventId, userId, antes?.autoBedroomId);

    this.gateway.notifyQueueChanged(eventId, 'badge-undone', userId);
    return this.participantResponse(eventId, userId);
  }
}
