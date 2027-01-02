import { randomUUID } from 'crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import {
  BankAccount,
  BankAccountKind,
  FinancialCategory,
  FinancialEntrySource,
  FinancialEntryType,
  FinancialMethod,
  Prisma,
  StatementFormat,
  TimeSource,
  TreasuryAccount,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  DizimistaDoCpf,
  categoriaPelaMensagem,
  classificarEntrada,
} from '../categorias';
import { saldoDaConta, semZeros } from '../contas.service';
import { doDia, paraDia } from '../dizimistas.service';
import { ExtratosDto, ImportarExtratosDto } from '../dto/tesouraria.dto';
import { membrosPorCpf } from '../lancamentos.service';
import { lerCsv } from './csv';
import { lerOfx } from './ofx';
import { JaImportado, planejar } from './plano';
import {
  ArquivoInvalido,
  CORA,
  ExtratoLido,
  MovimentoDoArquivo,
} from './tipos';

type Banco = Prisma.TransactionClient;

/**
 * Um lançamento da conta durante a leitura: o que já estava no banco de dados
 * ou o que este pedido vai criar. Os arquivos seguintes enxergam os dois, e é
 * o que faz o OFX e o CSV do mesmo mês, enviados juntos, virarem um só.
 */
interface Registro extends JaImportado {
  type: FinancialEntryType;
  category: FinancialCategory;
  needsConfirmation: boolean;
  time: string | null;
  /** uma pessoa já disse o que é: a mensagem não muda mais a categoria */
  decidido: boolean;
  /** só no que vai ser criado */
  criar: Prisma.FinancialEntryCreateManyInput | null;
  mudou: boolean;
}

interface ArquivoLido {
  nome: string;
  contaId?: string;
  extrato: ExtratoLido | null;
  erro: string | null;
}

/** Importar um ano inteiro não cabe nos 5 s que o Prisma dá a uma transação */
const TEMPO_DA_IMPORTACAO = { maxWait: 10_000, timeout: 60_000 };

const FORMAS: [RegExp, FinancialMethod][] = [
  [/pix/i, FinancialMethod.PIX],
  [/boleto/i, FinancialMethod.BOLETO],
  [/d[eé]bito|cart[aã]o/i, FinancialMethod.CARD],
];

const codigoExterno = (contaId: string, codigo: string) =>
  `ofx:${contaId}:${codigo}`;

/** Um lançamento que vai entrar, para a pessoa conferir antes */
export interface LancamentoNovo {
  dia: string | null;
  descricao: string;
  tipo: FinancialEntryType;
  categoria: FinancialCategory;
  valor: number;
  aConfirmar: boolean;
}

const naTela = (m: MovimentoDoArquivo) => ({
  codigo: m.codigo,
  dia: m.dia,
  operacao: m.operacao,
  nome: m.nome,
  valor: m.centavos / 100,
});

/**
 * O extrato do Cora por arquivo, OFX ou CSV.
 *
 * A prévia e a importação fazem exatamente a mesma conta; a única diferença é
 * gravar. O arquivo não é guardado (tem nome e CPF de quem pagou): fica o
 * registro da importação, com o período, o saldo e os números.
 */
@Injectable()
export class ExtratoService {
  constructor(private readonly prisma: PrismaService) {}

  /** O que aconteceria se importasse. Não grava nada */
  async previa(churchId: string, dto: ExtratosDto) {
    const { resultados } = await this.processar(
      this.prisma,
      churchId,
      this.ler(dto),
      new Set(),
    );
    return { arquivos: resultados };
  }

