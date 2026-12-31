import { PDFDocument, rgb } from 'pdf-lib';
import { rgb as corEmRgb } from '../pdf/cores';
import { embutirLetra, letra } from '../pdf/letra';
import { marcaPurim, TINTA } from '../pdf/purim';

/**
 * Pagamento em dinheiro não tem comprovante: quem recebeu em mãos é a única
 * prova. No lugar do arquivo, a baixa gera este termo, com os dados de quem
 * deu baixa e a declaração de que responde pelo valor até ele chegar à
 * tesouraria.
 */
export interface DadosDoTermo {
  pagamentoId: string;
  valor: number;
  evento: string;
  pagador: { nome: string; cpf?: string | null };
  recebedor: {
    nome: string;
    cpf?: string | null;
    email?: string | null;
    celular?: string | null;
  };
  em: Date;
}

const reais = (valor: number) =>
  valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const cpf = (valor?: string | null) => {
  const d = (valor ?? '').replace(/\D/g, '');
  return d.length === 11
    ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`
    : valor || 'não informado';
};

const dataHora = (data: Date) =>
  data.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  });

const celular = (valor?: string | null) => {
  const d = (valor ?? '').replace(/\D/g, '');
  return /^\d{10,11}$/.test(d)
    ? `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}`
    : valor || 'não informado';
};

export function textoDoTermo(dados: DadosDoTermo) {
  const { recebedor, pagador } = dados;
  return (
    `Eu, ${recebedor.nome}, CPF ${cpf(recebedor.cpf)}, declaro que recebi ` +
    `em dinheiro, em mãos, o valor de ${reais(dados.valor)} de ` +
    `${pagador.nome}, CPF ${cpf(pagador.cpf)}, referente ao evento ` +
    `${dados.evento}, e que dei baixa neste pagamento no sistema em ` +
    `${dataHora(dados.em)}. Assumo a responsabilidade pela guarda deste ` +
    `valor e pelo seu repasse à tesouraria da igreja.`
  );
}

type Peso = 400 | 600;

/**
 * Quebra o texto em linhas que cabem na largura, palavra por palavra. A que
 * sozinha não cabe (e-mail comprido) parte depois de um ponto, arroba ou traço.
 */
function quebrar(texto: string, peso: Peso, tamanho: number, largura: number) {
  const cabe = (trecho: string) =>
    letra(peso).largura(trecho, tamanho) <= largura;
  const linhas: string[] = [];
  let atual = '';
  for (let palavra of letra(peso).limpar(texto).split(' ')) {
    const junto = atual ? `${atual} ${palavra}` : palavra;
    if (cabe(junto)) {
      atual = junto;
      continue;
    }
    if (atual) linhas.push(atual);
    while (!cabe(palavra)) {
      let corte = palavra.length - 1;
      while (corte > 1 && !cabe(palavra.slice(0, corte))) corte--;
      const separador = Math.max(
        ...['.', '@', '-', '_'].map((c) => palavra.lastIndexOf(c, corte - 1)),
      );
      if (separador > 3) corte = separador + 1;
      linhas.push(palavra.slice(0, corte));
      palavra = palavra.slice(corte);
    }
    atual = palavra;
  }
  if (atual) linhas.push(atual);
  return linhas;
}

/** A4, em pontos */
const LARGURA = 595.28;
const ALTURA = 841.89;
const MARGEM = 42;
const UTIL = LARGURA - 2 * MARGEM;

const BRANCO = '#ffffff';
const NOITE = '#1f1530';
const OURO = '#edaa3b';
const CREME = '#fcf4e6';
const FIO = '#ead9b8';
const OCRE = '#8a5a00';
const CINZA = '#564e60';

/** O que os rótulos do termo escrevem; os dados trazem as letras deles */
const LETRAS_DOS_ROTULOS =
  'Termo de recebimento em dinheiro Gerado pelo sistema na baixa manual de um pagamento em dinheiro, no lugar do comprovante. Tesouraria Evento Data da baixa Valor recebido Quem pagou Quem recebeu e deu baixa CPF E-mail Celular Declaração Pagamento não informado';

/** Os contornos da marca, com a cor de cada um; a unidade é a do desenho */
const contornosDaMarca = () =>
  [...marcaPurim(true).matchAll(/<path [^>]*>/g)].map(([tag]) => ({
    d: / d="([^"]*)"/.exec(tag)![1],
    cor: /fill="([^"]*)"/.exec(tag)![1],
  }));

/** Retângulo de cantos redondos, com o raio da esquerda e o da direita */
const caixa = (
  x: number,
  y: number,
  l: number,
  a: number,
  esquerda = 0,
  direita = esquerda,
) =>
  `M${x + esquerda} ${y}H${x + l - direita}` +
  `a${direita} ${direita} 0 0 1 ${direita} ${direita}V${y + a - direita}` +
  `a${direita} ${direita} 0 0 1 ${-direita} ${direita}H${x + esquerda}` +
  `a${esquerda} ${esquerda} 0 0 1 ${-esquerda} ${-esquerda}V${y + esquerda}` +
  `a${esquerda} ${esquerda} 0 0 1 ${esquerda} ${-esquerda}Z`;

const circulo = (x: number, y: number, r: number) =>
  caixa(x - r, y - r, 2 * r, 2 * r, r);

/**
 * O termo em PDF, só com `pdf-lib`: sai no meio da baixa, e abrir o Chrome
 * ali faria o caixa esperar. As medidas são em pontos, a partir do alto.
 */
export async function termoDeRecebimento(dados: DadosDoTermo): Promise<Buffer> {
  const { evento, pagador, recebedor } = dados;
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Termo de recebimento em dinheiro · ${pagador.nome}`);
  pdf.setLanguage('pt-BR');
  const pagina = pdf.addPage([LARGURA, ALTURA]);

  const valor = reais(dados.valor);
  const quando = dataHora(dados.em).replace(', ', ' às ');
  const declaracao = textoDoTermo(dados);
  const escrito = letra(400).limpar(
    [
      LETRAS_DOS_ROTULOS,
      declaracao,
      quando,
      dados.pagamentoId,
      recebedor.email ?? '',
      celular(recebedor.celular),
      '?',
    ].join(' '),
  );
  const fontes = {
    400: await embutirLetra(pdf, 400, escrito),
    600: await embutirLetra(pdf, 600, escrito),
  };

  const cor = (hex: string) => {
    const [r, g, b] = corEmRgb(hex);
    return rgb(r / 255, g / 255, b / 255);
  };
  const pintar = (d: string, hex: string) =>
    pagina.drawSvgPath(d, { x: 0, y: ALTURA, color: cor(hex) });
  const largura = (texto: string, tamanho: number, peso: Peso) =>
    letra(peso).largura(letra(peso).limpar(texto), tamanho);
  /** `y` é a linha de base */
  const escrever = (
    texto: string,
    x: number,
    y: number,
    tamanho: number,
    peso: Peso = 400,
    hex = TINTA,
  ) =>
    pagina.drawText(letra(peso).limpar(texto), {
      x,
      y: ALTURA - y,
      size: tamanho,
      font: fontes[peso],
      color: cor(hex),
    });
  /** Um texto de várias linhas, a partir do alto `y`; devolve onde termina */
  const paragrafo = (
    texto: string,
    x: number,
    y: number,
    tamanho: number,
    peso: Peso,
    hex: string,
    l: number,
    entrelinha: number,
  ) => {
    for (const linha of quebrar(texto, peso, tamanho, l)) {
      escrever(linha, x, y + tamanho, tamanho, peso, hex);
      y += tamanho * entrelinha;
    }
    return y;
  };

  // ---- faixa do alto
  pintar(caixa(0, 0, LARGURA, 42.5), NOITE);
  pintar(caixa(0, 42.5, LARGURA, 3.4), OURO);
  for (const contorno of contornosDaMarca()) {
    pagina.drawSvgPath(contorno.d, {
      x: MARGEM,
      y: ALTURA - 14.82,
      scale: 12.859 / 251,
      color: cor(contorno.cor),
    });
  }
  escrever(
    'Tesouraria',
    LARGURA - MARGEM - largura('Tesouraria', 12, 600),
    25.6,
    12,
    600,
    BRANCO,
  );

  let y = paragrafo(
    'Termo de recebimento em dinheiro',
    MARGEM,
    70,
    22,
    600,
    TINTA,
    UTIL,
    1.15,
  );
  y = paragrafo(
    'Gerado pelo sistema na baixa manual de um pagamento em dinheiro, no lugar do comprovante.',
    MARGEM,
    y + 3,
    9.5,
    400,
    CINZA,
    UTIL,
    1.3,
  );
  y += 16;

  // ---- o recibo: à esquerda o evento, no canhoto escuro o valor
  const canhoto = 186;
  const corte = LARGURA - MARGEM - canhoto;
  const larguraDoEvento = corte - MARGEM - 36;
  const linhasDoEvento = quebrar(evento, 600, 14, larguraDoEvento).length;
  const altura = Math.max(104, 72 + linhasDoEvento * 17.5);
  let corpoDoValor = 30;
  while (largura(valor, corpoDoValor, 600) > canhoto - 36) corpoDoValor--;

  pintar(caixa(MARGEM, y, UTIL - canhoto, altura, 10, 0), CREME);
  pintar(caixa(corte, y, canhoto, altura, 0, 10), NOITE);
  pintar(circulo(corte, y, 7), BRANCO);
  pintar(circulo(corte, y + altura, 7), BRANCO);
  pagina.drawLine({
    start: { x: corte, y: ALTURA - y - 14 },
    end: { x: corte, y: ALTURA - y - altura + 14 },
    color: cor(BRANCO),
    dashArray: [2, 4],
    lineCap: 1,
  });

  escrever('Evento', MARGEM + 18, y + 25, 9, 600, OCRE);
  paragrafo(evento, MARGEM + 18, y + 29, 14, 600, TINTA, larguraDoEvento, 1.25);
  escrever('Data da baixa', MARGEM + 18, y + altura - 28, 9, 600, OCRE);
  escrever(quando, MARGEM + 18, y + altura - 14, 11);
  const meio = y + altura / 2;
  escrever('Valor recebido', corte + 20, meio - 14, 9.5, 400, '#d9caf0');
  escrever(
    valor,
    corte + 20,
    meio + corpoDoValor * 0.62,
    corpoDoValor,
    600,
    BRANCO,
  );
  y += altura + 16;

  // ---- de quem para quem
  const vao = 34;
  const larguraDaFicha = (UTIL - vao) / 2;
  const fichas = [
    {
      x: MARGEM,
      titulo: 'Quem pagou',
      nome: pagador.nome,
      campos: [['CPF', cpf(pagador.cpf)]],
    },
    {
      x: MARGEM + larguraDaFicha + vao,
      titulo: 'Quem recebeu e deu baixa',
      nome: recebedor.nome,
      campos: [
        ['CPF', cpf(recebedor.cpf)],
        ['E-mail', recebedor.email || 'não informado'],
        ['Celular', celular(recebedor.celular)],
      ],
    },
  ].map(({ campos, nome, ...ficha }) => ({
    ...ficha,
    nome: quebrar(nome, 600, 13, larguraDaFicha - 32),
    campos: campos.map(([rotulo, texto]) => ({
      rotulo,
      linhas: quebrar(texto, 400, 10.5, larguraDaFicha - 80),
    })),
  }));
  const alturaDaFicha = Math.max(
    ...fichas.map(({ nome, campos }) =>
      campos.reduce(
        (soma, { linhas }) => soma + linhas.length * 14.5 + 1.5,
        45 + nome.length * 16.5,
      ),
    ),
  );

  for (const { x, titulo, nome, campos } of fichas) {
    pagina.drawSvgPath(caixa(x, y, larguraDaFicha, alturaDaFicha, 8), {
      x: 0,
      y: ALTURA,
      borderColor: cor(FIO),
      borderWidth: 0.9,
    });
    escrever(titulo, x + 16, y + 25, 9, 600, OCRE);
    let linha = y + 29;
    for (const parte of nome) {
      escrever(parte, x + 16, linha + 13, 13, 600);
      linha += 16.5;
    }
    linha += 5;
    for (const { rotulo, linhas } of campos) {
      escrever(rotulo, x + 16, linha + 10.5, 9.5, 400, CINZA);
      for (const parte of linhas) {
        escrever(parte, x + 64, linha + 10.5, 10.5);
        linha += 14.5;
      }
      linha += 1.5;
    }
  }
  const [cx, cy] = [LARGURA / 2, y + alturaDaFicha / 2];
  pintar(circulo(cx, cy, 11), OURO);
  pintar(`M${cx - 6} ${cy - 1}h6v-4l6 5l-6 5v-4h-6Z`, NOITE);
  y += alturaDaFicha + 24;

  y = paragrafo('Declaração', MARGEM, y, 14, 600, TINTA, UTIL, 1.3) + 3;
  paragrafo(declaracao, MARGEM, y, 11.5, 400, TINTA, UTIL, 1.55);

  pintar(caixa(MARGEM, ALTURA - 46, UTIL, 0.6), FIO);
  escrever(
    `Pagamento ${dados.pagamentoId}`,
    MARGEM,
    ALTURA - 28,
    8.5,
    400,
    CINZA,
  );

  return Buffer.from(await pdf.save());
}
