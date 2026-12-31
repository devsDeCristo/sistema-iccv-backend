/**
 * A identidade do Purim nas peças impressas: a marca, a letra e as cores fixas.
 *
 * Os arquivos moram em `src/pdf/assets` e são lidos pelo `process.cwd()`, como
 * os templates de e-mail — por isso o Dockerfile copia a pasta para a imagem.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

export const TINTA = '#1c1628';
export const ROXO = '#6b3a8c';
export const PAPEL = '#fffdf6';

export const arquivoDaArte = (nome: string) =>
  join(process.cwd(), 'src', 'pdf', 'assets', nome);

let svgDaMarca: string | undefined;

/**
 * A marca oficial (coroa e nome), num desenho só: a base das letras já está na
 * linha da base da coroa, e só a perna do R desce. Quem usa dá o tamanho pela
 * largura, no CSS. `claro` é o nome em marfim, para fundo escuro.
 */
export function marcaPurim(claro = false): string {
  svgDaMarca ??= readFileSync(arquivoDaArte('purim.svg'), 'utf8').trim();
  const svg = svgDaMarca.replace('<svg ', '<svg class="purim" ');
  return claro ? svg : svg.replace('#f5f0e7', TINTA);
}

/** Só a coroa: os contornos que vêm antes do nome */
export function coroaPurim(): string {
  return marcaPurim().replace(/<svg[^>]*>|<path fill="[^>]*\/>|<\/svg>/g, '');
}

export const FONTE = `'Outfit', Arial, sans-serif`;

let estiloDaFonte: string | undefined;

/** A Outfit embutida no HTML: o Chrome não busca nada fora para imprimir */
export function fonteOutfit(): string {
  estiloDaFonte ??= [400, 600]
    .map(
      (peso) =>
        `@font-face{font-family:Outfit;font-weight:${peso};src:url(data:font/ttf;base64,${readFileSync(
          arquivoDaArte(`outfit-${peso}.ttf`),
        ).toString('base64')}) format('truetype')}`,
    )
    .join('');
  return estiloDaFonte;
}

/** O documento inteiro de uma peça: letra, cores fiéis e nada em volta */
export function documentoPurim(estilo: string, corpo: string): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <style>
      ${fonteOutfit()}
      * { box-sizing: border-box; }
      html, body { margin: 0; }
      body {
        font-family: ${FONTE};
        color: ${TINTA};
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      .purim { display: block; }
      ${estilo}
    </style>
  </head>
  <body>${corpo}</body>
</html>`;
}
