import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  FinancialCategory,
  FinancialEntry,
  FinancialEntrySource,
  FinancialEntryType,
  TimeSource,
  TreasuryAccount,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { PluggyService, contaDoBanco } from 'src/pluggy/pluggy.service';
import {
  DO_BANCO,
  categoriaCabeNoTipo,
  diaEmBrasilia,
  lancamentoDaTransacao,
  veioDoBanco,
} from './categorias';
import { arredondar, doDia, paraDia } from './dizimistas.service';
import {
  CreateEntryDto,
  ListEntriesQuery,
  UpdateEntryDto,
} from './dto/tesouraria.dto';

/** O que a tela precisa de cada lançamento, inclusive o vínculo da conciliação */
export const PARA_TELA = {
  user: { select: { id: true, fullName: true } },
  reconciledBy: { select: { id: true } },
  bankAccountRef: { select: { id: true, name: true } },
} satisfies Prisma.FinancialEntryInclude;

/**
 * O lançamento manual já conciliado sai dos totais: o par conta uma vez, pelo
 * do banco (ver `ConciliacaoService`).
 */
export const CONTA_NOS_TOTAIS = { reconciledWithId: null };

/**
 * A Administrativa é a conta dela: os movimentos dos bancos de Eventos e de
 * Congregações (com a divisão da Pluggy) são das tesourarias de lá.
 */
export const DA_ADMINISTRATIVA = { account: TreasuryAccount.ADMINISTRATIVE };

/**
 * O dízimo que o sistema sugeriu e ninguém confirmou. Entra nas entradas (o
 * dinheiro entrou), e não no total de dízimos. O conciliado fica de fora: a
 * pessoa já disse o que é.
 */
export const DIZIMO_A_CONFIRMAR: Prisma.FinancialEntryWhereInput = {
  category: FinancialCategory.TITHE,
  needsConfirmation: true,
};

/** Filtro do status de conciliação: dos dois lados do vínculo */
const CONCILIADO: Prisma.FinancialEntryWhereInput = {
  OR: [{ reconciledWithId: { not: null } }, { reconciledBy: { isNot: null } }],
};
const PENDENTE: Prisma.FinancialEntryWhereInput = {
  reconciledWithId: null,
  reconciledBy: { is: null },
  // o que "não consta no banco" já foi resolvido: não pede mais conciliação
  notInBankAt: null,
};

/** Teto da lista de um período: um ano de igreja grande cabe com folga */
const LIMITE = 5000;

/** Primeira importação: o extrato dos últimos 90 dias */
const PRIMEIRA_JANELA_DIAS = 90;
/**
 * Importações seguintes recomeçam alguns dias antes da última: transação que
 * estava pendente na leitura anterior só aparece lançada depois, com a data
 * de quando aconteceu. O id único impede que as já importadas dupliquem.
 */
const SOBREPOSICAO_DIAS = 7;

const diasAtras = (dias: number) =>
  diaEmBrasilia(new Date(Date.now() - dias * 86_400_000).toISOString());

/** Campos que o banco define no lançamento importado: não se editam */
const TRAVADOS_NO_IMPORTADO = ['type', 'amount', 'date', 'method'] as const;

/**
 * O livro-caixa da igreja: lançamentos manuais e os importados do extrato
 * pela Pluggy. Como em `DizimistasService`, todo acesso é pela igreja da rota
 * e pelo id juntos.
 */
@Injectable()
export class LancamentosService {
  private readonly logger = new Logger(LancamentosService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pluggy: PluggyService,
  ) {}

