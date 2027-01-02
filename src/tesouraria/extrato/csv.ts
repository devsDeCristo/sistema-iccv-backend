import { StatementFormat } from '@prisma/client';
import {
  ArquivoInvalido,
  CORA,
  ExtratoLido,
  MovimentoDoArquivo,
  diaValido,
  emCentavos,
  limpar,
  soDigitos,
} from './tipos';

/** O cabeçalho do CSV do Cora: é por ele que o arquivo se reconhece */
const COLUNAS = [
  'data',
  'transacao',
  'tipo transacao',
  'identificacao',
  'valor',
  'documento contraparte',
  'mensagem pix',
] as const;

const chave = (texto: string) =>
  limpar(texto)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** As linhas do CSV, com aspas, aspas dobradas e quebra dentro do campo */
export function linhasDoCsv(texto: string, separador = ','): string[][] {
  const linhas: string[][] = [];
  let linha: string[] = [];
  let campo = '';
  let entreAspas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (entreAspas) {
      if (c !== '"') campo += c;
      else if (texto[i + 1] === '"') {
        campo += '"';
        i++;
      } else entreAspas = false;
    } else if (c === '"' && campo === '') {
      entreAspas = true;
    } else if (c === separador) {
      linha.push(campo);
      campo = '';
    } else if (c === '\n') {
      linhas.push([...linha, campo]);
      linha = [];
      campo = '';
    } else if (c !== '\r') {
      campo += c;
    }
  }
  if (campo !== '' || linha.length) linhas.push([...linha, campo]);
  return linhas.filter((l) => l.some((c) => c.trim() !== ''));
}

/** "15/12/2026" → "2026-12-15" */
const diaDoCsv = (texto: string) => {
  const [, d, m, a] = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texto.trim()) ?? [];
  const dia = `${a}-${m}-${d}`;
  return diaValido(dia) ? dia : null;
};

/**
 * O período pelo nome do arquivo ("…_01122026_a_16122026_….csv"): o conteúdo
 * não diz, e a primeira e a última linha não contam os dias sem movimento.
 */
export function periodoDoNome(nome: string) {
  const [, de, ate] = /_(\d{8})_a_(\d{8})(?:_|\.|$)/.exec(nome) ?? [];
  if (!de || !ate) return null;
  const dia = (t: string) =>
    `${t.slice(4, 8)}-${t.slice(2, 4)}-${t.slice(0, 2)}`;
  const periodo = { de: dia(de), ate: dia(ate) };
  return diaValido(periodo.de) &&
    diaValido(periodo.ate) &&
    periodo.de <= periodo.ate
    ? periodo
    : null;
}

/** Lê o CSV do Cora. Recusa, com a explicação, o de outro banco */
export function lerCsv(conteudo: string, nomeDoArquivo: string): ExtratoLido {
  const texto = conteudo.replace(/^\uFEFF/, '');
  const [cabecalho, ...linhas] = linhasDoCsv(texto);
  const nomes = (cabecalho ?? []).map(chave);
  if (COLUNAS.some((c) => !nomes.includes(c))) {
    // o relatório de vendas do PagBank tem data e valor e parece um extrato
    throw new ArquivoInvalido(
      /c[oó]digo da transa[cç][aã]o.*valor bruto/i.test(texto.slice(0, 2000))
        ? 'Este é o relatório de vendas do PagBank, e não o extrato da conta'
        : 'Não reconheci este CSV. Por enquanto o extrato por arquivo é só do Cora.',
    );
  }
  const coluna = (linha: string[], nome: (typeof COLUNAS)[number]) =>
    linha[nomes.indexOf(nome)] ?? '';

  const movimentos = linhas.map((linha, i): MovimentoDoArquivo => {
    const dia = diaDoCsv(coluna(linha, 'data'));
    const centavos = emCentavos(coluna(linha, 'valor'));
    if (!dia || centavos === null) {
      throw new ArquivoInvalido(
        `A linha ${i + 2} do CSV está sem data ou valor`,
      );
    }
    return {
      codigo: null,
      dia,
      hora: null,
      centavos,
      operacao: limpar(coluna(linha, 'transacao')),
      nome: limpar(coluna(linha, 'identificacao')) || null,
      documento: soDigitos(coluna(linha, 'documento contraparte')) || null,
      mensagem: limpar(coluna(linha, 'mensagem pix')) || null,
    };
  });

  const dias = movimentos.map((m) => m.dia).sort();
  const periodo = periodoDoNome(nomeDoArquivo) ?? {
    de: dias[0],
    ate: dias[dias.length - 1],
  };
  if (!periodo.de) {
    throw new ArquivoInvalido('O CSV não tem nenhum lançamento');
  }
  return {
    formato: StatementFormat.CSV,
    banco: CORA,
    agencia: null,
    numero: null,
    ...periodo,
    saldo: null,
    movimentos,
  };
}
