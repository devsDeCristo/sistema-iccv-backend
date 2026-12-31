/**
 * Layout do PDF de crachás: quatro por folha A4, 8,7 × 11 cm cada.
 *
 * Sai em dois documentos que o serviço junta: a arte, uma página do tamanho do
 * crachá com o que é igual em todos (capa, fitas, logo do evento e marca), e
 * as folhas, só com nome e QR. A arte entra uma vez no arquivo e cada crachá a
 * reusa — ver `src/pdf/camadas.ts`.
 *
 * Tudo aqui é HTML em texto: nome e título passam por `escapeHtml`.
 */
import { CoresDoEvento } from '../pdf/cores';
import { escapeHtml } from '../pdf/escape-html';
import { ModeloDeFitas, nomeNaFita } from '../pdf/fitas';
import { letra } from '../pdf/letra';
import { documentoPurim, marcaPurim, PAPEL, ROXO } from '../pdf/purim';
import { qrEmSvg } from '../pdf/qr';

const POR_FOLHA = 4;

/** O crachá, em mm */
const LARGURA = 87;
const ALTURA = 110;

export interface CrachaDoPdf {
  nome: string;
  /** o `<svg>` pronto, ou `null` sem QR (opção do modal, id inválido, em branco) */
  qr: string | null;
}

export interface FolhaDeCrachas {
  titulo: string | null;
  crachas: CrachaDoPdf[];
}

export const FITAS_DO_CRACHA: ModeloDeFitas = {
  arte: 'fitas-cracha',
  largura: LARGURA,
  altura: ALTURA,
  pixels: [981, 1240],
  qualidade: 66,
  alturaDaCapa: 52,
  logo: { x: 43.5, y: 23.5, largura: 60, altura: 25 },
  fita: { x: 36, y: 47.9, inclinacao: -0.062 },
  letra: { tamanho: 2.9, espaco: 0.12 },
};

/**
 * O código do QR: o id do inscrito em hex maiúsculo, sem hífen — o mesmo que o
 * leitor do check-in espera (`buildBadgeCode` no front). Só dígito e letra
 * maiúscula cabem no modo alfanumérico, que deixa o QR com 25 módulos em vez de
 * 33: módulo maior no mesmo tamanho impresso, que é o que a câmera precisa.
 */
export function codigoDoCracha(userId?: string): string {
  const hex = (userId ?? '').replace(/-/g, '').toUpperCase();
  // fora de um uuid não vira código: melhor crachá sem QR que QR que não casa
  // com ninguém
  return /^[0-9A-F]{32}$/.test(hex) ? hex : '';
}

/**
 * A margem de 2 módulos é a zona de silêncio: o código encosta na arte do
 * crachá, e sem ela o leitor não engata.
 */
export function qrDoCracha(userId?: string): string | null {
  const codigo = codigoDoCracha(userId);
  return codigo ? qrEmSvg(codigo, 2, '#000') : null;
}

function emPedacos<T>(itens: T[], tamanho: number): T[][] {
  const pedacos: T[][] = [];
  for (let i = 0; i < itens.length; i += tamanho) {
    pedacos.push(itens.slice(i, i + tamanho));
  }
  return pedacos;
}

/**
 * Cada seção começa em folha nova, para o cabeçalho valer para todos os
 * crachás dela; os em branco vão para o fim, sem cabeçalho.
 */
export function montarFolhas(
  secoes: { titulo: string | null; crachas: CrachaDoPdf[] }[],
  brancos: number,
): FolhaDeCrachas[] {
  const folhas: FolhaDeCrachas[] = [];

  for (const secao of secoes) {
    for (const crachas of emPedacos(secao.crachas, POR_FOLHA)) {
      folhas.push({ titulo: secao.titulo, crachas });
    }
  }

  const vazios = Array.from({ length: brancos }, () => ({
    nome: '',
    qr: null,
  }));
  for (const crachas of emPedacos(vazios, POR_FOLHA)) {
    folhas.push({ titulo: null, crachas });
  }

  return folhas;
}

// ----------------------------------------------------------------------- arte

