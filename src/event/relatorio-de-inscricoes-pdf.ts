/**
 * Layout do PDF do relatório de inscrições: uma seção por grupo, cada uma
 * numa página. Marca e cores do Purim, e não as do evento: o relatório é do
 * painel, não peça do evento. Gráficos em SVG, desenhados aqui; tudo o que vem
 * do banco passa por `escapeHtml`.
 */

import { misturar } from '../pdf/cores';
import { escapeHtml } from '../pdf/escape-html';
import { documentoPurim, FONTE, marcaPurim, ROXO, TINTA } from '../pdf/purim';
import {
  emBaldes,
  type Baldes,
  type Relatorio,
} from './relatorio-de-inscricoes';

const FUSO = 'America/Sao_Paulo';
const MINUTO = 60 * 1000;
const DIA = 1440 * MINUTO;

const NOITE = '#1f1530';
const CINZA = '#564e60';
/** as barras e a curva */
const COLUNA = '#7a4aa3';
const PICO = '#d5542f';

export type EventoDoRelatorio = { name: string; periodo: string };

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
  data.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    timeZone: FUSO,
  });

/** "19:30", em Brasília */
const hora = (data: Date) =>
  data.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: FUSO,
  });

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
    return `entre ${diaCurto(inicio)} e ${diaCurto(
      new Date(inicio.getTime() + passo - DIA),
    )}`;
  }
  return `entre ${hora(inicio)} e ${hora(
    new Date(inicio.getTime() + passo),
  )} de ${diaCurto(inicio)}`;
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
  `${plural(pico.total, 'inscrição', 'inscrições')} ${intervalo(
    pico.inicio,
    pico.passo,
  )}`;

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
  `<text x="${x}" y="${y}" font-size="9" fill="${CINZA}" ${atributos}>${escapeHtml(
    conteudo,
  )}</text>`;

/**
 * Colunas no tempo. O pico é a coluna de cor viva, com o número em cima. Rótulo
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
        return `<rect x="${x}" y="${
          base - 1
        }" width="${largura}" height="1" fill="#d6d6e0"/>${rotulo}`;
      }
      const h = Math.max((p.total / maximo) * util, 1.5);
      const ehPico = i === pico;
      const numero = ehPico
        ? `<text x="${meio}" y="${
            base - h - 4
          }" font-size="10" font-weight="600" fill="${PICO}" text-anchor="middle">${
            p.total
          }</text>`
        : '';
      return `<rect x="${x}" y="${
        base - h
      }" width="${largura}" height="${h}" rx="2" fill="${
        ehPico ? PICO : COLUNA
      }"/>${numero}${rotulo}`;
    })
    .join('');

  return `<svg class="grafico" viewBox="0 0 ${L} ${A}" xmlns="http://www.w3.org/2000/svg">${grade}${barras}</svg>`;
}

/**
 * Ritmo das inscrições: o total acumulado do início ao fim, com o pico
 * demarcado (faixa laranja) e as linhas de início e de fim. A faixa tem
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
      return `<line x1="${esquerda}" x2="${
        L - direita
      }" y1="${yy}" y2="${yy}" stroke="#e7e7ee" stroke-width="1"/>${texto(
        esquerda - 4,
        yy + 3,
        String(Math.round(f * maximo)),
        'text-anchor="end"',
      )}`;
    })
    .join('');

  const totalPorExtenso = marcos.reposicoes
    ? `${plural(total, 'direta', 'diretas')} · ${plural(
        marcos.reposicoes,
        'veio',
        'vieram',
      )} da lista de espera`
    : plural(total, 'inscrição', 'inscrições');
  // com reposições, a curva termina quase no teto: os dois rótulos viram um só
  const juntos = !!marcos.teto && marcos.reposicoes > 0;

  const teto = marcos.teto
    ? `<line x1="${esquerda}" x2="${L - direita}" y1="${y(
        marcos.teto,
      )}" y2="${y(
        marcos.teto,
      )}" stroke="${TINTA}" stroke-width="1" stroke-dasharray="4 3"/>${texto(
        L - direita,
        y(marcos.teto) - 4,
        `${marcos.teto} vagas${juntos ? ` · ${totalPorExtenso}` : ''}`,
        'text-anchor="end" font-weight="600"',
      )}`
    : '';

  // a ponta da curva diz quantas são: com reposições, ela não chega ao teto
  // contorno branco: o rótulo passa por cima da faixa e da linha do pico
  const ponta = juntos
    ? ''
    : `<text x="${L - direita}" y="${
        y(total) - 6
      }" font-size="9" font-weight="600" fill="${COLUNA}" text-anchor="end" stroke="#fff" stroke-width="3" paint-order="stroke">${escapeHtml(
        totalPorExtenso,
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
      <rect x="${x1}" y="${topo}" width="${
    x2 - x1
  }" height="${altura}" fill="${PICO}" opacity=".16"/>
      <line x1="${meio}" x2="${meio}" y1="${
    topo - 4
  }" y2="${base}" stroke="${PICO}" stroke-width="1"/>
      <text x="${meio}" y="${
    topo - 8
  }" font-size="9.5" font-weight="600" fill="${PICO}" text-anchor="${ancora}">Pico: ${descreverPico(
    picoFino,
  )}</text>`;

  // início e fim em duas linhas de rótulo, para nunca se sobreporem
  const marco = (t: number, rotulo: string, linha: number, ancora: string) => `
    <line x1="${x(t)}" x2="${x(t)}" y1="${topo}" y2="${
    base + 4 + linha * 13
  }" stroke="${TINTA}" stroke-width="1" stroke-dasharray="2 2"/>
    <text x="${x(t)}" y="${
    base + 13 + linha * 13
  }" font-size="9" font-weight="600" fill="${TINTA}" text-anchor="${ancora}" dx="${
    ancora === 'start' ? 3 : -3
  }">${escapeHtml(rotulo)}</text>`;

  return `<svg class="grafico" viewBox="0 0 ${L} ${A}" xmlns="http://www.w3.org/2000/svg">
    ${grade}
    <path d="${area}" fill="${misturar(COLUNA, '#ffffff', 0.86)}"/>
    <path d="${caminho}" fill="none" stroke="${COLUNA}" stroke-width="2" stroke-linejoin="round"/>
    ${teto}
    ${ponta}
    ${pico}
    ${marco(t0, `Início · ${quandoCurto(marcos.inicio)}`, 0, 'start')}
    ${marco(
      marcos.fim.getTime(),
      `${marcos.rotuloDoFim} · ${quandoCurto(marcos.fim)}`,
      1,
      'end',
    )}
  </svg>`;
}

/**
 * Rótulos do eixo: o dia, com colunas de um dia ou mais; a hora, se o período
 * cabe num dia; senão dia e hora, que ocupam mais espaço e aparecem menos.
 */