  /**
   * Os lançamentos do período com os filtros, e o resumo do período inteiro.
   * O resumo ignora tipo, categoria, origem e busca de propósito: os cards
   * dizem quanto entrou e saiu no período, não quanto há na tabela filtrada.
   */
  async listar(churchId: string, q: ListEntriesQuery) {
    const hoje = diaEmBrasilia(new Date().toISOString());
    const de = q.de ?? `${hoje.slice(0, 8)}01`;
    const ate = q.ate ?? hoje;
    if (de > ate) {
      throw new BadRequestException('O início do período é depois do fim');
    }

    const doPeriodo: Prisma.FinancialEntryWhereInput = {
      churchId,
      ...DA_ADMINISTRATIVA,
      date: { gte: paraDia(de), lte: paraDia(ate) },
    };
    const busca = q.busca?.trim();

    const [lancamentos, porTipo, dizimos, aConfirmar, distribuidos] =
      await Promise.all([
        this.prisma.financialEntry.findMany({
          where: {
            ...doPeriodo,
            ...(q.type ? { type: q.type } : {}),
            ...(q.category ? { category: q.category } : {}),
            ...(q.source ? { source: q.source } : {}),
            ...(q.conciliacao === 'conciliado' ? CONCILIADO : {}),
            ...(q.conciliacao === 'pendente' ? PENDENTE : {}),
            ...(q.contaId ? { bankAccountId: q.contaId } : {}),
            ...(q.pendencia === 'hora'
              ? { time: null, AND: { source: { in: DO_BANCO } } }
              : {}),
            ...(q.pendencia === 'dizimo' ? { AND: DIZIMO_A_CONFIRMAR } : {}),
            ...(busca
              ? {
                  OR: [
                    { description: { contains: busca, mode: 'insensitive' } },
                    { payerName: { contains: busca, mode: 'insensitive' } },
                    {
                      user: {
                        fullName: { contains: busca, mode: 'insensitive' },
                      },
                    },
                  ],
                }
              : {}),
          },
          include: PARA_TELA,
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
          take: LIMITE,
        }),
        this.prisma.financialEntry.groupBy({
          by: ['type'],
          where: { ...doPeriodo, ...CONTA_NOS_TOTAIS },
          _sum: { amount: true },
        }),
        this.prisma.financialEntry.aggregate({
          where: {
            ...doPeriodo,
            ...CONTA_NOS_TOTAIS,
            category: FinancialCategory.TITHE,
            needsConfirmation: false,
          },
          _sum: { amount: true },
        }),
        this.prisma.financialEntry.aggregate({
          where: { ...doPeriodo, ...CONTA_NOS_TOTAIS, ...DIZIMO_A_CONFIRMAR },
          _sum: { amount: true },
          _count: { _all: true },
        }),
        // sem a divisão dos bancos, o evento e a congregação distribuem do
        // extrato daqui: o que foi para eles sai dos totais da Administrativa
        this.prisma.treasuryAllocation.findMany({
          where: { entry: { ...doPeriodo, ...CONTA_NOS_TOTAIS } },
          select: {
            amount: true,
            entry: {
              select: { type: true, category: true, needsConfirmation: true },
            },
          },
        }),
      ]);

    const distribuido = (
      filtro: (e: {
        type: string;
        category: string;
        needsConfirmation: boolean;
      }) => boolean,
    ) =>
      distribuidos
        .filter((d) => filtro(d.entry))
        .reduce((total, d) => total + Number(d.amount), 0);
    const soma = (tipo: FinancialEntryType) =>
      Number(porTipo.find((g) => g.type === tipo)?._sum.amount ?? 0) -
      distribuido((e) => e.type === tipo);
    const entradas = soma(FinancialEntryType.INCOME);
    const saidas = soma(FinancialEntryType.EXPENSE);

    return {
      de,
      ate,
      resumo: {
        entradas: arredondar(entradas),
        saidas: arredondar(saidas),
        saldo: arredondar(entradas - saidas),
        dizimos: arredondar(
          Number(dizimos._sum.amount ?? 0) -
            distribuido(
              (e) =>
                e.category === FinancialCategory.TITHE && !e.needsConfirmation,
            ),
        ),
        /** sugeridos pelo sistema, fora do total de dízimos até confirmar */
        dizimosAConfirmar: {
          quantidade: aConfirmar._count._all,
          valor: arredondar(Number(aConfirmar._sum.amount ?? 0)),
        },
      },
      lancamentos: lancamentos.map(paraTela),
      /** chegou no teto: a tela avisa para encurtar o período */
      cortado: lancamentos.length === LIMITE,
    };
  }

