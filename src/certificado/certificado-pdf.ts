/**
 * Layout do certificado de participação.
 *
 * Tudo aqui é HTML em texto, impresso pelo Chrome do servidor como o quadrante
 * e os crachás: o que vem do banco passa por `escapeHtml`. Imagens (logo do
 * evento, assinaturas) chegam já como data URI — o Chrome não busca nada fora.
 */

import { escapeHtml } from '../pdf/escape-html';
import {
  coroaPurim,
  documentoPurim,
  marcaPurim,
  PAPEL,
  ROXO,
  TINTA,
} from '../pdf/purim';
import { qrEmSvg } from '../pdf/qr';

export interface AssinaturaDoCertificado {
  name: string;
  role: string;
  /** data URI da imagem, ou nula (fica só a linha) */
  signature: string | null;
}

export interface CertificadoDoPdf {
  nome: string;
  codigo: string;
  /** endereço público que confirma o certificado */
  urlDeVerificacao: string;
}

export interface EventoDoCertificado {
  nome: string;
  igreja: string;
  /** "de 4 a 7 de fevereiro de 2027" */
  periodo: string;
  cargaHoraria: string | null;
  logo?: string;
  assinaturas: AssinaturaDoCertificado[];
  /** "20 de outubro de 2026" */
  emitidoEm: string;
}

// -------------------------------------------------------------------- moldura

/** A folha, em mm: A4 deitada */
const LARGURA = 297;
const ALTURA = 210;
/** Da borda da folha até a moldura, e a largura da faixa dela */
const RECUO = 8;
const FAIXA = 9;
const OURO = '#d8922a';

const n = (valor: number) => +valor.toFixed(2);

/** Uma linha ondulada, feita de meias-voltas: leve no arquivo */
function onda(
  comprimento: number,
  periodo: number,
  amplitude: number,
  inicio = 0,
) {
  const meia = periodo / 2;
  const voltas = Math.round((comprimento - 2 * inicio) / meia);
  return (
    `M${n(inicio)} 0q${n(meia / 2)} ${n(amplitude * 2)} ${n(meia)} 0` +
    `t${n(meia)} 0`.repeat(voltas - 1)
  );
}

/**
 * O trançado de um lado da moldura: quatro ondas largas, uma a cada quarto de
 * volta, e duas estreitas no meio. As defasadas começam antes e terminam
 * depois; a sobra some sob os cantos.
 */
function trancado(comprimento: number): string {
  const periodo = comprimento / Math.round(comprimento / FAIXA);
  const fio = (amplitude: number, quarto: number, classe: string) =>
    `<path class="${classe}" d="${onda(
      comprimento,
      periodo,
      quarto > 1 ? -amplitude : amplitude,
      quarto % 2 ? -periodo / 4 : 0,
    )}"/>`;
  return (
    [0, 1, 2, 3].map((q) => fio(2.67, q, q % 2 ? 'roxo' : 'ouro')).join('') +
    [0, 2].map((q) => fio(1.27, q, 'roxo')).join('')
  );
}

