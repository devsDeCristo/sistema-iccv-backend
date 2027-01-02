import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BankAccountKind, CashCount } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { diaEmBrasilia } from './categorias';
import { saldoDaConta } from './contas.service';
import { arredondar, doDia, paraDia } from './dizimistas.service';
import { ContagemDto } from './dto/tesouraria.dto';
import { PARA_TELA, paraTela } from './lancamentos.service';

/** As cédulas e moedas em circulação, em centavos */
export const PECAS = [
  20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 25, 10, 5,
];

const vespera = (dia: Date) => new Date(dia.getTime() - 86_400_000);

/**
 * O caixa: o dinheiro em espécie. É uma conta como as outras (`CASH`), só que
 * ninguém manda o extrato dela: tudo é lançado à mão, e quem confere é a
 * contagem das cédulas.
 */
@Injectable()
export class CaixaService {
  constructor(private readonly prisma: PrismaService) {}

  /** O livro do caixa no período, com o saldo depois de cada lançamento */
  async livro(churchId: string, de?: string, ate?: string, contaId?: string) {
    const contas = await this.prisma.bankAccount.findMany({
      where: { churchId, kind: BankAccountKind.CASH },
      select: {
        id: true,
        name: true,
        active: true,
        openingBalance: true,
        openingDate: true,
      },
      orderBy: [{ active: 'desc' }, { createdAt: 'asc' }],
    });
    const conta = contaId ? contas.find((c) => c.id === contaId) : contas[0];
    if (!conta) {
      if (contaId) throw new NotFoundException('Caixa não encontrado');
      return { conta: null, contas: [] };
    }

    const hoje = diaEmBrasilia(new Date().toISOString());
    const inicio = de ?? `${hoje.slice(0, 8)}01`;
    const fim = ate ?? hoje;
    if (inicio > fim) {
      throw new BadRequestException('O início do período é depois do fim');
    }

    const [anterior, atual, lancamentos, contagens] = await Promise.all([
      saldoDaConta(this.prisma, conta, vespera(paraDia(inicio))),
      saldoDaConta(this.prisma, conta),
      this.prisma.financialEntry.findMany({
        where: {
          churchId,
          bankAccountId: conta.id,
          reconciledWithId: null,
          date: {
            gte: paraDia(inicio),
            lte: paraDia(fim),
            // até o dia do saldo inicial, já está dentro dele
            gt: conta.openingDate,
          },
        },
        include: PARA_TELA,
        orderBy: [
          { date: 'asc' },
          { time: { sort: 'asc', nulls: 'first' } },
          { createdAt: 'asc' },
        ],
      }),
      this.prisma.cashCount.findMany({
        where: { bankAccountId: conta.id },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    let saldo = anterior;
    let entradas = 0;
    let saidas = 0;
    const comSaldo = lancamentos.map((l) => {
      const centavos = Math.round(Number(l.amount) * 100);
      if (l.type === 'INCOME') entradas += centavos;
      else saidas += centavos;
      saldo += l.type === 'INCOME' ? centavos : -centavos;
      return { ...paraTela(l), saldoDepois: saldo / 100 };
    });
    return {
      conta: { id: conta.id, name: conta.name },
      contas: contas.map(({ id, name, active }) => ({ id, name, active })),
      de: inicio,
      ate: fim,
      saldoAnterior: anterior / 100,
      entradas: entradas / 100,
      saidas: saidas / 100,
      saldoNoFim: saldo / 100,
      /** com tudo o que já foi lançado, e não só o período */
      saldoAtual: atual / 100,
      // o mais recente em cima, como em Lançamentos
      lancamentos: comSaldo.reverse(),
      contagens: contagens.map(contagemNaTela),
    };
  }

  /** Guarda a contagem e diz se bate. Não corrige o saldo: quem corrige é um
   * lançamento, que deixa o motivo escrito */
  async contar(churchId: string, dto: ContagemDto, actorId?: string) {
    const conta = await this.prisma.bankAccount.findFirst({
      where: { id: dto.contaId, churchId, kind: BankAccountKind.CASH },
    });
    if (!conta) throw new NotFoundException('Caixa não encontrado');

    const pecas = Object.entries(dto.pecas).filter(([, n]) => n !== 0);
    for (const [valor, quantidade] of pecas) {
      if (
        !PECAS.includes(Number(valor)) ||
        !Number.isInteger(quantidade) ||
        quantidade < 0 ||
        quantidade > 100_000
      ) {
        throw new BadRequestException('Quantidade de cédulas ou moedas errada');
      }
    }
    const total = pecas.reduce((t, [v, n]) => t + Number(v) * n, 0);
    const dia = paraDia(dto.date);
    const noSistema = await saldoDaConta(this.prisma, conta, dia);
    const contagem = await this.prisma.cashCount.create({
      data: {
        bankAccountId: conta.id,
        date: dia,
        pieces: Object.fromEntries(pecas),
        total: total / 100,
        systemBalance: noSistema / 100,
        checkedBy: dto.checkedBy?.trim() || null,
        note: dto.note?.trim() || null,
        createdById: actorId ?? null,
      },
    });
    return contagemNaTela(contagem);
  }
}

const contagemNaTela = (c: CashCount) => ({
  id: c.id,
  date: doDia(c.date),
  pecas: c.pieces as Record<string, number>,
  total: Number(c.total),
  noSistema: Number(c.systemBalance),
  diferenca: arredondar(Number(c.total) - Number(c.systemBalance)),
  checkedBy: c.checkedBy,
  note: c.note,
  createdAt: c.createdAt,
});