  async criar(churchId: string, dto: CreateEntryDto, actorId?: string) {
    this.conferirCategoria(dto.category, dto.type);
    await this.conferirDizimista(churchId, dto.userId);
    await this.conferirConta(churchId, dto.bankAccountId);

    const criado = await this.prisma.financialEntry.create({
      data: {
        churchId,
        type: dto.type,
        category: dto.category,
        amount: dto.amount,
        date: paraDia(dto.date),
        description: dto.description.trim(),
        method: dto.method ?? null,
        userId: dto.userId ?? null,
        bankAccountId: dto.bankAccountId ?? null,
        ...this.horaDigitada(dto.time, actorId),
        source: FinancialEntrySource.MANUAL,
        createdById: actorId ?? null,
        updatedById: actorId ?? null,
      },
      include: PARA_TELA,
    });
    return paraTela(criado);
  }

  /**
   * No importado do banco, valor, data, tipo e forma são o que o banco diz e
   * não mudam; categoria, descrição e dizimista sim — é para isso que a
   * tesouraria abre o lançamento importado. A hora só se digita quando o banco
   * não mandou.
   */
  async atualizar(
    churchId: string,
    id: string,
    dto: UpdateEntryDto,
    actorId?: string,
  ) {
    const atual = await this.exigir(churchId, id);

    if (veioDoBanco(atual.source)) {
      const mexeu = TRAVADOS_NO_IMPORTADO.filter((campo) => {
        if (dto[campo] === undefined) return false;
        if (campo === 'amount') return Number(atual.amount) !== dto.amount;
        if (campo === 'date') return doDia(atual.date) !== dto.date;
        return atual[campo] !== dto[campo];
      });
      if (mexeu.length) {
        throw new BadRequestException(
          'Lançamento importado do banco: valor, data, tipo e forma vêm do extrato e não mudam',
        );
      }
      if (
        dto.bankAccountId !== undefined &&
        dto.bankAccountId !== atual.bankAccountId
      ) {
        throw new BadRequestException(
          'Lançamento importado do banco: a conta é a do extrato e não muda',
        );
      }
    }
    if (
      atual.timeSource === TimeSource.BANK &&
      dto.time !== undefined &&
      dto.time !== atual.time
    ) {
      throw new BadRequestException(
        'A hora deste lançamento veio do banco e não muda',
      );
    }

    const tipo = dto.type ?? atual.type;
    this.conferirCategoria(dto.category ?? atual.category, tipo);
    if (dto.userId) await this.conferirDizimista(churchId, dto.userId);
    await this.conferirConta(churchId, dto.bankAccountId);

    const salvo = await this.prisma.financialEntry.update({
      where: { id },
      data: {
        ...(atual.source === FinancialEntrySource.MANUAL
          ? {
              ...(dto.type ? { type: dto.type } : {}),
              ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
              ...(dto.date ? { date: paraDia(dto.date) } : {}),
              ...(dto.method !== undefined ? { method: dto.method } : {}),
              ...(dto.bankAccountId !== undefined
                ? { bankAccountId: dto.bankAccountId }
                : {}),
            }
          : {}),
        // trocar a categoria é dizer o que o lançamento é; gravar de novo a
        // mesma não confirma o dízimo sugerido — para isso há o botão
        ...(dto.category && dto.category !== atual.category
          ? { category: dto.category, ...this.decididoPor(actorId) }
          : {}),
        ...(dto.time !== undefined && dto.time !== atual.time
          ? this.horaDigitada(dto.time, actorId)
          : {}),
        ...(dto.description !== undefined
          ? { description: dto.description.trim() }
          : {}),
        ...(dto.userId !== undefined ? { userId: dto.userId } : {}),
        updatedById: actorId ?? null,
      },
      include: PARA_TELA,
    });
    return paraTela(salvo);
  }