  /** Tudo ou nada: se um arquivo não serve, nenhum entra */
  async importar(churchId: string, dto: ImportarExtratosDto, actorId?: string) {
    const arquivos = this.ler(dto);
    return this.prisma.$transaction(async (tx) => {
      // duas pessoas importando ao mesmo tempo leriam "não existe" juntas: a
      // segunda espera a primeira terminar. Solta sozinho no fim da transação
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`extrato:${churchId}`}))`;

      const { resultados, registros } = await this.processar(
        tx,
        churchId,
        arquivos,
        new Set(dto.repetidosAceitos ?? []),
      );
      const comProblema = resultados.find((r) => r.erro || !r.conta);
      if (comProblema) {
        throw new BadRequestException(
          `${comProblema.nome}: ${
            comProblema.erro ?? 'cadastre a conta antes de importar'
          }`,
        );
      }

      for (const r of resultados) {
        await tx.bankStatementImport.create({
          data: {
            id: r.id,
            churchId,
            bankAccountId: (r.conta as { id: string }).id,
            format: r.formato as StatementFormat,
            fileName: r.nome,
            periodStart: paraDia(r.de as string),
            periodEnd: paraDia(r.ate as string),
            closingBalance: r.saldo?.noBanco ?? null,
            closingDate: r.saldo ? paraDia(r.saldo.dia) : null,
            readCount: r.lidos,
            createdCount: r.novos,
            existingCount: r.existentes,
            enrichedCount: r.completados,
            createdById: actorId ?? null,
          },
        });
      }

      const criar = registros.filter((r) => r.criar);
      await tx.financialEntry.createMany({
        data: criar.map((r) => ({
          ...(r.criar as Prisma.FinancialEntryCreateManyInput),
          category: r.category,
          needsConfirmation: r.needsConfirmation,
          pixMessage: r.pixMessage,
          createdById: actorId ?? null,
          updatedById: actorId ?? null,
        })),
      });
      for (const r of registros.filter((r) => !r.criar && r.mudou)) {
        await tx.financialEntry.update({
          where: { id: r.id },
          data: {
            category: r.category,
            needsConfirmation: r.needsConfirmation,
            pixMessage: r.pixMessage,
            ...(r.codigo ? { externalId: r.codigo } : {}),
          },
        });
      }
      return { arquivos: resultados };
    }, TEMPO_DA_IMPORTACAO);
  }

  /** As últimas importações, para saber o que já entrou */
  async historico(churchId: string) {
    const importacoes = await this.prisma.bankStatementImport.findMany({
      where: { churchId },
      include: { bankAccount: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return importacoes.map((i) => ({
      id: i.id,
      conta: i.bankAccount,
      formato: i.format,
      nome: i.fileName,
      de: doDia(i.periodStart),
      ate: doDia(i.periodEnd),
      lidos: i.readCount,
      novos: i.createdCount,
      existentes: i.existingCount,
      completados: i.enrichedCount,
      createdAt: i.createdAt,
    }));
  }

  // ----------------------------------------------------------------------

  /**
   * OFX antes do CSV e o mais antigo primeiro. O OFX traz o código do banco, e
   * o CSV só completa com a mensagem do Pix; a ordem inversa também daria
   * certo, mas pareceria que o CSV importou tudo.
   */
  private ler(dto: ExtratosDto): ArquivoLido[] {
    const lidos = dto.arquivos.map(({ nome, conteudo, contaId }) => {
      try {
        const extrato = /<OFX>/i.test(conteudo)
          ? lerOfx(conteudo)
          : lerCsv(conteudo, nome);
        return { nome, contaId, extrato, erro: null };
      } catch (erro) {
        if (!(erro instanceof ArquivoInvalido)) throw erro;
        return { nome, contaId, extrato: null, erro: erro.message };
      }
    });
    const ordem = (a: ArquivoLido) =>
      `${a.extrato?.formato === StatementFormat.CSV ? 1 : 0}${
        a.extrato?.de ?? ''
      }`;
    return lidos.sort((a, b) => ordem(a).localeCompare(ordem(b)));
  }

  private async processar(
    banco: Banco,
    churchId: string,
    arquivos: ArquivoLido[],
    repetidosAceitos: Set<string>,
  ) {
    const [contas, porCpf] = await Promise.all([
      banco.bankAccount.findMany({
        where: { churchId, kind: BankAccountKind.CHECKING, bankCode: CORA },
      }),
      membrosPorCpf(banco, churchId),
    ]);
    const porConta = new Map<string, Registro[]>();
    const resultados: ReturnType<ExtratoService['resultado']>[] = [];

    for (const arquivo of arquivos) {
      const { extrato } = arquivo;
      if (!extrato) {
        resultados.push(this.resultado(arquivo, { erro: arquivo.erro }));
        continue;
      }
      const achada = this.acharConta(contas, extrato, arquivo.contaId);
      if (!achada.conta) {
        resultados.push(
          this.resultado(arquivo, {
            erro: achada.erro,
            contaSugerida: achada.sugerida,
          }),
        );
        continue;
      }
      const { conta } = achada;

      let registros = porConta.get(conta.id);
      if (!registros) {
        registros = await this.registrosDa(banco, conta, arquivos);
        porConta.set(conta.id, registros);
      }
      resultados.push(
        await this.aplicar(
          banco,
          arquivo,
          extrato,
          conta,
          registros,
          porCpf,
          repetidosAceitos,
        ),
      );
    }

    const registros = [...porConta.values()].flat();
    // só agora: um CSV enviado junto com o OFX muda a sugestão do que o OFX
    // trouxe, e a prévia tem de mostrar como vai ficar
    for (const resultado of resultados) {
      if (!resultado.id) continue;
      const novos = registros.filter((r) => r.criar?.importId === resultado.id);
      resultado.dizimosSugeridos = novos.filter(
        (n) => n.needsConfirmation,
      ).length;
      resultado.lancamentos = novos.map((n) => ({
        dia: doDia(n.criar?.date as Date),
        descricao: n.criar?.description as string,
        tipo: n.type,
        categoria: n.category,
        valor: Number(n.criar?.amount),
        aConfirmar: n.needsConfirmation,
      }));
    }
    return { resultados, registros };
  }

  /** Os lançamentos por arquivo desta conta, nos dias que os arquivos cobrem */
  private async registrosDa(
    banco: Banco,
    conta: BankAccount,
    arquivos: ArquivoLido[],
  ): Promise<Registro[]> {
    const dias = arquivos
      .flatMap((a) => a.extrato?.movimentos.map((m) => m.dia) ?? [])
      .sort();
    if (!dias.length) return [];
    const lancamentos = await banco.financialEntry.findMany({
      where: {
        churchId: conta.churchId,
        bankAccountId: conta.id,
        source: FinancialEntrySource.BANK_FILE,
        date: { gte: paraDia(dias[0]), lte: paraDia(dias[dias.length - 1]) },
      },
      select: {
        id: true,
        externalId: true,
        contentKey: true,
        pixMessage: true,
        type: true,
        category: true,
        needsConfirmation: true,
        time: true,
        classifiedAt: true,
        reconciledBy: { select: { id: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return lancamentos.map((l) => ({
      id: l.id,
      codigo: l.externalId?.startsWith('ofx:') ? l.externalId : null,
      contentKey: l.contentKey ?? '',
      pixMessage: l.pixMessage,
      type: l.type,
      category: l.category,
      needsConfirmation: l.needsConfirmation,
      time: l.time,
      decidido: !!l.classifiedAt || !!l.reconciledBy,
      criar: null,
      mudou: false,
    }));
  }

  /** Um arquivo sobre os lançamentos da conta: muda os `registros` e conta */
  private async aplicar(
    banco: Banco,
    arquivo: ArquivoLido,
    extrato: ExtratoLido,
    conta: BankAccount,
    registros: Registro[],
    porCpf: Map<string, DizimistaDoCpf>,
    repetidosAceitos: Set<string>,
  ) {
    const importId = randomUUID();
    // o código vira o id externo, único na igreja, já com a conta
    const movimentos = extrato.movimentos.map((m) => ({
      ...m,
      codigo: m.codigo && codigoExterno(conta.id, m.codigo),
    }));
    const plano = planejar({ movimentos }, registros);

    const aceitos = plano.possiveisRepetidos.filter((p) =>
      repetidosAceitos.has(p.movimento.codigo as string),
    );
    const novos = [
      ...plano.novos,
      ...aceitos.map((a) => ({ ...a, repeticao: 0 })),
    ].map(({ movimento, chave, repeticao }) =>
      this.novo(movimento, chave, repeticao, conta, importId, porCpf),
    );
    registros.push(...novos);

    const porId = new Map(registros.map((r) => [r.id, r]));
    for (const { id, movimento } of plano.recebemCodigo) {
      const registro = porId.get(id) as Registro;
      registro.codigo = movimento.codigo;
      registro.mudou = true;
      if (registro.criar) registro.criar.externalId = movimento.codigo;
    }
    for (const { id, mensagem } of plano.recebemMensagem) {
      const registro = porId.get(id) as Registro;
      registro.pixMessage = mensagem;
      registro.mudou = true;
      const categoria = categoriaPelaMensagem(mensagem);
      if (
        categoria &&
        !registro.decidido &&
        registro.type === FinancialEntryType.INCOME &&
        conta.treasury === TreasuryAccount.ADMINISTRATIVE
      ) {
        registro.category = categoria;
        registro.needsConfirmation = categoria === FinancialCategory.TITHE;
      }
    }

    const total = (tipo: FinancialEntryType) =>
      novos
        .filter((n) => n.type === tipo)
        .reduce((t, n) => t + Math.round(Number(n.criar?.amount) * 100), 0) /
      100;
    return this.resultado(arquivo, {
      id: importId,
      conta: { id: conta.id, name: conta.name },
      novos: novos.length,
      existentes: plano.existentes + plano.recebemCodigo.length,
      completados: plano.recebemCodigo.length + plano.recebemMensagem.length,
      entradas: total(FinancialEntryType.INCOME),
      saidas: total(FinancialEntryType.EXPENSE),
      semHora: novos.filter((n) => !n.time).length,
      possiveisRepetidos: plano.possiveisRepetidos
        .filter((p) => !aceitos.includes(p))
        .map((p) => naTela(p.movimento)),
      saldo: await this.conferirSaldo(banco, conta, extrato, registros),
    });
  }

  private novo(
    m: MovimentoDoArquivo,
    contentKey: string,
    repeticao: number,
    conta: BankAccount,
    importId: string,
    porCpf: Map<string, DizimistaDoCpf>,
  ): Registro {
    const entrada = m.centavos > 0;
    const type = entrada
      ? FinancialEntryType.INCOME
      : FinancialEntryType.EXPENSE;
    const valor = Math.abs(m.centavos) / 100;
    // só a Administrativa conhece dízimo e dizimista, como na Pluggy
    const administrativa = conta.treasury === TreasuryAccount.ADMINISTRATIVE;
    const classificacao =
      entrada && administrativa
        ? classificarEntrada(
            { documento: m.documento, valor, mensagem: m.mensagem },
            porCpf,
          )
        : {
            category: entrada
              ? FinancialCategory.OTHER_INCOME
              : /tarifa/i.test(m.operacao)
              ? FinancialCategory.BANK_FEES
              : FinancialCategory.OTHER_EXPENSE,
            userId: null,
            needsConfirmation: false,
          };
    const id = randomUUID();
    return {
      id,
      codigo: m.codigo,
      contentKey,
      pixMessage: m.mensagem,
      type,
      category: classificacao.category,
      needsConfirmation: classificacao.needsConfirmation,
      time: m.hora,
      decidido: false,
      mudou: false,
      criar: {
        id,
        churchId: conta.churchId,
        type,
        category: classificacao.category,
        userId: classificacao.userId,
        amount: valor,
        date: paraDia(m.dia),
        time: m.hora,
        timeSource: m.hora ? TimeSource.BANK : null,
        description:
          // o nome primeiro: é o que se procura, e a tabela corta o fim
          [m.nome, m.operacao].filter(Boolean).join(' - ').slice(0, 200) ||
          'Lançamento do extrato',
        method: FORMAS.find(([p]) => p.test(m.operacao))?.[1] ?? null,
        source: FinancialEntrySource.BANK_FILE,
        // sem código, o índice distingue dois iguais no mesmo dia
        externalId: m.codigo ?? `csv:${conta.id}:${contentKey}:${repeticao}`,
        contentKey,
        bankAccount: conta.name,
        bankAccountId: conta.id,
        payerName: m.nome,
        counterpartyDocument: m.documento,
        account: conta.treasury,
        importId,
      },
    };
  }

  /**
   * O saldo que o banco informa contra o do sistema no mesmo dia, já com o que
   * este pedido vai criar. Diferença quer dizer que falta extrato no meio, ou
   * que há lançamento manual que não está no banco.
   */
  private async conferirSaldo(
    banco: Banco,
    conta: BankAccount,
    extrato: ExtratoLido,
    registros: Registro[],
  ) {
    if (!extrato.saldo) return null;
    const dia = paraDia(extrato.saldo.dia);
    if (dia < conta.openingDate) return null;
    const jaGravado = await saldoDaConta(banco, conta, dia);
    const aGravar = registros.reduce((total, { criar }) => {
      const data = criar?.date as Date | undefined;
      if (!criar || !data || data <= conta.openingDate || data > dia) {
        return total;
      }
      const centavos = Math.round(Number(criar.amount) * 100);
      return (
        total +
        (criar.type === FinancialEntryType.INCOME ? centavos : -centavos)
      );
    }, 0);
    const noSistema = jaGravado + aGravar;
    return {
      dia: extrato.saldo.dia,
      noBanco: extrato.saldo.centavos / 100,
      noSistema: noSistema / 100,
      diferenca: (extrato.saldo.centavos - noSistema) / 100,
    };
  }

  /** De qual conta é o arquivo. O OFX diz; o CSV depende da pessoa */
  private acharConta(
    contas: BankAccount[],
    extrato: ExtratoLido,
    contaId?: string,
  ): {
    conta: BankAccount | null;
    erro: string | null;
    sugerida?: ReturnType<typeof contaDoExtrato>;
  } {
    const emUso = contas.filter((c) => c.active);
    const conta = extrato.numero
      ? contas.find((c) => semZeros(c.number) === semZeros(extrato.numero))
      : contaId
      ? contas.find((c) => c.id === contaId)
      : emUso.length === 1
      ? emUso[0]
      : undefined;
    if (conta && !conta.active) {
      return { conta: null, erro: `A conta ${conta.name} está desligada` };
    }
    if (conta) return { conta, erro: null };
    if (extrato.numero) {
      return { conta: null, erro: null, sugerida: contaDoExtrato(extrato) };
    }
    return {
      conta: null,
      erro: emUso.length
        ? 'Escolha de qual conta do Cora é este CSV'
        : 'Cadastre a conta do Cora antes. Importando o OFX primeiro, o sistema preenche os dados dela.',
    };
  }

  /** O mesmo formato para o arquivo que deu certo e para o que não deu */
  private resultado(
    arquivo: ArquivoLido,
    dados: {
      id?: string;
      erro?: string | null;
      conta?: { id: string; name: string };
      contaSugerida?: ReturnType<typeof contaDoExtrato>;
      novos?: number;
      existentes?: number;
      completados?: number;
      entradas?: number;
      saidas?: number;
      semHora?: number;
      possiveisRepetidos?: ReturnType<typeof naTela>[];
      saldo?: {
        dia: string;
        noBanco: number;
        noSistema: number;
        diferenca: number;
      } | null;
    },
  ) {
    const { extrato } = arquivo;
    return {
      id: dados.id,
      nome: arquivo.nome,
      formato: extrato?.formato ?? null,
      /** por que este arquivo não entra */
      erro: dados.erro ?? null,
      conta: dados.conta ?? null,
      /** o OFX é de uma conta que não está cadastrada: os dados dela */
      contaSugerida: dados.contaSugerida ?? null,
      de: extrato?.de ?? null,
      ate: extrato?.ate ?? null,
      lidos: extrato?.movimentos.length ?? 0,
      novos: dados.novos ?? 0,
      existentes: dados.existentes ?? 0,
      completados: dados.completados ?? 0,
      entradas: dados.entradas ?? 0,
      saidas: dados.saidas ?? 0,
      dizimosSugeridos: 0,
      semHora: dados.semHora ?? 0,
      possiveisRepetidos: dados.possiveisRepetidos ?? [],
      lancamentos: [] as LancamentoNovo[],
      saldo: dados.saldo ?? null,
    };
  }
}

/**
 * Os dados para cadastrar a conta a partir do OFX. O saldo inicial é o do
 * banco menos o que se moveu até ele, no dia antes do começo do extrato.
 */
function contaDoExtrato(extrato: ExtratoLido) {
  const vespera = new Date(paraDia(extrato.de).getTime() - 86_400_000);
  const movido = extrato.movimentos
    .filter((m) => !extrato.saldo || m.dia <= extrato.saldo.dia)
    .reduce((t, m) => t + m.centavos, 0);
  return {
    name: 'Cora',
    bankCode: extrato.banco,
    branch: extrato.agencia,
    number: extrato.numero,
    openingBalance: extrato.saldo
      ? (extrato.saldo.centavos - movido) / 100
      : null,
    openingDate: doDia(vespera),
  };
}
