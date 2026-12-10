/**
 * Layout do PDF do relatório de inscrições: uma seção por grupo, cada uma
 * numa página. Cores do sistema, e não as do evento: o relatório é do painel,
 * não peça do evento. Gráficos em SVG, desenhados aqui; tudo o que vem do
 * banco passa por `escapeHtml`.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { escapeHtml, LINK_DA_FONTE, misturar } from '../quadrante/quadrante-pdf';
import { emBaldes, type Baldes, type Relatorio } from './relatorio-de-inscricoes';

const FUSO = 'America/Sao_Paulo';
const MINUTO = 60 * 1000;
const DIA = 1440 * MINUTO;
const FONTE = `'Nunito', 'Helvetica Neue', Helvetica, Arial, sans-serif`;

/** as cores do sistema (`src/themes` do front) */
const INDIGO = '#1C0F4D';
const AZUL = '#2563EB';
const VIOLETA = '#7C3AED';
const CINZA = '#6b6b78';

export type EventoDoRelatorio = { name: string; periodo: string };

/**
 * A logo do sistema, a mesma da barra do topo (`logo-ic.svg` do front). O SVG
 * não tem cor própria: pinta com a cor de quem o usa, por isso vai embutido
 * no HTML, e não como imagem. Lida uma vez, do mesmo jeito que as artes do
 * crachá (`src/` vai junto no container).
 */
let svgDaLogo: string | undefined;
function logo(altura: string, cor: string): string {
  if (svgDaLogo === undefined) {
    try {
      svgDaLogo = readFileSync(
        join(process.cwd(), 'src', 'event', 'assets', 'logo-ic.svg'),
        'utf8',
      ).replace(
        /<svg[^>]*?(viewBox="[^"]*")[^>]*>/,
        '<svg $1 xmlns="http://www.w3.org/2000/svg">',
      );
    } catch {
      // sem o arquivo (imagem montada sem a pasta), o PDF sai sem a logo
      svgDaLogo = '';
    }
  }
  return svgDaLogo.replace(
    '<svg ',
    `<svg style="height: ${altura}; width: auto; fill: ${cor}; flex-shrink: 0;" `,
  );
}

type Marcos = {
  inicio: Date;
  fim: Date;
  rotuloDoFim: string;
  teto: number | null;
  /** vagas repostas pela espera: a distância entre a curva e o teto */
  reposicoes: number;
};

// ---------------------------------------------------------------- formatação

/** "09/12/2026 às 19:30", em Brasília */
function quando(data: Date | null): string {
  if (!data) return '—';
  const [dia, hora] = data
    .toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: FUSO,
    })
    .split(', ');
  return `${dia} às ${hora}`;
}

/** "09/12 19:30", em Brasília: rótulo de gráfico */
const quandoCurto = (data: Date) =>
  data
    .toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: FUSO,
    })
    .replace(',', '');

/** "09/12", em Brasília */
const diaCurto = (data: Date) =>
  data.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: FUSO });

/** "19:30", em Brasília */
const hora = (data: Date) =>
  data.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: FUSO });

/** "por minuto" · "a cada 2 minutos" · "por hora" · "por dia" */
function nomeDoPasso(passo: number): string {
  const min = passo / MINUTO;
  const nomes: Record<number, string> = {
    1: 'por minuto',
    60: 'por hora',
    1440: 'por dia',
    10080: 'por semana',
  };
  if (nomes[min]) return nomes[min];
  if (min < 60) return `a cada ${min} minutos`;
  if (min < 1440) return `a cada ${min / 60} horas`;
  return `a cada ${min / 1440} dias`;
}

