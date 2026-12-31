import * as QRCode from 'qrcode';

/**
 * O QR como SVG em linha, nível M: nítido em qualquer tamanho e sem imagem a
 * embutir. Módulos vizinhos viram um traço só, menos da metade do desenho.
 * `margem` é a zona de silêncio, em módulos.
 */
export function qrEmSvg(texto: string, margem: number, cor: string): string {
  const { modules } = QRCode.create(texto, { errorCorrectionLevel: 'M' });
  const lado = modules.size + margem * 2;
  let d = '';
  for (let linha = 0; linha < modules.size; linha++) {
    for (let coluna = 0; coluna < modules.size; coluna++) {
      const inicio = coluna;
      while (coluna < modules.size && modules.get(linha, coluna)) coluna++;
      const n = coluna - inicio;
      if (n) d += `M${inicio + margem},${linha + margem}h${n}v1h-${n}z`;
    }
  }
  return `<svg class="qr" viewBox="0 0 ${lado} ${lado}" shape-rendering="crispEdges"><path d="${d}" fill="${cor}"/></svg>`;
}
