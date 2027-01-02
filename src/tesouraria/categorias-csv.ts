import { FinancialCategory, FinancialEntryType } from '@prisma/client';
import { linhasDoCsv } from './extrato/csv';
import { ArquivoInvalido, limpar } from './extrato/tipos';

/** Sem acento, caixa nem espaço repetido: "Dízimos " e "dizimos" são a mesma */
export const normalizar = (texto: string) =>
  limpar(texto)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/**
 * O que a planilha chama de "Dízimos" é o dízimo que o sistema já tem: sem
 * isto a importação criaria uma segunda categoria, que não soma nos dízimos.
 */
export function doSistema(tipo: FinancialEntryType, nome: string) {
  if (tipo !== FinancialEntryType.INCOME) return null;
  if (/^dizimos?$/.test(normalizar(nome))) return FinancialCategory.TITHE;
  if (/^ofertas?$/.test(normalizar(nome))) return FinancialCategory.OFFERING;
  return null;
}

/** Só vem preenchido o que o arquivo trouxe: o resto não muda */
export interface CategoriaDoCsv {
  linha: number;
  type: FinancialEntryType;
  name: string;
  description?: string;
  group?: string;
  reportLine?: string;
  color?: string;
  active?: boolean;
  inTotals?: boolean;
  inRemittanceBase?: boolean;
  /** o nome da despesa */
  deductsFrom?: string;
}

/** Os títulos aceitos em cada coluna, já normalizados e sem "_" */
const COLUNAS = {
  name: ['nome', 'categoria', 'conta'],
  type: ['tipo'],
  description: ['descricao', 'descricao detalhada'],
  group: ['grupo'],
  reportLine: ['conta do balanco', 'linha do relatorio'],
  color: ['cor'],
  active: ['ativa', 'ativo'],
  inTotals: ['entra no balanco', 'conta nos totais', 'entra no relatorio'],
  // o nome antigo de "conta nos totais"
  administrative: ['administrativa'],
  inRemittanceBase: ['entra na base do repasse', 'entra na base do caeb'],
  deductsFrom: ['desconta de', 'desconta da despesa'],
} as const;
type Campo = keyof typeof COLUNAS;

const TIPOS: [RegExp, FinancialEntryType][] = [
  [/^(entradas?|receitas?|e)$/, FinancialEntryType.INCOME],
  [/^(saidas?|despesas?|s)$/, FinancialEntryType.EXPENSE],
];

const LIMITE = 1000;

/**
 * Lê o CSV de categorias. Só "nome" e "tipo" são obrigatórios; coluna que não
 * se conhece é ignorada. A linha com problema fica de fora e diz por quê, sem
 * derrubar as outras: nada entra antes de a pessoa ver a prévia.
 */
export function lerCsvDeCategorias(conteudo: string) {
  const texto = conteudo.replace(/^\uFEFF/, '');
  const titulo = texto.split(/\r?\n/, 1)[0];
  // o Excel em português separa por ponto e vírgula
  const separador = titulo.includes(';') ? ';' : ',';
  const [cabecalho = [], ...linhas] = linhasDoCsv(texto, separador);
  const titulos = cabecalho.map((t) => normalizar(t.replace(/_/g, ' ')));
  const onde = Object.fromEntries(
    (Object.keys(COLUNAS) as Campo[]).map((campo) => [
      campo,
      titulos.findIndex((t) =>
        (COLUNAS[campo] as readonly string[]).includes(t),
      ),
    ]),
  ) as Record<Campo, number>;
  if (onde.name < 0 || onde.type < 0) {
    throw new ArquivoInvalido(
      'O CSV precisa ter as colunas "nome" e "tipo" (Entrada ou Saída)',
    );
  }
  if (linhas.length > LIMITE) {
    throw new ArquivoInvalido(`São no máximo ${LIMITE} linhas por arquivo`);
  }

  const categorias: CategoriaDoCsv[] = [];
  const problemas: { linha: number; nome: string; motivo: string }[] = [];
  const vistas = new Set<string>();

  linhas.forEach((celulas, i) => {
    const linha = i + 2;
    const valor = (campo: Campo) =>
      onde[campo] < 0 ? '' : limpar(celulas[onde[campo]] ?? '');
    const simOuNao = (campo: Campo) => {
      const v = normalizar(valor(campo));
      if (/^(sim|s|true|1|x)$/.test(v)) return true;
      if (/^(nao|n|false|0)$/.test(v)) return false;
      return undefined;
    };
    const name = valor('name');
    const recusar = (motivo: string) =>
      problemas.push({ linha, nome: name, motivo });

    const type = TIPOS.find(([p]) => p.test(normalizar(valor('type'))))?.[1];
    if (!name) return recusar('Sem nome');
    if (name.length > 120) return recusar('Nome com mais de 120 letras');
    if (!type) return recusar('O tipo precisa ser Entrada ou Saída');
    const chave = `${type}:${normalizar(name)}`;
    if (vistas.has(chave)) return recusar('Repetida no arquivo');
    vistas.add(chave);

    const color = valor('color');
    if (color && !/^#[0-9a-f]{6}$/i.test(color)) {
      return recusar('A cor precisa ser como #9FC5E8');
    }
    categorias.push({
      linha,
      type,
      name,
      ...(valor('description')
        ? { description: valor('description').slice(0, 200) }
        : {}),
      ...(valor('group') ? { group: valor('group').slice(0, 120) } : {}),
      ...(valor('reportLine')
        ? { reportLine: valor('reportLine').slice(0, 120) }
        : {}),
      ...(color ? { color: color.toUpperCase() } : {}),
      ...(valor('deductsFrom') ? { deductsFrom: valor('deductsFrom') } : {}),
      ...semVazios({
        active: simOuNao('active'),
        // com as duas colunas no arquivo, um "não" em qualquer uma vale
        inTotals:
          simOuNao('administrative') === false
            ? false
            : simOuNao('inTotals') ?? simOuNao('administrative'),
        inRemittanceBase: simOuNao('inRemittanceBase'),
      }),
    });
  });
  return { categorias, problemas };
}

/** O CSV de grupos é o mesmo formato, só com nome, tipo, descrição e ativo */
export function lerCsvDeGrupos(conteudo: string) {
  const { categorias, problemas } = lerCsvDeCategorias(conteudo);
  return {
    grupos: categorias.map(({ type, name, description, active }) => ({
      type,
      name,
      ...semVazios({ description, active }),
    })),
    problemas,
  };
}

const semVazios = <T extends object>(objeto: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(objeto).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
