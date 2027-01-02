import { FinancialCategory, FinancialEntryType } from '@prisma/client';
import { CategoriaComGrupo } from '../categorias.service';

/** O que o relatório precisa de cada lançamento */
export interface LancamentoDoRelatorio {
  type: FinancialEntryType;
  category: FinancialCategory;
  categoryId: string | null;
  /** o sistema sugeriu dízimo e ninguém confirmou */
  needsConfirmation: boolean;
  /** já sem o que foi distribuído para evento ou congregação */
  centavos: number;
  /** "2026-10-03" */
  dia: string;
}

export interface ContaDoRelatorio {
  nome: string;
  /** em centavos, no fim do dia antes do período e no fim dele */
  inicial: number;
  final: number;
}

export interface LinhaDoRelatorio {
  grupo: string;
  nome: string;
  /** um valor por mês do período, na ordem */
  porMes: number[];
  total: number;
  /** do total do lado (receitas ou despesas), 0 a 100 */
  percentual: number;
}

interface Totais {
  receitas: number;
  despesas: number;
  resultado: number;
}

export interface Relatorio {
  ano: number;
  de: number;
  ate: number;
  titulo: string;
  /** os meses do período: as colunas */
  meses: number[];
  comResumo: boolean;
  totais: Totais;
  /** o período anterior do mesmo tamanho; nulo se não há nada nele */
  anterior: (Totais & { titulo: string }) | null;
  receitas: LinhaDoRelatorio[];
  despesas: LinhaDoRelatorio[];
  /** com o resumo, do começo do ano; sem ele, só os do período */
  evolucao: (Totais & {
    mes: number;
    dizimos: number;
    ofertas: number;
    outras: number;
    /** é do período, e não só do ano */
    noPeriodo: boolean;
  })[];
  acumulado: Totais | null;
  /** passa pela conta e não é receita nem despesa */
  foraDoResultado: { grupo: string; entradas: number; saidas: number }[];
  /** ofertas destinadas que já diminuíram a despesa, e não estão nas receitas */
  descontos: { nome: string; despesa: string; valor: number }[];
  /** dentro dos totais, mas ainda sem categoria confirmada */
  aClassificar: { entradas: number; saidas: number; quantidade: number };
  contas: {
    nome: string;
    inicial: number;
    variacao: number;
    final: number;
  }[];
}

export const MESES = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

/** A linha do que ninguém classificou: aparece por último, e nunca some */
export const A_CLASSIFICAR = 'A classificar';
const SEM_GRUPO = 'Outras';

export function tituloDoPeriodo(ano: number, de: number, ate: number) {
  if (de === ate) return `${MESES[de - 1]} de ${ano}`;
  if (de === 1 && ate === 12) return `Ano de ${ano}`;
  if (ate - de === 2 && de % 3 === 1) {
    return `${Math.ceil(ate / 3)}º trimestre de ${ano}`;
  }
  return `${MESES[de - 1]} a ${MESES[ate - 1].toLowerCase()} de ${ano}`;
}

const doisDigitos = (n: number) => String(n).padStart(2, '0');
export const primeiroDia = (ano: number, mes: number) =>
  `${ano}-${doisDigitos(mes)}-01`;
export const ultimoDia = (ano: number, mes: number) =>
  new Date(Date.UTC(ano, mes, 0)).toISOString().slice(0, 10);

/** O período do mesmo tamanho logo antes: pode cair no ano passado */
export function periodoAnterior(ano: number, de: number, ate: number) {
  const tamanho = ate - de + 1;
  const inicio = new Date(Date.UTC(ano, de - 1 - tamanho, 1));
  const fim = new Date(Date.UTC(ano, de - 1, 0));
  const mes = (d: Date) => d.getUTCMonth() + 1;
  const titulo =
    inicio.getUTCFullYear() === fim.getUTCFullYear()
      ? tituloDoPeriodo(fim.getUTCFullYear(), mes(inicio), mes(fim))
      : `${MESES[mes(inicio) - 1]} de ${inicio.getUTCFullYear()} a ${MESES[
          mes(fim) - 1
        ].toLowerCase()} de ${fim.getUTCFullYear()}`;
  return {
    de: inicio.toISOString().slice(0, 10),
    ate: fim.toISOString().slice(0, 10),
    titulo,
  };
}

const emReais = (centavos: number) => centavos / 100;
const totais = (receitas: number, despesas: number): Totais => ({
  receitas: emReais(receitas),
  despesas: emReais(despesas),
  resultado: emReais(receitas - despesas),
});