/**
 * A página com a arte.
 *
 * @param foto a de `fotoComFitas`, já com a logo do evento
 * @param temLogo sem ela, o nome do evento vai escrito no lugar
 */
export function htmlDaArte(
  evento: { nome: string; cores: CoresDoEvento; temLogo: boolean },
  foto: string,
): string {
  const { nome, cores, temLogo } = evento;
  const corpo = nome.length > 70 ? 12 : nome.length > 34 ? 16 : 20;

  return documentoPurim(
    `
    @page { size: ${LARGURA}mm ${ALTURA}mm; margin: 0; }
    .arte {
      position: relative; width: ${LARGURA}mm; height: ${ALTURA}mm;
      overflow: hidden; background: ${PAPEL};
    }
    .foto { position: absolute; inset: .2mm; width: 86.6mm; height: 109.6mm; }
    /* o nome para antes da linha de corte */
    .na-fita { position: absolute; inset: 0; width: 100%; height: 100%; clip-path: inset(.3mm); }
    .no-lugar-da-logo {
      position: absolute; left: 8mm; right: 8mm; top: 5mm; height: 38mm;
      display: grid; place-items: center; text-align: center;
      color: #fff; font-size: ${corpo}pt; font-weight: 600; line-height: 1.15;
      text-wrap: balance; overflow-wrap: anywhere;
    }
    .purim { position: absolute; left: 32.05mm; top: 100.13mm; width: 22.9mm; opacity: .5; }
    /* a linha de corte */
    .corte { position: absolute; inset: 0; border: 1px solid #dbdbdb; }`,
    `
    <div class="arte">
      <img class="foto" src="${foto}" alt="" />
      ${nomeNaFita(FITAS_DO_CRACHA, nome, cores)}
      ${
        temLogo
          ? ''
          : `<div class="no-lugar-da-logo"><span>${escapeHtml(
              nome,
            )}</span></div>`
      }
      ${marcaPurim()}
      <div class="corte"></div>
    </div>`,
  );
}

// --------------------------------------------------------------------- folhas

/** O espaço do nome, em mm: a largura e a altura que sobra com e sem QR */
const LARGURA_DO_NOME = 75;
const ALTURA_DO_NOME = { comQr: 18.5, semQr: 38 };
const ENTRELINHA = 1.1;
const MM_POR_PT = 25.4 / 72;

/** Em quantas linhas o texto cabe na largura; infinitas se uma palavra não cabe */
function linhasDoNome(nome: string, corpo: number): number {
  const largura = (texto: string) =>
    letra(600).largura(texto, corpo) * MM_POR_PT;
  const espaco = largura(' ');
  let linhas = 1;
  let usado = 0;
  for (const palavra of nome.split(/\s+/)) {
    const l = largura(palavra);
    if (l > LARGURA_DO_NOME) return Infinity;
    if (usado && usado + espaco + l > LARGURA_DO_NOME) {
      linhas++;
      usado = l;
    } else {
      usado += (usado ? espaco : 0) + l;
    }
  }
  return linhas;
}

/**
 * O maior tamanho, em pt, em que o nome cabe: o crachá é lido de longe. Letra
 * grande quebra em até duas linhas; a menor aceita mais, antes de encolher de
 * novo.
 */
export function corpoDoNome(nome: string, comQr: boolean): number {
  const altura = comQr ? ALTURA_DO_NOME.comQr : ALTURA_DO_NOME.semQr;
  for (let corpo = comQr ? 26 : 36; corpo > 8; corpo -= 2) {
    const linhas = linhasDoNome(nome, corpo);
    const maximo = corpo >= 20 ? 2 : corpo >= 14 ? 3 : 5;
    if (linhas <= maximo && linhas * corpo * ENTRELINHA * MM_POR_PT <= altura) {
      return corpo;
    }
  }
  return 8;
}

