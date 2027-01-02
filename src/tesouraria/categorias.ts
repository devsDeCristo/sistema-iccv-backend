import {
  FinancialCategory,
  FinancialEntrySource,
  FinancialEntryType,
  FinancialMethod,
  TimeSource,
} from '@prisma/client';
import { TransacaoDoBanco } from 'src/pluggy/pluggy.service';

/** As origens em que o lançamento é o que o banco diz: Pluggy e arquivo */
export const DO_BANCO: FinancialEntrySource[] = [
  FinancialEntrySource.PLUGGY,
  FinancialEntrySource.BANK_FILE,
];

/** Veio do extrato: dia, valor, tipo e forma não mudam, e não se apaga */
export const veioDoBanco = (origem: FinancialEntrySource) =>
  DO_BANCO.includes(origem);

/** Quais categorias valem para entrada e quais para saída */
export const CATEGORIAS_POR_TIPO: Record<
  FinancialEntryType,
  FinancialCategory[]
> = {
  INCOME: [
    FinancialCategory.TITHE,
    FinancialCategory.OFFERING,
    FinancialCategory.DONATION,
    FinancialCategory.EVENT_INCOME,
    FinancialCategory.OTHER_INCOME,
  ],
  EXPENSE: [
    FinancialCategory.UTILITIES,
    FinancialCategory.RENT,
    FinancialCategory.MAINTENANCE,
    FinancialCategory.SALARIES,
    FinancialCategory.SUPPLIES,
    FinancialCategory.MISSIONS,
    FinancialCategory.EVENT_EXPENSE,
    FinancialCategory.BANK_FEES,
    FinancialCategory.OTHER_EXPENSE,
  ],
};

export const categoriaCabeNoTipo = (
  categoria: FinancialCategory,
  tipo: FinancialEntryType,
) => CATEGORIAS_POR_TIPO[tipo].includes(categoria);

/**
 * Categoria da Pluggy (em inglês) para a nossa, nas saídas. Só as que têm
 * equivalente claro; o resto entra como "outra saída" para a tesouraria
 * reclassificar.
 */
const SAIDAS_DA_PLUGGY: [RegExp, FinancialCategory][] = [
  [/fee|tarif/i, FinancialCategory.BANK_FEES],
  [
    /utilit|electric|energy|water|telecom|internet|phone/i,
    FinancialCategory.UTILITIES,
  ],
  [/rent|aluguel/i, FinancialCategory.RENT],
  [/salar|payroll/i, FinancialCategory.SALARIES],
];

const FORMAS_DA_PLUGGY: Record<string, FinancialMethod> = {
  PIX: FinancialMethod.PIX,
  TED: FinancialMethod.TRANSFER,
  DOC: FinancialMethod.TRANSFER,
  TEF: FinancialMethod.TRANSFER,
  BOLETO: FinancialMethod.BOLETO,
};

/** O dia da transação no horário de Brasília: "2026-10-03" */
export function diaEmBrasilia(iso: string): string {
  // en-CA formata como AAAA-MM-DD
  return new Date(iso).toLocaleDateString('en-CA', {
    timeZone: 'America/Sao_Paulo',
  });
}

/**
 * A hora da transação em Brasília: "17:57". Meia-noite em ponto volta nula: é
 * como o banco manda quando só sabe o dia.
 */
export function horaEmBrasilia(iso: string): string | null {
  const data = new Date(iso);
  if (Number.isNaN(data.getTime()) || /T00:00:00(\.0+)?Z?$/.test(iso)) {
    return null;
  }
  const hora = data.toLocaleTimeString('sv-SE', {
    timeZone: 'America/Sao_Paulo',
  });
  return hora === '00:00:00' ? null : hora.slice(0, 5);
}

/** O dizimista que o CPF do pagador encontrou, e o valor combinado com ele */
export interface DizimistaDoCpf {
  userId: string;
  /** Nulo: sem valor combinado, todo crédito dele é dízimo */
  valor: number | null;
}

/** Mesmo valor, ao centavo: o banco manda 150 e o cadastro tem 150.00 */
const mesmoValor = (a: number, b: number) =>
  Math.round(a * 100) === Math.round(b * 100);

/** O que a mensagem do Pix diz que é; nula quando não diz */
export const categoriaPelaMensagem = (mensagem?: string | null) =>
  /d[ií]zim/i.test(mensagem ?? '')
    ? FinancialCategory.TITHE
    : /ofert/i.test(mensagem ?? '')
    ? FinancialCategory.OFFERING
    : null;

/**
 * O que uma entrada do banco parece ser, e de quem.
 *
 * O CPF acha o membro. A mensagem do Pix ("dízimo", "oferta") vale mais que o
 * valor; sem ela, o valor igual ao dízimo combinado é dízimo, e diferente,
 * oferta. Sem valor combinado, é dízimo — o Pix do dízimo é o caso comum. Sem
 * membro e sem mensagem, é "outra entrada".
 *
 * É sempre um palpite: dízimo sai com `needsConfirmation`, e só conta nos
 * totais depois que uma pessoa confirma.
 */
export function classificarEntrada(
  entrada: {
    documento: string | null;
    /** em reais */
    valor: number;
    mensagem?: string | null;
  },
  dizimistaPorCpf: Map<string, DizimistaDoCpf>,
) {
  const dizimista = entrada.documento
    ? dizimistaPorCpf.get(entrada.documento)
    : undefined;
  const peloValor = !dizimista
    ? FinancialCategory.OTHER_INCOME
    : dizimista.valor === null || mesmoValor(entrada.valor, dizimista.valor)
    ? FinancialCategory.TITHE
    : FinancialCategory.OFFERING;
  const category = categoriaPelaMensagem(entrada.mensagem) ?? peloValor;
  return {
    category,
    userId: dizimista?.userId ?? null,
    needsConfirmation: category === FinancialCategory.TITHE,
  };
}

/**
 * Como uma transação do extrato da Pluggy vira lançamento. A entrada passa
 * por `classificarEntrada`; a saída, pela categoria da Pluggy. Em todos, a
 * tesouraria corrige a categoria se o palpite errar.
 *
 * `dizimistaPorCpf`: CPF (só dígitos) → dizimista.
 */
export function lancamentoDaTransacao(
  t: TransacaoDoBanco,
  dizimistaPorCpf: Map<string, DizimistaDoCpf>,
) {
  const entrada = t.type === 'CREDIT';
  const classificacao = entrada
    ? classificarEntrada(
        { documento: t.payerDocument, valor: t.amount },
        dizimistaPorCpf,
      )
    : {
        category:
          SAIDAS_DA_PLUGGY.find(([padrao]) =>
            padrao.test(t.category ?? ''),
          )?.[1] ?? FinancialCategory.OTHER_EXPENSE,
        userId: null,
        needsConfirmation: false,
      };
  const time = horaEmBrasilia(t.date);

  return {
    type: entrada ? FinancialEntryType.INCOME : FinancialEntryType.EXPENSE,
    ...classificacao,
    amount: t.amount,
    date: new Date(`${diaEmBrasilia(t.date)}T00:00:00.000Z`),
    description: t.description,
    time,
    timeSource: time ? TimeSource.BANK : null,
    method: FORMAS_DA_PLUGGY[t.paymentMethod ?? ''] ?? null,
    externalId: t.id,
    bankAccount: t.conta,
    payerName: t.payerName,
    counterpartyDocument: t.payerDocument,
  };
}
