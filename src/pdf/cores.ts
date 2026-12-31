/** Contas de cor das peças impressas. As cores do evento chegam em hex. */

export type CoresDoEvento = {
  primary?: string;
  secondary?: string;
  tertiary?: string;
} | null;

export type Rgb = [number, number, number];

export function ehHex(valor?: string): valor is string {
  return !!valor && /^#[0-9a-fA-F]{6}$/.test(valor);
}

export function rgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hex(cor: number[]): string {
  return `#${cor
    .map((c) =>
      Math.round(Math.max(0, Math.min(255, c)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/** Mistura `cor` com `outra`; `peso` é quanto de `outra` entra (0 a 1). */
export function misturar(cor: string, outra: string, peso: number): string {
  const a = rgb(cor);
  const b = rgb(outra);
  return hex(a.map((c, i) => c + (b[i] - c) * peso));
}

/** vermelho, verde e azul em luz de verdade (0 a 1), sem a curva da tela */
const linear = (cor: string) =>
  rgb(cor).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });

export function luminancia(cor: string): number {
  const [r, g, b] = linear(cor);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** 1 (iguais) a 21 (preto no branco) */
export function contraste(a: string, b: string): number {
  const [claro, escuro] = [luminancia(a), luminancia(b)].sort((x, y) => y - x);
  return (claro + 0.05) / (escuro + 0.05);
}

/** A cor escurecida até aparecer no branco com o contraste pedido */
export function escurecerNoBranco(cor: string, minimo: number): string {
  let tom = cor;
  for (
    let passo = 1;
    passo <= 9 && contraste(tom, '#ffffff') < minimo;
    passo++
  ) {
    tom = misturar(cor, '#000000', passo * 0.1);
  }
  return tom;
}

/** CIE L*a*b*: nele, distância entre cores é diferença para o olho */
export function lab(cor: string): Rgb {
  const [r, g, b] = linear(cor);
  const curva = (t: number) =>
    t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const x = curva((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.9505);
  const y = curva(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = curva((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.089);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