  /**
   * Só o manual. O importado voltaria na próxima importação — o id dele no
   * banco é o que impede a duplicata, e apagar a linha apagaria essa trava.
   */
  async remover(churchId: string, id: string) {
    const atual = await this.exigir(churchId, id);
    if (veioDoBanco(atual.source)) {
      throw new BadRequestException(
        'Lançamento importado do banco não pode ser apagado: ajuste a categoria ou a descrição',
      );
    }
    await this.prisma.financialEntry.delete({ where: { id } });
  }

  /**
   * A tesouraria diz que as sugestões são dízimo mesmo. Só mexe no que ainda
   * espera confirmação: dois tesoureiros no mesmo botão não se atrapalham.
   */
  async confirmarDizimos(churchId: string, ids: string[], actorId?: string) {
    const { count } = await this.prisma.financialEntry.updateMany({
      where: {
        churchId,
        ...DA_ADMINISTRATIVA,
        ...DIZIMO_A_CONFIRMAR,
        id: { in: ids },
      },
      data: { ...this.decididoPor(actorId), updatedById: actorId ?? null },
    });
    return { confirmados: count };
  }

  /**
   * Traz o extrato dos bancos da Pluggy como lançamentos. Da última leitura
   * (menos uma folga) até hoje; na primeira, os últimos 90 dias. Pode rodar
   * quantas vezes quiser: transação já importada não duplica (`externalId`
   * único por igreja, `skipDuplicates`).
   */
  async importar(churchId: string, actorId?: string) {
    const integracao = await this.prisma.pluggyIntegration.findUnique({
      where: { churchId },
      select: { lastSyncAt: true, splitByTreasury: true, itemAccounts: true },
    });
    if (!integracao) {
      throw new NotFoundException(
        'A Pluggy não está configurada nesta igreja. Configure em Configurações › Integrações.',
      );
    }

    const ate = diaEmBrasilia(new Date().toISOString());
    const de = integracao.lastSyncAt
      ? diaEmBrasilia(
          new Date(
            integracao.lastSyncAt.getTime() - SOBREPOSICAO_DIAS * 86_400_000,
          ).toISOString(),
        )
      : diasAtras(PRIMEIRA_JANELA_DIAS);

    let transacoes;
    try {
      transacoes = await this.pluggy.transacoes(churchId, de, ate);
    } catch (erro) {
      if (erro instanceof HttpException) throw erro;
      this.logger.warn(
        `Extrato da Pluggy falhou na igreja ${churchId}: ${
          (erro as any)?.response?.status ?? (erro as Error)?.message
        }`,
      );
      throw new BadGatewayException(
        'Não foi possível ler o extrato na Pluggy agora. Tente de novo em alguns minutos.',
      );
    }

    const porCpf = await membrosPorCpf(this.prisma, churchId);

    const { count } = await this.prisma.financialEntry.createMany({
      data: transacoes.map((t) => {
        // cada movimento vai para a conta do banco de onde veio (a divisão
        // da Pluggy); só a Administrativa conhece dízimo e dizimista — na
        // conta de Eventos ou de Congregações, a categoria é a da alocação
        const account = contaDoBanco(integracao, t.itemId);
        const lancamento = lancamentoDaTransacao(t, porCpf);
        return {
          churchId,
          source: FinancialEntrySource.PLUGGY,
          createdById: actorId ?? null,
          updatedById: actorId ?? null,
          ...lancamento,
          ...(account === TreasuryAccount.ADMINISTRATIVE
            ? {}
            : {
                category:
                  lancamento.type === FinancialEntryType.INCOME
                    ? FinancialCategory.OTHER_INCOME
                    : FinancialCategory.OTHER_EXPENSE,
                userId: null,
                needsConfirmation: false,
              }),
          account,
          bankItemId: t.itemId,
        };
      }),
      skipDuplicates: true,
    });

    await this.pluggy.marcarLeitura(churchId);

    return {
      de,
      ate,
      lidas: transacoes.length,
      importadas: count,
      jaExistiam: transacoes.length - count,
    };
  }

  // ----------------------------------------------------------------------

  private conferirCategoria(
    categoria: FinancialCategory,
    tipo: FinancialEntryType,
  ) {
    if (!categoriaCabeNoTipo(categoria, tipo)) {
      throw new BadRequestException(
        tipo === FinancialEntryType.INCOME
          ? 'Esta categoria é de saída, e o lançamento é uma entrada'
          : 'Esta categoria é de entrada, e o lançamento é uma saída',
      );
    }
  }