function htmlDoCracha({ nome, qr }: CrachaDoPdf): string {
  const limpo = nome.trim();
  return `
    <div class="cracha">
      ${
        limpo
          ? `<div class="nome" style="font-size:${corpoDoNome(
              limpo,
              !!qr,
            )}pt"><span>${escapeHtml(limpo)}</span></div>`
          : '<div class="nome"><div class="a-mao"></div></div>'
      }
      ${qr ?? ''}
    </div>`;
}

const px = {
  porMm: 96 / 25.4,
  porPt: 96 / 72,
};
/** Em pt: a folha, o título dela e o vão entre as linhas de crachás */
const MARGEM = 15;
const TITULO = { corpo: 11, altura: 13.2, vao: 6 };
const VAO = 10;

/**
 * Onde a arte cai em cada folha, nos operadores do PDF: um `/Fundo Do` por
 * crachá. O Chrome arredonda a caixa do crachá ao pixel; a mesma conta aqui
 * mantém a arte na medida exata em que ele sai.
 */
export function arteNaFolha({ titulo, crachas }: FolhaDeCrachas): string {
  const [l, a] = [LARGURA * px.porMm, ALTURA * px.porMm];
  const ptPorPx = 1 / px.porPt;

  return crachas
    .map((_, i) => {
      const x =
        i % 2 ? 210 * px.porMm - MARGEM * px.porPt - l : MARGEM * px.porPt;
      const y =
        (MARGEM + (titulo ? TITULO.altura + TITULO.vao : 0)) * px.porPt +
        Math.floor(i / 2) * (a + VAO * px.porPt);
      const [x0, x1, y0, y1] = [x, x + l, y, y + a].map(Math.round);
      const escalaX = (x1 - x0) / l;
      const escalaY = (y1 - y0) / a;
      const altura = 297 * px.porMm;
      return `q ${escalaX.toFixed(6)} 0 0 ${escalaY.toFixed(6)} ${(
        x0 * ptPorPx
      ).toFixed(3)} ${((altura - y1) * ptPorPx).toFixed(3)} cm /Fundo Do Q`;
    })
    .join('\n');
}

export function htmlDosCrachas(folhas: FolhaDeCrachas[]): string {
  const larguraUtil = 595.28 - 2 * MARGEM - 2;

  return documentoPurim(
    `
    @page { size: A4; margin: 0; }
    .folha {
      width: 210mm; height: 297mm; padding: ${MARGEM}pt;
      overflow: hidden; break-after: page;
    }
    .folha:last-child { break-after: auto; }
    /* sempre uma linha: a altura do título decide onde a arte cai */
    .titulo {
      height: ${TITULO.altura}pt; line-height: ${TITULO.altura}pt;
      margin: 0 0 ${TITULO.vao}pt; padding-left: 2pt;
      font-weight: 600; color: #4a2368; white-space: nowrap;
    }
    .grade { display: grid; grid-template-columns: ${LARGURA}mm ${LARGURA}mm; justify-content: space-between; row-gap: ${VAO}pt; }

    .cracha {
      width: ${LARGURA}mm; height: ${ALTURA}mm; padding: 56mm 5mm 12mm;
      display: flex; flex-direction: column; align-items: center;
    }
    .nome {
      flex: 1; width: 100%; display: flex; align-items: center; justify-content: center;
      font-weight: 600; line-height: ${ENTRELINHA}; text-align: center;
      overflow-wrap: anywhere; text-wrap: balance;
    }
    /* o crachá em branco: a linha para escrever à mão */
    .a-mao { width: 66mm; margin-top: 8mm; border-bottom: .25mm solid ${ROXO}; }
    /* 29 módulos em 21,5mm dão ~0,74mm por módulo; o piso para a câmera é 0,63 */
    .qr { flex: none; width: 21.5mm; height: 21.5mm; display: block; }`,
    folhas
      .map(({ titulo, crachas }) => {
        const corpo =
          titulo &&
          Math.min(
            TITULO.corpo,
            larguraUtil / letra(600).largura(titulo, 1),
          ).toFixed(2);
        return `
        <section class="folha">
          ${
            titulo
              ? `<div class="titulo" style="font-size:${corpo}pt">${escapeHtml(
                  titulo,
                )}</div>`
              : ''
          }
          <div class="grade">${crachas.map(htmlDoCracha).join('')}</div>
        </section>`;
      })
      .join(''),
  );
}