function colunasDaEscala({ pontos, passo }: Baldes): string {
  const ultimo = new Date(
    pontos[pontos.length - 1].inicio.getTime() + passo - 1,
  );
  const numDia = diaCurto(pontos[0].inicio) === diaCurto(ultimo);
  const rotulo = (inicio: Date) =>
    passo >= DIA
      ? diaCurto(inicio)
      : numDia
      ? hora(inicio)
      : quandoCurto(inicio);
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
      <p class="legenda">A coluna de pico acima, ${escapeHtml(
        intervalo(geral.pico.inicio, geral.passo),
      )}, aberta. Pico: ${escapeHtml(descreverPico(pico))}</p>
      ${colunasDaEscala(zoom)}
    </div>`
        : ''
    }`;
}

const cartao = (rotulo: string, valor: string, classe = '') =>
  `<div${
    classe && ` class="${classe}"`
  }><small>${rotulo}</small><strong>${escapeHtml(valor)}</strong></div>`;

/** os números do alto da ficha: o valor grande e o resto da frase pequeno */
const destaque = (rotulo: string, valor: string, resto = '', barra = '') =>
  `<div class="destaque"><small>${rotulo}</small><strong>${escapeHtml(valor)}${
    resto && ` <em>${escapeHtml(resto)}</em>`
  }</strong>${barra}</div>`;

// ----------------------------------------------------------------- documento

/** A faixa do alto, uma página só: o serviço a põe por baixo de todas */
export function htmlDaFaixa(evento: EventoDoRelatorio): string {
  return documentoPurim(
    `
    @page { size: A4; margin: 0; }
    .faixa {
      display: flex; align-items: center; height: 16.2mm; padding: 0 10mm;
      background: ${NOITE}; border-bottom: 1.2mm solid ${ROXO}; color: #fff;
    }
    .faixa .purim { flex: none; width: 23mm; }
    .faixa div { flex: 1; min-width: 0; margin: 0 8mm 0 13mm; font-size: 8.5pt; line-height: 1.35; }
    .faixa b { display: block; font-size: 10.5pt; font-weight: 600; line-height: 1.2; }
    .faixa span { display: block; }
    .faixa span::first-letter { text-transform: uppercase; }
    .faixa strong { font-size: 12pt; font-weight: 600; }`,
    `
    <div class="faixa">
      ${marcaPurim(true)}
      <div><b>${escapeHtml(evento.name)}</b><span>${escapeHtml(
      evento.periodo,
    )}</span></div>
      <strong>Inscrições</strong>
    </div>`,
  );
}

