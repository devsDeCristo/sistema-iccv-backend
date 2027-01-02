import { StatementFormat } from '@prisma/client';

/** Código do Cora no Banco Central, sem os zeros da frente */
export const CORA = '403';

/** Uma linha do extrato, igual para qualquer formato de arquivo */
export interface MovimentoDoArquivo {
  /** O código do banco (`FITID` do OFX). Nulo no CSV, que não traz */
  codigo: string | null;
  /** "2026-12-27" */
  dia: string;
  /** "17:57" em Brasília; nulo quando o arquivo não diz */
  hora: string | null;
  /** Com sinal: negativo é saída. Em centavos, para não somar resíduo */
  centavos: number;
  /** "Transf Pix recebida", "Boleto pago"… como o banco escreve */
  operacao: string;
  /** A outra ponta: quem pagou ou quem recebeu */
  nome: string | null;
  /** CPF ou CNPJ da outra ponta, só dígitos */
  documento: string | null;
  /** O que a pessoa escreveu no Pix (só o CSV traz) */
  mensagem: string | null;
}

export interface ExtratoLido {
  formato: StatementFormat;
  /** Sem zeros à esquerda */
  banco: string;
  /** Nulos no CSV, que não diz de que conta é */
  agencia: string | null;
  numero: string | null;
  de: string;
  ate: string;
  /** O saldo no banco no fim de um dia completo. Só no OFX */
  saldo: { centavos: number; dia: string } | null;
  movimentos: MovimentoDoArquivo[];
}

/** O arquivo não serve, e o texto diz à pessoa por quê */
export class ArquivoInvalido extends Error {}

/** Espaço repetido vira um só: o banco completa nomes com espaços */
export const limpar = (texto: string) => texto.replace(/\s+/g, ' ').trim();

export const soDigitos = (texto: string) => texto.replace(/\D/g, '');

/**
 * "1234.56", "-500.00", "1902" ou "1.234,56" em centavos, sem passar por
 * ponto flutuante. Nulo quando não é um valor.
 */
export function emCentavos(texto: string): number | null {
  const limpo = texto.trim();
  const decimal = limpo.includes(',')
    ? limpo.replace(/\./g, '').replace(',', '.')
    : limpo;
  const partes = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(decimal);
  if (!partes) return null;
  const [, sinal, inteiro, fracao = ''] = partes;
  const total = Number(inteiro) * 100 + Number(fracao.padEnd(2, '0'));
  return sinal === '-' ? -total : total;
}

/** O dia existe no calendário? "2026-02-30" não */
export function diaValido(dia: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return false;
  const data = new Date(`${dia}T00:00:00.000Z`);
  return !Number.isNaN(data.getTime()) && data.toISOString().startsWith(dia);
}
