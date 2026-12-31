import { readFileSync } from 'fs';
import { PDFDocument, PDFFont } from 'pdf-lib';
import { arquivoDaArte } from './purim';

/**
 * A Outfit lida direto do arquivo: a largura de cada letra, para saber o que
 * cabe antes de desenhar, e o que o `pdf-lib` precisa para embuti-la (ele só
 * traz as fontes padrão do PDF, que não têm "Ł" nem "Ş").
 *
 * Só o que esta fonte usa do formato TrueType: tabela de caracteres 4 e
 * posições longas ou curtas dos desenhos.
 */
function lerLetra(peso: 400 | 600) {
  const arquivo = readFileSync(arquivoDaArte(`outfit-${peso}.ttf`));
  const u16 = (posicao: number) => arquivo.readUInt16BE(posicao);
  const i16 = (posicao: number) => arquivo.readInt16BE(posicao);
  const u32 = (posicao: number) => arquivo.readUInt32BE(posicao);

  const tabelas: Record<string, { inicio: number; tamanho: number }> = {};
  for (let i = 0; i < u16(4); i++) {
    const p = 12 + i * 16;
    tabelas[arquivo.toString('latin1', p, p + 4)] = {
      inicio: u32(p + 8),
      tamanho: u32(p + 12),
    };
  }
  const { head, hhea, hmtx, loca, glyf, cmap, maxp } = Object.fromEntries(
    Object.entries(tabelas).map(([nome, { inicio }]) => [nome, inicio]),
  );
  const porMil = 1000 / u16(head + 18);
  const comLargura = u16(hhea + 34);
  const totalDeGlifos = u16(maxp + 4);

  const glifos = new Map<number, number>();
  for (let i = 0; i < u16(cmap + 2); i++) {
    const tabela = cmap + u32(cmap + 8 + i * 8);
    if (u16(tabela) !== 4) continue;
    const trechos = u16(tabela + 6) / 2;
    for (let k = 0; k < trechos; k++) {
      const fim = u16(tabela + 14 + k * 2);
      const inicio = u16(tabela + 16 + trechos * 2 + k * 2);
      const soma = u16(tabela + 16 + trechos * 4 + k * 2);
      const posicao = tabela + 16 + trechos * 6 + k * 2;
      const desvio = u16(posicao);
      for (let c = inicio; c <= fim && c < 0xffff; c++) {
        const g = desvio ? u16(posicao + desvio + (c - inicio) * 2) : c;
        if (g) glifos.set(c, (g + soma) & 0xffff);
      }
    }
  }

  const glifo = (letra: string) => glifos.get(letra.codePointAt(0)!);
  /** em milésimos do tamanho da letra */
  const avanco = (g: number) =>
    u16(hmtx + Math.min(g, comLargura - 1) * 4) * porMil;
  const posicaoDoDesenho = (g: number) =>
    glyf + (i16(head + 50) ? u32(loca + g * 4) : u16(loca + g * 2) * 2);

  return {
    glifo,
    avanco,
    ascendente: i16(hhea + 4) * porMil,
    descendente: i16(hhea + 6) * porMil,
    caixa: {
      minX: i16(head + 36) * porMil,
      minY: i16(head + 38) * porMil,
      maxX: i16(head + 40) * porMil,
      maxY: i16(head + 42) * porMil,
    },

    /** Na unidade do `tamanho`. Letra que a fonte não tem conta como larga */
    largura: (texto: string, tamanho: number) =>
      ([...texto].reduce((soma, letra) => {
        const g = glifo(letra);
        return soma + (g === undefined ? 750 : avanco(g));
      }, 0) *
        tamanho) /
      1000,

    /**
     * O texto só com o que a fonte escreve: a letra que falta sai sem o acento
     * ou como "?", e o emoji some.
     */
    limpar: (texto: string) =>
      [...texto.normalize('NFC')]
        .map((letra) => {
          if (glifo(letra) !== undefined) return letra;
          if (/\s/.test(letra)) return ' ';
          const base = letra.normalize('NFD')[0];
          if (glifo(base) !== undefined) return base;
          return /[\p{L}\p{N}]/u.test(letra) ? '?' : '';
        })
        .join('')
        .replace(/ +/g, ' ')
        .trim(),

    /**
     * O arquivo da fonte só com os desenhos destes glifos. Os outros ficam
     * zerados no lugar deles: nada muda de posição, e zero comprimido não pesa.
     */
    soCom: (usados: Iterable<number>) => {
      const ficam = new Set([0, ...usados]);
      for (const g of ficam) {
        let p = posicaoDoDesenho(g);
        // contornos negativos: a letra é montada com outras (é = e + acento)
        if (posicaoDoDesenho(g + 1) === p || i16(p) >= 0) continue;
        p += 10;
        for (let marcas = 32; marcas & 32; ) {
          marcas = u16(p);
          ficam.add(u16(p + 2));
          p += 4 + (marcas & 1 ? 4 : 2);
          p += marcas & 8 ? 2 : marcas & 64 ? 4 : marcas & 128 ? 8 : 0;
        }
      }

      const menor = Buffer.from(arquivo);
      for (let g = 0; g < totalDeGlifos; g++) {
        if (ficam.has(g)) continue;
        menor.fill(0, posicaoDoDesenho(g), posicaoDoDesenho(g + 1));
      }
      // ajustes entre letras, que leitor de PDF nenhum usa
      for (const nome of ['GPOS', 'GSUB', 'GDEF']) {
        const tabela = tabelas[nome];
        if (tabela) {
          menor.fill(0, tabela.inicio, tabela.inicio + tabela.tamanho);
        }
      }
      return menor;
    },
  };
}

type Letra = ReturnType<typeof lerLetra>;
const lidas = new Map<number, Letra>();

/** A Outfit no peso pedido, lida uma vez por processo */
export function letra(peso: 400 | 600): Letra {
  if (!lidas.has(peso)) lidas.set(peso, lerLetra(peso));
  return lidas.get(peso)!;
}

/**
 * A Outfit como fonte do `pdf-lib`, que sozinho não lê arquivo de fonte: ele
 * pede um "fontkit", e o que usa dele cabe aqui.
 *
 * @param texto tudo o que pode ser escrito com ela no documento, já por
 * `limpar`: só os desenhos dessas letras entram no arquivo
 */
export async function embutirLetra(
  pdf: PDFDocument,
  peso: 400 | 600,
  texto: string,
): Promise<PDFFont> {
  const l = letra(peso);
  const usadas = [...new Set(texto)];
  const glifo = (codigo: number) => {
    const id = l.glifo(String.fromCodePoint(codigo))!;
    return { id, codePoints: [codigo], advanceWidth: l.avanco(id) };
  };
  const fonte = {
    postscriptName: `Outfit-${peso}`,
    unitsPerEm: 1000,
    ascent: l.ascendente,
    descent: l.descendente,
    capHeight: 700,
    bbox: l.caixa,
    italicAngle: 0,
    head: { macStyle: { italic: false } },
    post: { isFixedPitch: false },
    characterSet: usadas.map((c) => c.codePointAt(0)!),
    glyphForCodePoint: glifo,
    layout: (trecho: string) => ({
      glyphs: [...trecho].map((c) => glifo(c.codePointAt(0)!)),
    }),
  };
  pdf.registerFontkit({ create: () => fonte } as any);
  return pdf.embedFont(l.soCom(usadas.map((c) => l.glifo(c)!)));
}
