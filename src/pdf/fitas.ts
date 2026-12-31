/**
 * As fitas cruzadas nas cores do evento, com o nome dele na da frente, sob a
 * capa e a logo: o alto do crachá e a capa do quadrante.
 *
 * Capa, fitas, papel e logo saem numa foto só, montada aqui; o nome na fita
 * vai por cima, em letra (`nomeNaFita`).
 */
import { promises as fs } from 'fs';
import * as sharp from 'sharp';
import { CoresDoEvento, ehHex, lab, luminancia, misturar, rgb } from './cores';
import { escapeHtml } from './escape-html';
import { arquivoDaArte, TINTA } from './purim';

/** Uma caixa na peça, em mm, pelo centro dela */
export interface Caixa {
  x: number;
  y: number;
  largura: number;
  altura: number;
}

/** Medidas em mm, salvo onde diz outra coisa */
export interface ModeloDeFitas {
  /**
   * `<arte>.webp` traz papel, sombras e dobras, com as fitas em preto; em
   * `<arte>-cores.png`, o vermelho é quanto entra da cor da fita da frente e o
   * verde, da de trás
   */
  arte: string;
  largura: number;
  altura: number;
  /** a foto, em pixels: o tamanho dos arquivos da arte */
  pixels: [largura: number, altura: number];
  qualidade: number;
  /** até onde a capa desce, atrás das fitas */
  alturaDaCapa: number;
  logo: Caixa;
  /** a fita da frente: um ponto por onde passa o meio dela e a inclinação */
  fita: { x: number; y: number; inclinacao: number };
  letra: { tamanho: number; espaco: number };
}

/** Sem cores no evento, as do Purim */
const AMBAR = '#eeaa3e';
const UVA = '#582a7c';

/**
 * A cor da fita da frente e a da de trás: a principal do evento e, das outras,
 * a mais diferente dela. A mais clara vai na frente. Ficam de fora a clara
 * demais, que some no papel, e a preta, que some na capa.
 */
export function coresDasFitas(cores: CoresDoEvento): [string, string] {
  const claridade = (cor: string) => lab(cor)[0];
  const [principal, ...outras] = [
    cores?.primary,
    cores?.secondary,
    cores?.tertiary,
  ]
    .filter(ehHex)
    .filter((cor) => claridade(cor) > 9 && claridade(cor) < 87);
  if (!principal) return [AMBAR, UVA];

  const diferenca = (cor: string) => {
    const [a, b] = [lab(principal), lab(cor)];
    return Math.hypot(...a.map((v, i) => v - b[i]));
  };
  const outra =
    outras
      .filter((cor) => diferenca(cor) >= 18)
      .sort((a, b) => diferenca(b) - diferenca(a))[0] ??
    misturar(
      principal,
      claridade(principal) > 50 ? '#140c1e' : '#ffffff',
      0.45,
    );

  return claridade(principal) >= claridade(outra)
    ? [principal, outra]
    : [outra, principal];
}

const bytes = (dataUri: string) =>
  Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64');

/** A logo no tamanho da caixa e centrada nela, pronta para o `composite` */
export async function logoNaCaixa(
  logo: string | undefined,
  caixa: Caixa,
  pixelsPorMm: number,
): Promise<sharp.OverlayOptions[]> {
  if (!logo) return [];
  const { data, info } = await sharp(bytes(logo))
    .resize(
      Math.round(caixa.largura * pixelsPorMm),
      Math.round(caixa.altura * pixelsPorMm),
      { fit: 'inside' },
    )
    .png()
    .toBuffer({ resolveWithObject: true });
  return [
    {
      input: data,
      left: Math.round(caixa.x * pixelsPorMm - info.width / 2),
      top: Math.round(caixa.y * pixelsPorMm - info.height / 2),
    },
  ];
}

/** A capa do evento; sem ela, a padrão do sistema, a mesma da tela */
export const capaOuPadrao = (capa?: string) =>
  sharp(capa ? bytes(capa) : arquivoDaArte('capa-padrao.jpg'));

export async function fotoComFitas(
  modelo: ModeloDeFitas,
  evento: { capa?: string; logo?: string; cores: CoresDoEvento },
): Promise<string> {
  const [largura, altura] = modelo.pixels;
  const pixelsPorMm = largura / modelo.largura;

  const capa = capaOuPadrao(evento.capa).resize(
    largura,
    Math.round(modelo.alturaDaCapa * pixelsPorMm),
    { fit: 'cover' },
  );
  // sem logo, o nome do evento é escrito em branco sobre a capa
  if (!evento.logo) capa.linear(0.55, 6);

  const [fotoDaCapa, papel, mascara, logo] = await Promise.all([
    capa.toBuffer(),
    fs.readFile(arquivoDaArte(`${modelo.arte}.webp`)),
    sharp(arquivoDaArte(`${modelo.arte}-cores.png`))
      .raw()
      .toBuffer(),
    logoNaCaixa(evento.logo, modelo.logo, pixelsPorMm),
  ]);

  const foto = await sharp({
    create: {
      width: largura,
      height: altura,
      channels: 3,
      background: '#fdfaf3',
    },
  })
    .composite([
      { input: fotoDaCapa, left: 0, top: 0 },
      { input: papel },
      ...logo,
    ])
    .removeAlpha()
    .raw()
    .toBuffer();

  // soma a cor de cada fita onde ela passa. A máscara vai até 1,25 (gravada
  // como 255): é o brilho do tecido, mais claro que a própria cor
  const [frente, tras] = coresDasFitas(evento.cores).map(rgb);
  for (let i = 0; i < foto.length; i += 3) {
    const f = (mascara[i] * 1.25) / 255;
    const t = (mascara[i + 1] * 1.25) / 255;
    if (!f && !t) continue;
    for (let c = 0; c < 3; c++) {
      foto[i + c] = Math.min(255, foto[i + c] + f * frente[c] + t * tras[c]);
    }
  }

  const jpeg = await sharp(foto, {
    raw: { width: largura, height: altura, channels: 3 },
  })
    .jpeg({ quality: modelo.qualidade })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

/** O nome do evento correndo na fita da frente, repetido até as bordas */
export function nomeNaFita(
  modelo: ModeloDeFitas,
  nome: string,
  cores: CoresDoEvento,
): string {
  const { fita, letra, largura, altura } = modelo;
  const cor = luminancia(coresDasFitas(cores)[0]) < 0.3 ? '#fff' : TINTA;
  // sempre ímpar: uma cópia fica no centro, e as dos lados passam da borda
  const larguraDeUm = letra.tamanho * (nome.length * 0.55 + 1.1);
  const copias = 2 * Math.ceil((largura * 0.6) / larguraDeUm) + 1;
  const texto = Array(copias)
    .fill(escapeHtml(nome.toUpperCase()))
    .join('\u00a0\u00a0•\u00a0\u00a0');
  const graus = (Math.atan(fita.inclinacao) * 180) / Math.PI;

  return `<svg class="na-fita" viewBox="0 0 ${largura} ${altura}">
    <g transform="rotate(${graus.toFixed(3)} ${fita.x} ${fita.y})">
      <text x="${largura / 2}" y="${
    fita.y + letra.tamanho * 0.353
  }" text-anchor="middle" font-size="${
    letra.tamanho
  }" font-weight="600" letter-spacing="${
    letra.espaco
  }" fill="${cor}">${texto}</text>
    </g>
  </svg>`;
}