/**
 * As contas do relatório, todas em centavos, para o total ser exatamente a
 * soma das linhas. Não lê banco nem desenha: o PDF, a planilha e a tela usam
 * este mesmo resultado.
 */
export function montarRelatorio(dados: {
  ano: number;
  de: number;
  ate: number;
  comResumo: boolean;
  categorias: CategoriaComGrupo[];
  /** do período, do anterior e, com resumo, do ano até o fim do período */
  lancamentos: LancamentoDoRelatorio[];
  contas: ContaDoRelatorio[];
}): Relatorio {
  const { ano, de, ate, comResumo } = dados;
  const porId = new Map(dados.categorias.map((c) => [c.id, c]));
  const categoriaDe = (l: LancamentoDoRelatorio) =>
    l.categoryId
      ? porId.get(l.categoryId)
      : dados.categorias.find((c) => c.system && c.system === l.category);

  // as categorias da mesma linha somam juntas mesmo em grupos diferentes: a
  // linha fica no grupo da categoria com o nome dela, ou no da primeira
  const linhaDe = (c: CategoriaComGrupo) => c.reportLine ?? c.name;
  const grupoDaLinha = new Map<string, string>();
  for (const c of dados.categorias) {
    if (!c.inTotals) continue;
    const chave = `${c.type}|${linhaDe(c)}`;
    if (!grupoDaLinha.has(chave) || c.name === linhaDe(c)) {
      grupoDaLinha.set(chave, c.group?.name ?? SEM_GRUPO);
    }
  }

  const classificar = (l: LancamentoDoRelatorio) => {
    const propria = l.needsConfirmation ? undefined : categoriaDe(l);
    // a oferta destinada entra na linha da despesa que ela paga, diminuindo
    const despesa = propria?.deductsFromId
      ? porId.get(propria.deductsFromId)
      : undefined;
    const categoria = despesa ?? propria;
    if (!propria || !categoria) {
      return {
        onde: 'resultado' as const,
        grupo: 'Sem categoria',
        nome: A_CLASSIFICAR,
      };
    }
    if (!propria.inTotals || !categoria.inTotals) {
      return {
        onde: 'fora' as const,
        grupo: propria.group?.name ?? SEM_GRUPO,
      };
    }
    return {
      onde: 'resultado' as const,
      grupo:
        grupoDaLinha.get(`${categoria.type}|${linhaDe(categoria)}`) ??
        SEM_GRUPO,
      nome: linhaDe(categoria),
      categoria,
      desconto: despesa && propria.name,
    };
  };

  const meses = Array.from({ length: ate - de + 1 }, (_, i) => de + i);
  const inicio = primeiroDia(ano, de);
  const fim = ultimoDia(ano, ate);
  const antes = periodoAnterior(ano, de, ate);

  const linhas = {
    INCOME: new Map<string, { grupo: string; nome: string; v: number[] }>(),
    EXPENSE: new Map<string, { grupo: string; nome: string; v: number[] }>(),
  };
  const fora = new Map<string, { entradas: number; saidas: number }>();
  const descontos = new Map<
    string,
    { nome: string; despesa: string; valor: number }
  >();
  const aClassificar = { entradas: 0, saidas: 0, quantidade: 0 };
  const noAnterior = { INCOME: 0, EXPENSE: 0, quantos: 0 };
  const primeiroDaEvolucao = comResumo ? 1 : de;
  const evolucao = Array.from(
    { length: ate - primeiroDaEvolucao + 1 },
    (_, i) => ({
      mes: primeiroDaEvolucao + i,
      INCOME: 0,
      EXPENSE: 0,
      dizimos: 0,
      ofertas: 0,
    }),
  );

  for (const l of dados.lancamentos) {
    const classe = classificar(l);
    const lado = l.type === FinancialEntryType.INCOME ? 'entradas' : 'saidas';
    const noPeriodo = l.dia >= inicio && l.dia <= fim;

    if (classe.onde !== 'resultado') {
      if (noPeriodo) {
        const doGrupo = fora.get(classe.grupo) ?? { entradas: 0, saidas: 0 };
        doGrupo[lado] += l.centavos;
        fora.set(classe.grupo, doGrupo);
      }
      continue;
    }
    const type = classe.desconto ? FinancialEntryType.EXPENSE : l.type;
    const centavos = classe.desconto ? -l.centavos : l.centavos;
    if (l.dia >= antes.de && l.dia <= antes.ate) {
      noAnterior[type] += centavos;
      noAnterior.quantos++;
    }
    const mes = Number(l.dia.slice(5, 7));
    if (l.dia.startsWith(`${ano}-`)) {
      const ponto = evolucao.find((e) => e.mes === mes);
      if (ponto) {
        ponto[type] += centavos;
        const sistema = classe.categoria?.system;
        if (sistema === FinancialCategory.TITHE) ponto.dizimos += l.centavos;
        if (sistema === FinancialCategory.OFFERING) ponto.ofertas += l.centavos;
      }
    }
    if (!noPeriodo) continue;
    if (classe.desconto) {
      const desconto = descontos.get(classe.desconto) ?? {
        nome: classe.desconto,
        despesa: classe.nome,
        valor: 0,
      };
      desconto.valor += l.centavos;
      descontos.set(classe.desconto, desconto);
    }
    if (classe.nome === A_CLASSIFICAR) {
      aClassificar[lado] += l.centavos;
      aClassificar.quantidade++;
    }
    const chave = `${classe.grupo}|${classe.nome}`;
    const linha = linhas[type].get(chave) ?? {
      grupo: classe.grupo,
      nome: classe.nome,
      v: meses.map(() => 0),
    };
    linha.v[mes - de] += centavos;
    linhas[type].set(chave, linha);
  }

  const soma = (v: number[]) => v.reduce((a, b) => a + b, 0);
  const lado = (tipo: FinancialEntryType) => {
    const todas = [...linhas[tipo].values()];
    const total = soma(todas.map((l) => soma(l.v)));
    const doGrupo = new Map<string, number>();
    for (const l of todas) {
      doGrupo.set(l.grupo, (doGrupo.get(l.grupo) ?? 0) + soma(l.v));
    }
    // o grupo que pesa mais primeiro, e o a classificar sempre no fim
    todas.sort(
      (a, b) =>
        Number(a.nome === A_CLASSIFICAR) - Number(b.nome === A_CLASSIFICAR) ||
        (doGrupo.get(b.grupo) ?? 0) - (doGrupo.get(a.grupo) ?? 0) ||
        a.grupo.localeCompare(b.grupo) ||
        soma(b.v) - soma(a.v),
    );
    return {
      total,
      linhas: todas.map(
        (l): LinhaDoRelatorio => ({
          grupo: l.grupo,
          nome: l.nome,
          porMes: l.v.map(emReais),
          total: emReais(soma(l.v)),
          percentual: total ? (soma(l.v) / total) * 100 : 0,
        }),
      ),
    };
  };
  const receitas = lado(FinancialEntryType.INCOME);
  const despesas = lado(FinancialEntryType.EXPENSE);
  const emReaisOsDois = (v: { entradas: number; saidas: number }) => ({
    entradas: emReais(v.entradas),
    saidas: emReais(v.saidas),
  });

  return {
    ano,
    de,
    ate,
    titulo: tituloDoPeriodo(ano, de, ate),
    meses,
    comResumo,
    totais: totais(receitas.total, despesas.total),
    anterior: noAnterior.quantos
      ? {
          titulo: antes.titulo,
          ...totais(noAnterior.INCOME, noAnterior.EXPENSE),
        }
      : null,
    receitas: receitas.linhas,
    despesas: despesas.linhas,
    evolucao: evolucao.map((e) => ({
      mes: e.mes,
      ...totais(e.INCOME, e.EXPENSE),
      dizimos: emReais(e.dizimos),
      ofertas: emReais(e.ofertas),
      outras: emReais(e.INCOME - e.dizimos - e.ofertas),
      noPeriodo: e.mes >= de,
    })),
    acumulado: comResumo
      ? totais(
          soma(evolucao.map((e) => e.INCOME)),
          soma(evolucao.map((e) => e.EXPENSE)),
        )
      : null,
    foraDoResultado: [...fora]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([grupo, v]) => ({ grupo, ...emReaisOsDois(v) })),
    descontos: [...descontos.values()]
      .sort((a, b) => b.valor - a.valor)
      .map((d) => ({ ...d, valor: emReais(d.valor) })),
    aClassificar: {
      ...emReaisOsDois(aClassificar),
      quantidade: aClassificar.quantidade,
    },
    contas: dados.contas.map((c) => ({
      nome: c.nome,
      inicial: emReais(c.inicial),
      variacao: emReais(c.final - c.inicial),
      final: emReais(c.final),
    })),
  };
}