/** Papel de ondas, coroa ao fundo e a moldura trançada, com um losango em cada canto */
function papelDoCertificado(): string {
  const dentro = RECUO + FAIXA;
  const meio = RECUO + FAIXA / 2;
  const [largura, altura] = [LARGURA - 2 * dentro, ALTURA - 2 * dentro];
  const [direita, baixo] = [LARGURA - dentro, ALTURA - dentro];

  const periodo = (2 * LARGURA) / 23;
  let ondas = '';
  for (let y = 0; y < ALTURA + 2; y += 2.2) {
    ondas += `<use href="#onda" y="${n(y)}"/>`;
  }

  const losango = (recuo: number, classe: string) =>
    `<path class="${classe}" d="M${FAIXA / 2} ${recuo}L${FAIXA - recuo} ${
      FAIXA / 2
    }L${FAIXA / 2} ${FAIXA - recuo}L${recuo} ${FAIXA / 2}z"/>`;
  const cantos = [
    [RECUO, RECUO],
    [direita, RECUO],
    [RECUO, baixo],
    [direita, baixo],
  ]
    .map(
      ([x, y]) =>
        `<g transform="translate(${x} ${y})"><path class="papel roxo" d="M0 0H${FAIXA}V${FAIXA}H0z"/>${losango(
          1.7,
          'roxo',
        )}${losango(2.9, 'cheio')}</g>`,
    )
    .join('');

  return `
    <svg class="moldura" viewBox="0 0 ${LARGURA} ${ALTURA}">
      <defs><path id="onda" d="${onda(LARGURA, periodo, 1.7)}${onda(
    LARGURA,
    periodo,
    -1.7,
  )}"/></defs>
      <g class="ondas">${ondas}</g>
      <path class="papel" fill-rule="evenodd" d="M${RECUO} ${RECUO}h${
    LARGURA - 2 * RECUO
  }v${
    ALTURA - 2 * RECUO
  }H${RECUO}zM${dentro} ${dentro}v${altura}h${largura}v-${altura}z"/>
      <rect class="contorno" x="${RECUO}" y="${RECUO}" width="${
    LARGURA - 2 * RECUO
  }" height="${ALTURA - 2 * RECUO}"/>
      <rect class="roxo" x="${dentro}" y="${dentro}" width="${largura}" height="${altura}"/>
      <g transform="translate(${dentro} ${meio})">${trancado(largura)}</g>
      <g transform="translate(${dentro} ${ALTURA - meio})">${trancado(
    largura,
  )}</g>
      <g transform="translate(${meio} ${dentro}) rotate(90)">${trancado(
    altura,
  )}</g>
      <g transform="translate(${
        LARGURA - meio
      } ${dentro}) rotate(90)">${trancado(altura)}</g>
      ${cantos}
      <svg x="${
        LARGURA / 2 - 52
      }" y="63" width="104" height="87" viewBox="0 0 300 251" opacity=".16">${coroaPurim()}</svg>
    </svg>`;
}

// ---------------------------------------------------------------- certificado

/**
 * Uma folha. Sem `certificado`, só o que é igual em todas (moldura, logos,
 * título e assinaturas); com ele, só o que é da pessoa. O que fica de fora
 * continua ocupando o lugar, invisível, para as duas partes se encaixarem.
 */
function folha(
  evento: EventoDoCertificado,
  certificado?: CertificadoDoPdf,
): string {
  const daPessoa = !!certificado;
  const imagem = (classe: string, src?: string | null) =>
    src && !daPessoa
      ? `<img class="${classe}" src="${escapeHtml(src)}" alt="" />`
      : '';

  const assinaturas = evento.assinaturas
    .map(
      (a) => `
      <div class="assinatura">
        <div class="tracado">${imagem('', a.signature)}</div>
        <div class="linha"></div>
        <div class="quem">${escapeHtml(a.name)}</div>
        <div class="cargo">${escapeHtml(a.role)}</div>
      </div>`,
    )
    .join('');

  const texto = [
    `participou do evento <strong>${escapeHtml(evento.nome)}</strong>`,
    `promovido por ${escapeHtml(evento.igreja)}`,
    `realizado ${escapeHtml(evento.periodo)}`,
    ...(evento.cargaHoraria
      ? [
          `com carga horária de <strong>${escapeHtml(
            evento.cargaHoraria,
          )}</strong>`,
        ]
      : []),
  ].join(', ');

  return `
    <section class="folha${daPessoa ? ' da-pessoa' : ''}">
      ${daPessoa ? '' : papelDoCertificado()}
      <div class="miolo">
        <header class="fixo">
          <div class="logos">${daPessoa ? '' : marcaPurim()}${imagem(
    'logo-do-evento',
    evento.logo,
  )}</div>
          <div class="titulo">Certificado</div>
          <div class="subtitulo">de participação</div>
        </header>

        <main>${
          certificado
            ? `
          <div class="certificamos">Certificamos que</div>
          <div class="nome">${escapeHtml(certificado.nome)}</div>
          <p class="texto">${texto}.</p>`
            : ''
        }</main>

        <footer${evento.assinaturas.length > 1 ? ' class="duas"' : ''}>
          <div class="assinaturas fixo">${assinaturas}</div>
          ${
            certificado
              ? `
          <div class="autenticidade">
            ${qrEmSvg(certificado.urlDeVerificacao, 1, '#1d1d27')}
            <div class="codigo">
              <div>Emitido em ${escapeHtml(evento.emitidoEm)}</div>
              <div>Código <strong>${escapeHtml(
                certificado.codigo,
              )}</strong></div>
              <div class="url">${escapeHtml(certificado.urlDeVerificacao)}</div>
            </div>
          </div>`
              : ''
          }
        </footer>
      </div>
    </section>`;
}

