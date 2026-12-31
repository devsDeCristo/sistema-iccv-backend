import * as sharp from 'sharp';
import { capaOuPadrao, logoNaCaixa } from '../pdf/fitas';

/** O dobro da resolução em que sai no papel: 297 × 15 mm */
const PIXELS_POR_MM = 2000 / 297;
const LARGURA = 2000;
const ALTURA = Math.round(15 * PIXELS_POR_MM);

/**
 * A faixa do alto das páginas do quadrante: um pedaço da capa do evento sob um
 * véu escuro, que faz ler o nome escrito por cima, e a logo à esquerda, onde o
 * véu ainda não começou — ela foi feita para ir sobre a capa.
 */
export async function faixaDaCapa(capa?: string, logo?: string) {
  const altura = LARGURA * 0.42;
  const veu = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="${LARGURA}" height="${ALTURA}">
      <linearGradient id="veu">
        <stop offset="${logo ? 0.13 : 0}" stop-color="#140a22" stop-opacity="${
    logo ? 0 : 0.7
  }"/>
        <stop offset="${
          logo ? 0.2 : 0.01
        }" stop-color="#140a22" stop-opacity=".74"/>
      </linearGradient>
      <rect width="100%" height="100%" fill="url(#veu)"/>
    </svg>`);

  const faixa = await capaOuPadrao(capa)
    .resize(LARGURA, altura, { fit: 'cover' })
    .extract({
      left: 0,
      top: Math.round(altura * 0.3),
      width: LARGURA,
      height: ALTURA,
    })
    .toBuffer();
  const jpeg = await sharp(faixa)
    .composite([
      { input: veu },
      ...(await logoNaCaixa(
        logo,
        { x: 29, y: 7.5, largura: 38, altura: 11.5 },
        PIXELS_POR_MM,
      )),
    ])
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}