export function htmlDoRelatorio(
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
        <div class="ficha">
          ${destaque(
            'Inscritos',
            String(g.inscritos),
            g.capacity ? `de ${g.capacity} vagas` : '(sem limite de vagas)',
          )}
          ${destaque(
            'Ocupação',
            g.ocupacao === null ? '—' : porcento(g.ocupacao),
            '',
            g.ocupacao === null
              ? ''
              : `<div class="barra"><i style="width: ${Math.min(
                  g.ocupacao * 100,
                  100,
                )}%"></i></div>`,
          )}
          ${destaque(
            'Tempo até esgotar',
            g.tempoAteEsgotarMs === null ? '—' : duracao(g.tempoAteEsgotarMs),
          )}
          ${destaque('Reposições da espera', String(g.reposicoes))}
          ${cartao(
            'Abertura',
            g.opensAt ? quando(g.opensAt) : 'Sem data (desde a criação)',
          )}
          ${cartao(
            'Encerramento',
            g.closesAt ? quando(g.closesAt) : 'Fim do evento',
          )}
          ${cartao('Primeira inscrição', quando(g.primeiraInscricao))}
          ${cartao('Última inscrição', quando(g.ultimaInscricao))}
          ${cartao(
            'Esgotou em',
            g.esgotouEm
              ? quando(g.esgotouEm)
              : g.capacity
              ? 'Não esgotou'
              : '—',
          )}
          ${cartao('Pico', escala ? descreverPico(escala.pico) : '—', 'largo')}
          ${cartao('Na lista de espera', String(g.espera))}
        </div>
        ${graficosDoGrupo(g.entradas, marcos, escala)}
      </section>`;
    })
    .join('');

  return documentoPurim(
    `
    /* a margem do alto deixa livre a faixa, que vai por baixo de cada página */
    @page {
      size: A4; margin: 19mm 10mm 11mm;
      @bottom-right {
        content: "Página " counter(page) " de " counter(pages);
        font: 400 8pt ${FONTE}; color: ${CINZA}; vertical-align: middle;
      }
    }
    body { font-size: 9pt; line-height: 1.35; }

    h1 { margin: 1.5mm 0 0; font-size: 18pt; font-weight: 600; line-height: 1.15; letter-spacing: -.01em; }
    .sobre { margin: .8mm 0 4mm; color: ${CINZA}; font-size: 9.5pt; }
    h2 { margin: 0 0 3mm; font-size: 16pt; font-weight: 600; line-height: 1.2; }
    /* um grupo por página; o primeiro divide a folha com o título */
    .grupo + .grupo { break-before: page; }

    .ficha { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2mm; }
    .ficha > div { padding: 2mm 3mm; border-radius: 2.2mm; background: #f4eff7; }
    .ficha > .largo { grid-column: span 2; }
    .ficha small { display: block; color: ${CINZA}; font-size: 8.5pt; line-height: 1.25; }
    .ficha strong { display: block; margin-top: .4mm; font-size: 10pt; font-weight: 600; line-height: 1.25; }
    .ficha > .destaque { background: ${NOITE}; color: #fff; }
    .destaque small { color: #d9caf0; }
    .destaque strong { font-size: 15pt; line-height: 1.15; }
    .destaque em { font-style: normal; font-size: 9.5pt; font-weight: 400; }
    .barra { height: 1.6mm; margin-top: 1.5mm; border-radius: 1mm; background: rgb(255 255 255 / .2); overflow: hidden; }
    .barra i { display: block; height: 100%; border-radius: 1mm; background: #edaa3b; }

    .bloco { margin-top: 4.5mm; break-inside: avoid; }
    h3 { margin: 0; font-size: 11.5pt; font-weight: 600; line-height: 1.25; }
    .legenda { margin: .3mm 0 1.5mm; color: ${CINZA}; font-size: 8.8pt; }
    .grafico { display: block; width: 100%; height: auto; }
    .vazio { margin: 4.5mm 0 0; color: ${CINZA}; font-size: 11pt; }
    .nota { margin-top: 6mm; color: ${CINZA}; font-size: 8.5pt; break-inside: avoid; }`,
    `
    <h1>Relatório de inscrições</h1>
    <p class="sobre">${
      todosOsGrupos
        ? 'Todos os grupos'
        : `Grupos: ${escapeHtml(grupos.map((g) => g.name).join(', '))}`
    }, gerado em ${quando(geradoEm)}</p>

    ${secoes}

    <p class="nota">
      Conta as inscrições que existem hoje. Quem veio da lista de espera (ou
      entrou depois de o grupo esgotar) é reposição de vaga: fica fora dos
      picos, do ritmo e da última inscrição. "Esgotou em" é a inscrição que
      completou as vagas ou a primeira pessoa na lista de espera, o que vier
      antes; o tempo até esgotar conta da abertura do grupo (sem data de
      abertura, da primeira inscrição). Horários de Brasília.
    </p>`,
  );
}
