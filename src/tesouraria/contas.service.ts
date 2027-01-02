import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BankAccount,
  BankAccountKind,
  FinancialEntrySource,
  FinancialEntryType,
  FinancialMethod,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { arredondar, doDia, paraDia } from './dizimistas.service';
import { AtualizarContaDto, CriarContaDto } from './dto/tesouraria.dto';
import { soDigitos } from './extrato/tipos';

type Banco = Pick<Prisma.TransactionClient, 'financialEntry'>;

/** "0403" e "403" são o mesmo banco; "12345-6" e "0123456", a mesma conta */
export const semZeros = (texto: string | null | undefined) =>
  soDigitos(texto ?? '').replace(/^0+/, '');

/**
 * Quanto a conta tem, em centavos: o saldo inicial mais o que entrou e saiu
 * depois dele, de qualquer tesouraria. `ate` corta no fim de um dia.
 *
 * O manual já conciliado não conta: o par dele, que veio do banco, conta.
 */
export async function saldoDaConta(
  prisma: Banco,
  conta: Pick<BankAccount, 'id' | 'openingBalance' | 'openingDate'>,
  ate?: Date,
): Promise<number> {
  const porTipo = await prisma.financialEntry.groupBy({
    by: ['type'],
    where: {
      bankAccountId: conta.id,
      reconciledWithId: null,
      date: { gt: conta.openingDate, ...(ate ? { lte: ate } : {}) },
    },
    _sum: { amount: true },
  });
  const soma = (tipo: FinancialEntryType) =>
    Number(porTipo.find((g) => g.type === tipo)?._sum.amount ?? 0);
  return Math.round(
    (Number(conta.openingBalance) +
      soma(FinancialEntryType.INCOME) -
      soma(FinancialEntryType.EXPENSE)) *
      100,
  );
}

/**
 * As contas da igreja: bancos, caixa em espécie e capital da cooperativa.
 * Dizem onde o dinheiro está; de quem ele é, é a tesouraria do lançamento.
 */
@Injectable()
export class ContasService {
  constructor(private readonly prisma: PrismaService) {}