  /** O dizimista do lançamento precisa ser membro desta igreja */
  private async conferirDizimista(churchId: string, userId?: string | null) {
    if (!userId) return;
    const membro = await this.prisma.user.findFirst({
      where: { id: userId, memberChurchId: churchId },
      select: { id: true },
    });
    if (!membro) {
      throw new BadRequestException('Esta pessoa não é membro desta igreja');
    }
  }

  /** A conta do lançamento precisa ser desta igreja e estar em uso */
  private async conferirConta(churchId: string, contaId?: string | null) {
    if (!contaId) return;
    const conta = await this.prisma.bankAccount.findFirst({
      where: { id: contaId, churchId },
      select: { id: true },
    });
    if (!conta) throw new BadRequestException('Conta não encontrada');
  }

  /** A hora que a pessoa digitou, com quem e quando; nula apaga */
  private horaDigitada(hora: string | null | undefined, actorId?: string) {
    return hora
      ? {
          time: hora,
          timeSource: TimeSource.MANUAL,
          timeSetAt: new Date(),
          timeSetById: actorId ?? null,
        }
      : { time: null, timeSource: null, timeSetAt: null, timeSetById: null };
  }

  private decididoPor(actorId?: string) {
    return {
      needsConfirmation: false,
      classifiedAt: new Date(),
      classifiedById: actorId ?? null,
    };
  }

  private async exigir(churchId: string, id: string) {
    const lancamento = await this.prisma.financialEntry.findFirst({
      where: { id, churchId },
    });
    if (!lancamento) throw new NotFoundException('Lançamento não encontrado');
    return lancamento;
  }
}

/** Os dizimistas são os membros: o CPF do Pix casa com qualquer um deles */
export async function membrosPorCpf(
  prisma: Pick<Prisma.TransactionClient, 'user'>,
  churchId: string,
) {
  const membros = await prisma.user.findMany({
    where: { memberChurchId: churchId },
    select: { id: true, cpf: true, titheAmount: true },
  });
  return new Map(
    membros.map((m) => [
      m.cpf.replace(/\D/g, ''),
      {
        userId: m.id,
        valor: m.titheAmount === null ? null : Number(m.titheAmount),
      },
    ]),
  );
}

/** Valor como número e data como "2026-10-03", que é o que a tela usa */
export function paraTela(
  l: FinancialEntry & {
    user: { id: string; fullName: string } | null;
    reconciledBy: { id: string } | null;
    bankAccountRef?: { id: string; name: string } | null;
  },
) {
  return {
    id: l.id,
    type: l.type,
    category: l.category,
    amount: Number(l.amount),
    date: doDia(l.date),
    description: l.description,
    method: l.method,
    /** "17:57", ou nula quando o banco não mandou e ninguém digitou */
    time: l.time,
    /** a hora do banco não se edita */
    horaDoBanco: l.timeSource === TimeSource.BANK,
    source: l.source,
    /** na tela, de onde o dinheiro entrou ou saiu */
    bankAccount: l.bankAccountRef?.name ?? l.bankAccount,
    bankAccountId: l.bankAccountId,
    pixMessage: l.pixMessage,
    /** dízimo sugerido pelo sistema, esperando alguém confirmar */
    aConfirmar: l.needsConfirmation,
    payerName: l.payerName,
    user: l.user,
    /**
     * Conciliado dos dois lados: o manual aponta para o banco, e o banco é
     * apontado pelo manual. O par conta uma vez nos totais.
     */
    conciliado: !!(l.reconciledWithId || l.reconciledBy),
    /** o par: o id do lado de lá, para a tela de conciliação */
    conciliadoCom: l.reconciledWithId ?? l.reconciledBy?.id ?? null,
    /** manual confirmado fora do extrato (dinheiro em espécie) */
    naoConstaNoBanco: !!l.notInBankAt,
    createdAt: l.createdAt,
  };
}