/** uma coluna: "entre 19:32 e 19:34 de 09/12" · "em 09/12" · "na semana de 07/12" */
function intervalo(inicio: Date, passo: number): string {
  if (passo >= 7 * DIA) return `na semana de ${diaCurto(inicio)}`;
  if (passo === DIA) return `em ${diaCurto(inicio)}`;
  if (passo > DIA) {
    return `entre ${diaCurto(inicio)} e ${diaCurto(new Date(inicio.getTime() + passo - DIA))}`;
  }
  return `entre ${hora(inicio)} e ${hora(new Date(inicio.getTime() + passo))} de ${diaCurto(inicio)}`;
}

/** 45 s · 12 min · 3 h 20 min · 2 d 4 h */
export function duracao(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const porcento = (fracao: number) => `${Math.round(fracao * 100)}%`;

const plural = (n: number, um: string, varios: string) =>
  `${n} ${n === 1 ? um : varios}`;

/** o pico na coluna mais fina que o relatório desenha */
type Pico = { inicio: Date; total: number; passo: number };

const descreverPico = (pico: Pico) =>
  `${plural(pico.total, 'inscrição', 'inscrições')} ${intervalo(pico.inicio, pico.passo)}`;

/**
 * As colunas do período (início ao fim do grupo) e, quando cada coluna passa
 * de 10 min, o zoom na coluna de pico: uma largada de minutos dentro de um
 * período de semanas continua aparecendo.
 */
function escalaDoGrupo(entradas: Date[], marcos: Marcos) {
  const geral = emBaldes(entradas, marcos.inicio, marcos.fim);
  const zoom =
    geral.passo > 10 * MINUTO
      ? emBaldes(
          entradas,
          geral.pico.inicio,
          new Date(geral.pico.inicio.getTime() + geral.passo - 1),
        )
      : null;
  const fino = zoom ?? geral;
  return { geral, zoom, pico: { ...fino.pico, passo: fino.passo } };
}

// ------------------------------------------------------------------- gráficos

const texto = (x: number, y: number, conteudo: string, atributos = '') =>
  `<text x="${x}" y="${y}" font-size="9" fill="${CINZA}" ${atributos}>${escapeHtml(conteudo)}</text>`;

/**
 * Colunas no tempo. O pico é a coluna violeta, com o número em cima. Rótulo
 * vazio não aparece; com todos preenchidos, o eixo mostra no máximo
 * `maxRotulos`, contando da esquerda: a primeira coluna é a hora (ou o dia)
 * redonda.
 */
function colunas(
  pontos: { rotulo: string; total: number }[],
  maxRotulos = 14,
): string {
  const L = 700;
  const A = 150;
  const topo = 16;
  const base = A - 18;
  const util = base - topo;
  const n = pontos.length;
  const vao = L / n;
  const largura = Math.min(vao * 0.72, 28);
  const maximo = Math.max(...pontos.map((p) => p.total), 1);
  const pico = pontos.findIndex((p) => p.total === maximo);
  const passo = pontos.every((p) => p.rotulo) ? Math.ceil(n / maxRotulos) : 1;

  const grade = [base, base - util / 2, topo]
    .map(
      (y) =>
        `<line x1="0" x2="${L}" y1="${y}" y2="${y}" stroke="#e7e7ee" stroke-width="1"/>`,
    )
    .join('');

  const barras = pontos
    .map((p, i) => {
      const x = i * vao + (vao - largura) / 2;
      const meio = x + largura / 2;
      // nas pontas, o rótulo encosta na borda em vez de sair do papel
      const meiaLargura = p.rotulo.length * 2.6;
      const [xr, ancora] =
        meio < meiaLargura
          ? [0, 'start']
          : meio > L - meiaLargura
            ? [L, 'end']
            : [meio, 'middle'];
      const rotulo =
        p.rotulo && i % passo === 0
          ? texto(xr, A - 4, p.rotulo, `text-anchor="${ancora}"`)
          : '';
      if (p.total === 0) {
        return `<rect x="${x}" y="${base - 1}" width="${largura}" height="1" fill="#d6d6e0"/>${rotulo}`;
      }
      const h = Math.max((p.total / maximo) * util, 1.5);
      const ehPico = i === pico;
      const numero = ehPico
        ? `<text x="${meio}" y="${base - h - 4}" font-size="10" font-weight="700" fill="${VIOLETA}" text-anchor="middle">${p.total}</text>`
        : '';
      return `<rect x="${x}" y="${base - h}" width="${largura}" height="${h}" rx="2" fill="${ehPico ? VIOLETA : AZUL}"/>${numero}${rotulo}`;
    })
    .join('');

  return `<svg class="grafico" viewBox="0 0 ${L} ${A}" xmlns="http://www.w3.org/2000/svg">${grade}${barras}</svg>`;
}

/**
 * Ritmo das inscrições: o total acumulado do início ao fim, com o pico
 * demarcado (faixa violeta) e as linhas de início e de fim. A faixa tem
 * largura mínima: num período de semanas, minutos somem no papel.
 */
function ritmo(entradas: Date[], marcos: Marcos, picoFino: Pico): string {
  const L = 700;
  const A = 200;
  const esquerda = 30;
  const direita = 8;
  const topo = 24;
  const base = A - 38;
  const largura = L - esquerda - direita;
  const altura = base - topo;

  const t0 = marcos.inicio.getTime();
  const ultima = entradas[entradas.length - 1].getTime();
  const t1 = Math.max(ultima, marcos.fim.getTime(), t0 + 60 * 60 * 1000);
  const x = (t: number) =>
    esquerda + ((Math.min(Math.max(t, t0), t1) - t0) / (t1 - t0)) * largura;

  const total = entradas.length;
  const maximo = Math.max(total, marcos.teto ?? 0, 1);
  const y = (v: number) => base - (v / maximo) * altura;

  // degraus: cada inscrição sobe um
  let caminho = `M${x(t0)},${base}`;
  entradas.forEach((data, i) => {
    const xi = x(data.getTime());
    caminho += ` L${xi},${y(i)} L${xi},${y(i + 1)}`;
  });
  caminho += ` L${x(t1)},${y(total)}`;
  const area = `${caminho} L${x(t1)},${base} Z`;

  const grade = [0, 0.5, 1]
    .map((f) => {
      const yy = base - f * altura;
      return `<line x1="${esquerda}" x2="${L - direita}" y1="${yy}" y2="${yy}" stroke="#e7e7ee" stroke-width="1"/>${texto(esquerda - 4, yy + 3, String(Math.round(f * maximo)), 'text-anchor="end"')}`;
    })
    .join('');

  const teto = marcos.teto
    ? `<line x1="${esquerda}" x2="${L - direita}" y1="${y(marcos.teto)}" y2="${y(marcos.teto)}" stroke="${INDIGO}" stroke-width="1" stroke-dasharray="4 3"/>${texto(L - direita, y(marcos.teto) - 4, `${marcos.teto} vagas`, `text-anchor="end" fill="${INDIGO}" font-weight="700"`)}`
    : '';

  // a ponta da curva diz quantas são: com reposições, ela não chega ao teto
  // contorno branco: o rótulo passa por cima da faixa e da linha do pico
  const ponta = `<text x="${L - direita}" y="${y(total) - 6}" font-size="9" font-weight="700" fill="${AZUL}" text-anchor="end" stroke="#fff" stroke-width="3" paint-order="stroke">${escapeHtml(
    marcos.reposicoes
      ? `${total} diretas · ${marcos.reposicoes} vieram da lista de espera`
      : plural(total, 'inscrição', 'inscrições'),
  )}</text>`;

  // o pico, na coluna mais fina
  const inicioDoPico = picoFino.inicio.getTime();
  const x1 = x(inicioDoPico);
  const x2 = Math.max(x(inicioDoPico + picoFino.passo), x1 + 6);
  const meio = (x1 + x2) / 2;
  // o rótulo fica dentro do papel, para a esquerda ou para a direita
  const ancora =
    meio < esquerda + 140 ? 'start' : meio > L - 140 ? 'end' : 'middle';
  const pico = `
      <rect x="${x1}" y="${topo}" width="${x2 - x1}" height="${altura}" fill="${VIOLETA}" opacity=".16"/>
      <line x1="${meio}" x2="${meio}" y1="${topo - 4}" y2="${base}" stroke="${VIOLETA}" stroke-width="1"/>
      <text x="${meio}" y="${topo - 8}" font-size="9.5" font-weight="700" fill="${VIOLETA}" text-anchor="${ancora}">Pico: ${descreverPico(picoFino)}</text>`;

  // início e fim em duas linhas de rótulo, para nunca se sobreporem
  const marco = (t: number, rotulo: string, linha: number, ancora: string) => `
    <line x1="${x(t)}" x2="${x(t)}" y1="${topo}" y2="${base + 4 + linha * 13}" stroke="${INDIGO}" stroke-width="1" stroke-dasharray="2 2"/>
    <text x="${x(t)}" y="${base + 13 + linha * 13}" font-size="9" font-weight="700" fill="${INDIGO}" text-anchor="${ancora}" dx="${ancora === 'start' ? 3 : -3}">${escapeHtml(rotulo)}</text>`;

  return `<svg class="grafico" viewBox="0 0 ${L} ${A}" xmlns="http://www.w3.org/2000/svg">
    ${grade}
    <path d="${area}" fill="${misturar(AZUL, '#ffffff', 0.86)}"/>
    <path d="${caminho}" fill="none" stroke="${AZUL}" stroke-width="2" stroke-linejoin="round"/>
    ${teto}
    ${ponta}
    ${pico}
    ${marco(t0, `Início · ${quandoCurto(marcos.inicio)}`, 0, 'start')}
    ${marco(marcos.fim.getTime(), `${marcos.rotuloDoFim} · ${quandoCurto(marcos.fim)}`, 1, 'end')}
  </svg>`;
}

/**
 * Rótulos do eixo: o dia, com colunas de um dia ou mais; a hora, se o período
 * cabe num dia; senão dia e hora, que ocupam mais espaço e aparecem menos.
 */
function colunasDaEscala({ pontos, passo }: Baldes): string {
  const ultimo = new Date(pontos[pontos.length - 1].inicio.getTime() + passo - 1);
  const numDia = diaCurto(pontos[0].inicio) === diaCurto(ultimo);
  const rotulo = (inicio: Date) =>
    passo >= DIA ? diaCurto(inicio) : numDia ? hora(inicio) : quandoCurto(inicio);
  return colunas(
    pontos.map((p) => ({ rotulo: rotulo(p.inicio), total: p.total })),
    passo < DIA && !numDia ? 8 : 12,
  );
}

/** ritmo, as colunas do período e o zoom no pico */
function graficosDoGrupo(
  entradas: Date[],
  marcos: Marcos | null,
  escala: ReturnType<typeof escalaDoGrupo> | null,
): string {
  if (!marcos || !escala) {
    return `<p class="vazio">Nenhuma inscrição.</p>`;
  }
  const { geral, zoom, pico } = escala;
  const picoGeral = { ...geral.pico, passo: geral.passo };

  return `
    <div class="bloco">
      <h3>Ritmo das inscrições</h3>
      <p class="legenda">Total acumulado do início ao fim, com o pico em destaque. Reposições da lista de espera ficam de fora.</p>
      ${ritmo(entradas, marcos, pico)}
    </div>
    <div class="bloco">
      <h3>Inscrições ${nomeDoPasso(geral.passo)}</h3>
      <p class="legenda">Pico: ${escapeHtml(descreverPico(picoGeral))}</p>
      ${colunasDaEscala(geral)}
    </div>
    ${
      zoom
        ? `<div class="bloco">
      <h3>Zoom no pico: inscrições ${nomeDoPasso(zoom.passo)}</h3>
      <p class="legenda">A coluna de pico acima, ${escapeHtml(intervalo(geral.pico.inicio, geral.passo))}, aberta. Pico: ${escapeHtml(descreverPico(pico))}</p>
      ${colunasDaEscala(zoom)}
    </div>`
        : ''
    }`;
}

/** pares rótulo/valor em duas colunas, como uma ficha */
function ficha(linhas: [string, string][]): string {
  const celulas = linhas.map(
    ([rotulo, valor]) =>
      `<th>${escapeHtml(rotulo)}</th><td>${escapeHtml(valor)}</td>`,
  );
  const pares: string[] = [];
  for (let i = 0; i < celulas.length; i += 2) {
    pares.push(`<tr>${celulas[i]}${celulas[i + 1] ?? '<th></th><td></td>'}</tr>`);
  }
  return `<table class="ficha">${pares.join('')}</table>`;
}

// ----------------------------------------------------------------- documento

export function htmlDoRelatorio(
  evento: EventoDoRelatorio,
  relatorio: Relatorio,
  todosOsGrupos: boolean,
  geradoEm: Date,
): string {
  const { grupos } = relatorio;

  const secoes = grupos
    .map((g) => {
      const primeira = g.primeiraInscricao;
      // começa na abertura; se alguém entrou antes (o admin pelo painel), na
      // primeira inscrição
      const marcos = primeira
        ? {
            inicio: g.opensAt && g.opensAt < primeira ? g.opensAt : primeira,
            fim: g.esgotouEm ?? g.ultimaInscricao!,
            rotuloDoFim: g.esgotouEm ? 'Esgotou' : 'Última inscrição',
            teto: g.capacity,
            reposicoes: g.reposicoes,
          }
        : null;
      const escala = marcos && escalaDoGrupo(g.entradas, marcos);

      return `
      <section class="grupo">
        <h2>${escapeHtml(g.name)}</h2>
        ${ficha([
          ['Inscritos', g.capacity ? `${g.inscritos} de ${g.capacity} vagas` : `${g.inscritos} (sem limite de vagas)`],
          ['Ocupação', g.ocupacao === null ? '—' : porcento(g.ocupacao)],
          ['Abertura', g.opensAt ? quando(g.opensAt) : 'Sem data (desde a criação)'],
          ['Encerramento', g.closesAt ? quando(g.closesAt) : 'Fim do evento'],
          ['Primeira inscrição', quando(g.primeiraInscricao)],
          ['Última inscrição', quando(g.ultimaInscricao)],
          ['Esgotou em', g.esgotouEm ? quando(g.esgotouEm) : g.capacity ? 'Não esgotou' : '—'],
          ['Tempo até esgotar', g.tempoAteEsgotarMs === null ? '—' : duracao(g.tempoAteEsgotarMs)],
          ['Pico', escala ? descreverPico(escala.pico) : '—'],
          ['Reposições da espera', String(g.reposicoes)],
          ['Na lista de espera', String(g.espera)],
        ])}
        ${graficosDoGrupo(g.entradas, marcos, escala)}
      </section>`;
    })
    .join('');

  const estilo = `
    @page { size: A4; margin: 22mm 14mm 16mm; }
    body { font-size: 10pt; line-height: 1.4; }
    .capa {
      display: flex; align-items: center; gap: 8mm;
      color: #fff; border-radius: 4mm; padding: 8mm 9mm; margin-bottom: 7mm;
      background: linear-gradient(120deg, ${INDIGO} 0%, #2a1a6e 55%, ${VIOLETA} 140%);
    }
    .capa .texto { flex: 1; min-width: 0; }
    .capa .rotulo {
      font-size: 8pt; font-weight: 800; letter-spacing: .16em;
      text-transform: uppercase; opacity: .75;
    }
    .capa h1 { font-size: 21pt; margin: 1.5mm 0 1mm; line-height: 1.15; }
    .capa .sobre { font-size: 9pt; opacity: .85; margin: 0; }
    h2 {
      font-size: 14pt; margin: 0 0 3mm; padding: .5mm 0 .5mm 3mm;
      color: ${INDIGO}; border-left: 1.2mm solid ${VIOLETA};
    }
    h3 { font-size: 10.5pt; margin: 0; color: ${INDIGO}; }
    .legenda { margin: .5mm 0 2mm; color: ${CINZA}; font-size: 8.5pt; }
    .bloco { margin-top: 6mm; break-inside: avoid; }
    .grafico { width: 100%; height: auto; display: block; }
    /* um grupo por página; o primeiro divide a folha com a faixa do título */
    .grupo + .grupo { break-before: page; }
    .vazio { color: ${CINZA}; font-style: italic; margin-top: 4mm; }
    table { width: 100%; border-collapse: collapse; }
    .ficha th {
      text-align: left; font-weight: 600; color: ${CINZA};
      width: 22%; padding: 1.6mm 2mm 1.6mm 0; font-size: 9pt;
    }
    .ficha td { width: 28%; padding: 1.6mm 4mm 1.6mm 0; font-weight: 700; color: ${INDIGO}; }
    .ficha tr { border-bottom: .2mm solid #ececf3; }
    .nota { margin-top: 8mm; color: #8a8a96; font-size: 8pt; }
  `;

  const corpo = `
    <div class="capa">
      <div class="texto">
        <div class="rotulo">Relatório de inscrições</div>
        <h1>${escapeHtml(evento.name)}</h1>
        <p class="sobre">
          ${escapeHtml(evento.periodo)} ·
          ${todosOsGrupos ? 'Todos os grupos' : `Grupos: ${escapeHtml(grupos.map((g) => g.name).join(', '))}`}
          · Gerado em ${quando(geradoEm)}
        </p>
      </div>
      ${logo('22mm', '#fff')}
    </div>

    ${secoes}

    <p class="nota">
      Conta as inscrições que existem hoje. Quem veio da lista de espera (ou
      entrou depois de o grupo esgotar) é reposição de vaga: fica fora dos
      picos, do ritmo e da última inscrição. "Esgotou em" é a inscrição que
      completou as vagas ou a primeira pessoa na lista de espera, o que vier
      antes; o tempo até esgotar conta da abertura do grupo (sem data de
      abertura, da primeira inscrição). Horários de Brasília.
    </p>
  `;

  return `<!DOCTYPE html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    ${LINK_DA_FONTE}
    <style>
      * { box-sizing: border-box; }
      html, body { margin: 0; }
      body {
        font-family: ${FONTE};
        color: #1d1d27;
        background: #fff;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      ${estilo}
    </style>
  </head>
  <body>${corpo}</body>
</html>`;
}

const BASE_DO_TEMPLATE =
  'font-family: Helvetica, Arial, sans-serif; width: 100%; margin: 0 14mm; -webkit-print-color-adjust: exact; print-color-adjust: exact;';

export function cabecalhoDoRelatorio(evento: EventoDoRelatorio): string {
  return `
    <div style="${BASE_DO_TEMPLATE} display: flex; align-items: center; gap: 2.5mm; padding-bottom: 2mm; border-bottom: .5mm solid ${INDIGO};">
      ${logo('7mm', INDIGO)}
      <div style="flex: 1; min-width: 0; font-size: 9pt; font-weight: bold; color: ${INDIGO}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(evento.name)}</div>
      <div style="font-size: 7pt; font-weight: bold; letter-spacing: .14em; text-transform: uppercase; color: ${VIOLETA};">Relatório de inscrições</div>
    </div>`;
}

export function rodapeDoRelatorio(evento: EventoDoRelatorio): string {
  return `
    <div style="${BASE_DO_TEMPLATE} display: flex; justify-content: space-between; align-items: center; font-size: 7pt; color: #8a8a96;">
      <span>${escapeHtml(evento.name)} · Relatório de inscrições</span>
      <span>Página <span class="pageNumber"></span> de <span class="totalPages"></span></span>
    </div>`;
}