  async listar(churchId: string) {
    const contas = await this.prisma.bankAccount.findMany({
      where: { churchId },
      include: { _count: { select: { entries: true, imports: true } } },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    return Promise.all(
      contas.map(async (conta) => {
        const [saldo, ultima, comSaldo] = await Promise.all([
          saldoDaConta(this.prisma, conta),
          this.prisma.bankStatementImport.aggregate({
            where: { bankAccountId: conta.id },
            _max: { periodEnd: true },
          }),
          this.prisma.bankStatementImport.findFirst({
            where: {
              bankAccountId: conta.id,
              // antes do saldo inicial não há o que comparar
              closingDate: { gte: conta.openingDate },
            },
            orderBy: [{ closingDate: 'desc' }, { createdAt: 'desc' }],
            select: { closingBalance: true, closingDate: true },
          }),
        ]);

        let conferencia = null;
        if (comSaldo?.closingDate && comSaldo.closingBalance !== null) {
          const noSistema = await saldoDaConta(
            this.prisma,
            conta,
            comSaldo.closingDate,
          );
          const noBanco = Math.round(Number(comSaldo.closingBalance) * 100);
          conferencia = {
            dia: doDia(comSaldo.closingDate),
            noBanco: noBanco / 100,
            noSistema: noSistema / 100,
            diferenca: (noBanco - noSistema) / 100,
          };
        }
        return {
          ...paraTela(conta),
          saldo: saldo / 100,
          /** último dia coberto por um extrato importado */
          importadoAte: doDia(ultima._max.periodEnd),
          /** o saldo que o banco informou no último extrato, contra o nosso */
          conferencia,
          podeApagar: conta._count.entries === 0,
          temExtrato: conta._count.imports > 0,
        };
      }),
    );
  }

  async criar(churchId: string, dto: CriarContaDto, actorId?: string) {
    const dados = this.conferir(dto);
    await this.conferirRepetida(churchId, dados);
    const conta = await this.prisma.bankAccount.create({
      data: {
        ...dados,
        churchId,
        createdById: actorId ?? null,
        updatedById: actorId ?? null,
      },
    });
    if (conta.kind === BankAccountKind.CASH) await this.trazerEspecie(conta);
    return paraTela(conta);
  }

  /**
   * O primeiro caixa da igreja recebe o que já foi lançado em dinheiro depois
   * do saldo inicial: sem isto ele nasceria com o saldo errado.
   */
  private async trazerEspecie(caixa: BankAccount) {
    const caixas = await this.prisma.bankAccount.count({
      where: { churchId: caixa.churchId, kind: BankAccountKind.CASH },
    });
    if (caixas > 1) return;
    await this.prisma.financialEntry.updateMany({
      where: {
        churchId: caixa.churchId,
        source: FinancialEntrySource.MANUAL,
        method: FinancialMethod.CASH,
        bankAccountId: null,
        date: { gt: caixa.openingDate },
      },
      data: { bankAccountId: caixa.id },
    });
  }

  async atualizar(
    churchId: string,
    id: string,
    dto: AtualizarContaDto,
    actorId?: string,
  ) {
    const atual = await this.exigir(churchId, id);
    const dados = this.conferir({
      name: dto.name ?? atual.name,
      kind: dto.kind ?? atual.kind,
      treasury: dto.treasury ?? atual.treasury,
      bankCode: dto.bankCode === undefined ? atual.bankCode : dto.bankCode,
      branch: dto.branch === undefined ? atual.branch : dto.branch,
      number: dto.number === undefined ? atual.number : dto.number,
      openingBalance: dto.openingBalance ?? Number(atual.openingBalance),
      openingDate: dto.openingDate ?? (doDia(atual.openingDate) as string),
    });

    const trocouDeConta =
      semZeros(dados.bankCode) !== semZeros(atual.bankCode) ||
      semZeros(dados.number) !== semZeros(atual.number);
    if (trocouDeConta) {
      // o extrato já importado é da conta antiga: trocar o número misturaria
      // o dinheiro de duas contas
      const extratos = await this.prisma.bankStatementImport.count({
        where: { bankAccountId: id },
      });
      if (extratos) {
        throw new ConflictException(
          'Esta conta já tem extrato importado: o banco e o número não mudam. Cadastre outra conta.',
        );
      }
      await this.conferirRepetida(churchId, dados, id);
    }

    const conta = await this.prisma.bankAccount.update({
      where: { id },
      data: {
        ...dados,
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        updatedById: actorId ?? null,
      },
    });
    return paraTela(conta);
  }

  /** Só a conta sem lançamento. A que já foi usada se desliga */
  async remover(churchId: string, id: string) {
    await this.exigir(churchId, id);
    const lancamentos = await this.prisma.financialEntry.count({
      where: { bankAccountId: id },
    });
    if (lancamentos) {
      throw new ConflictException(
        'Esta conta tem lançamentos e não pode ser apagada. Desligue a conta.',
      );
    }
    await this.prisma.bankAccount.delete({ where: { id } });
  }

  // ----------------------------------------------------------------------

  /** Banco, agência e número só fazem sentido na conta de banco */
  private conferir(dto: CriarContaDto) {
    const doBanco = dto.kind === BankAccountKind.CHECKING;
    const bankCode = doBanco ? semZeros(dto.bankCode) || null : null;
    const number = doBanco ? dto.number?.trim() || null : null;
    if (!!bankCode !== !!number) {
      throw new BadRequestException(
        'Informe o código do banco e o número da conta juntos, ou nenhum dos dois',
      );
    }
    return {
      name: dto.name.trim(),
      kind: dto.kind,
      treasury: dto.treasury,
      bankCode,
      branch: doBanco ? dto.branch?.trim() || null : null,
      number,
      openingBalance: arredondar(dto.openingBalance),
      openingDate: paraDia(dto.openingDate),
    };
  }

  private async conferirRepetida(
    churchId: string,
    conta: { bankCode: string | null; number: string | null },
    menosEsta?: string,
  ) {
    if (!conta.bankCode) return;
    const doMesmoBanco = await this.prisma.bankAccount.findMany({
      where: { churchId, bankCode: conta.bankCode },
      select: { id: true, name: true, number: true },
    });
    const igual = doMesmoBanco.find(
      (c) =>
        c.id !== menosEsta && semZeros(c.number) === semZeros(conta.number),
    );
    if (igual) {
      throw new ConflictException(
        `Esta conta já está cadastrada: ${igual.name}`,
      );
    }
  }

  private async exigir(churchId: string, id: string) {
    const conta = await this.prisma.bankAccount.findFirst({
      where: { id, churchId },
    });
    if (!conta) throw new NotFoundException('Conta não encontrada');
    return conta;
  }
}

const paraTela = (conta: BankAccount) => ({
  id: conta.id,
  name: conta.name,
  kind: conta.kind,
  bankCode: conta.bankCode,
  branch: conta.branch,
  number: conta.number,
  treasury: conta.treasury,
  openingBalance: Number(conta.openingBalance),
  openingDate: doDia(conta.openingDate),
  active: conta.active,
});