const ESTILO = `
  @page { size: A4 landscape; margin: 0; }
  .folha {
    position: relative; width: ${LARGURA}mm; height: ${ALTURA}mm;
    overflow: hidden; break-after: page;
  }
  .folha:last-child { break-after: auto; }
  .da-pessoa .fixo { visibility: hidden; }

  .moldura { position: absolute; inset: 0; width: 100%; height: 100%; background: ${PAPEL}; }
  .papel { fill: ${PAPEL}; }
  .roxo { stroke: ${ROXO}; stroke-width: .2; }
  .roxo:not(.papel), .ouro, .contorno, .ondas { fill: none; }
  .ouro { stroke: ${OURO}; stroke-width: .2; }
  .contorno { stroke: ${ROXO}; stroke-width: .55; }
  .cheio { fill: ${OURO}; }
  .ondas { stroke: #ece5ee; stroke-width: .17; }

  .miolo {
    position: relative; height: 100%; padding: 24mm 27mm 22mm;
    display: flex; flex-direction: column; text-align: center;
  }
  .logos { display: flex; align-items: center; justify-content: center; height: 19mm; }
  .logos .purim { width: 33mm; }
  .logo-do-evento {
    max-height: 19mm; max-width: 60mm; object-fit: contain;
    margin-left: 7mm; padding-left: 7mm; border-left: .25mm solid #c4aed3;
  }
  .titulo {
    margin: 5mm -.2em 0 0; font-size: 32pt; font-weight: 600; line-height: 1;
    letter-spacing: .2em; text-transform: uppercase; color: #4a2368;
  }
  .subtitulo { margin-top: 2mm; font-size: 14pt; line-height: 1.2; color: #5c5563; }

  main { flex: 1; display: flex; flex-direction: column; justify-content: center; }
  .certificamos { font-size: 13pt; color: #5c5563; }
  .nome {
    max-width: 225mm; margin: 1.5mm auto 3mm;
    font-size: 30pt; font-weight: 600; line-height: 1.15;
    text-wrap: balance; overflow-wrap: anywhere;
  }
  .texto { max-width: 205mm; margin: 0 auto; font-size: 14pt; line-height: 1.5; text-wrap: balance; }
  strong { font-weight: 600; }

  footer { display: grid; grid-template-columns: 1fr 86mm 1fr; align-items: end; }
  .assinaturas { grid-column: 2; display: flex; align-items: flex-end; gap: 8mm; }
  .assinatura { flex: 1; min-width: 0; }
  /* as duas dividem o que sobra à esquerda do QR, de largura fixa: ele não está
     na folha do fundo, e as duas partes têm de cair no mesmo lugar */
  .duas { grid-template-columns: 1fr 67.5mm; gap: 8mm; }
  .duas .assinaturas { grid-column: 1; }
  .tracado { height: 17mm; display: flex; align-items: flex-end; justify-content: center; }
  .tracado img { max-height: 17mm; max-width: 62mm; object-fit: contain; }
  .linha { margin-top: .5mm; border-top: .3mm solid ${TINTA}; }
  .quem { margin-top: 1.5mm; font-size: 11pt; font-weight: 600; line-height: 1.3; }
  .cargo { font-size: 10pt; line-height: 1.3; color: #5c5563; }

  .autenticidade {
    grid-column: -2; justify-self: end;
    display: flex; align-items: center; gap: 2.5mm; text-align: left;
  }
  .qr { display: block; flex: none; width: 18mm; height: 18mm; }
  .codigo { max-width: 47mm; font-size: 7.5pt; line-height: 1.4; color: #5c5563; }
  .codigo strong { color: ${TINTA}; letter-spacing: .06em; }
  .url { word-break: break-all; }`;

/** O que é igual em todas as folhas: entra uma vez no arquivo */
export function htmlDoFundo(evento: EventoDoCertificado): string {
  return documentoPurim(ESTILO, folha(evento));
}

/** Uma folha A4 deitada por pessoa, para ir sobre a de `htmlDoFundo` */
export function htmlDosCertificados(
  evento: EventoDoCertificado,
  certificados: CertificadoDoPdf[],
): string {
  return documentoPurim(
    ESTILO,
    certificados.map((c) => folha(evento, c)).join(''),
  );
}
