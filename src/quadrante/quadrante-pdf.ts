/**
 * Layout do PDF do quadrante.
 *
 * Sai em dois documentos que o serviço junta depois: a arte (a capa e, na
 * segunda página, a moldura das equipes) e as páginas das equipes, só com o
 * texto e as fotos. A moldura entra uma vez no arquivo e vai por baixo de cada
 * página — ver `src/pdf/camadas.ts`.
 *
 * Tudo aqui é HTML em texto: o que vem do banco passa por `escapeHtml`.
 */

import {
  contraste,
  CoresDoEvento,
  ehHex,
  escurecerNoBranco,
  luminancia,
  misturar,
} from '../pdf/cores';
import { escapeHtml } from '../pdf/escape-html';
import { ModeloDeFitas, nomeNaFita } from '../pdf/fitas';
import { documentoPurim, FONTE, marcaPurim, TINTA } from '../pdf/purim';

export { escapeHtml };

export interface PessoaDoPdf {
  id: string;
  fullName: string;
  /** já embutida como data URI, ou `null` (sem foto, ou falhou o download) */
  profilePhotoUrl: string | null;
  cellphone: string;
  birthday: Date;
  email: string;
  roleTeam: 'LEADER' | 'MEMBER';
}

export interface EquipeDoPdf {
  id: string;
  name: string;
  users: PessoaDoPdf[];
}

export interface EventoDoPdf {
  name: string;
  periodo: string;
  startDate: Date;
  endDate: Date;
  temLogo: boolean;
  colors: CoresDoEvento;
}

// ---------------------------------------------------------------- formatação

/** Só dia e mês, como na tela: é o aniversário, não a idade. As datas são
 * gravadas à meia-noite UTC, então o fuso precisa ser fixado. */
function formatarAniversario(valor: Date): string {
  return new Date(valor).toLocaleDateString('pt-BR', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
}

function formatarCelular(valor = ''): string {
  const d = valor.replace(/\D/g, '');
  if (d.length !== 10 && d.length !== 11) return valor;
  return `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}`;
}

function iniciais(nome: string): string {
  const partes = nome.trim().split(/\s+/);
  return (
    (partes[0]?.[0] ?? '') +
    (partes.length > 1 ? partes[partes.length - 1][0] : '')
  ).toUpperCase();
}

const contar = (n: number, um: string, varios: string) =>
  `${n} ${n === 1 ? um : varios}`;

const diaEMes = (data: Date) => `${data.getUTCMonth()}-${data.getUTCDate()}`;

/** Os dias do evento, sem o ano: quem faz aniversário neles ganha destaque */
export function diasDoEvento(inicio: Date, fim: Date): Set<string> {
  const dias = new Set<string>();
  const dia = new Date(inicio);
  // em um ano todos os dias já entraram
  for (let i = 0; i < 366 && dia <= fim; i++) {
    dias.add(diaEMes(dia));
    dia.setUTCDate(dia.getUTCDate() + 1);
  }
  return dias;
}

// ---------------------------------------------------------------------- cores

/** Sem cores no evento, as do Purim */
const CORES_DO_PURIM = ['#eeaa3e', '#6b3a8c', '#e8674f'];

/**
 * As três cores do evento, uma por equipe em rodízio, na mesma ordem da tela.
 * A paleta sai da logo e da capa: a cor clara demais escurece até a aba
 * aparecer no papel, e mais um tanto até dar para ler nela.
 */
export function coresDasEquipes(colors: CoresDoEvento) {
  const primaria = colors?.primary;
  const cores = ehHex(primaria)
    ? [primaria, colors!.secondary, colors!.tertiary].map((cor) =>
        ehHex(cor) ? cor : primaria,
      )
    : CORES_DO_PURIM;

  return cores.map((cor) => {
    const aba = escurecerNoBranco(cor, 1.7);
    const clarear = (peso: number) => misturar(aba, '#ffffff', peso);
    return {
      aba,
      naAba:
        contraste(aba, TINTA) >= contraste(aba, '#ffffff') ? TINTA : '#fff',
      icone: escurecerNoBranco(aba, 4.5),
      fundo: clarear(luminancia(aba) < 0.06 ? 0.91 : 0.87),
      borda: clarear(0.5),
      semFoto: clarear(0.72),
    };
  });
}

// --------------------------------------------------------------------- ícones

const ICONES = {
  celular:
    '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M10.5 18.3h3"/>',
  email:
    '<rect x="2.5" y="5" width="19" height="14" rx="2.2"/><path d="m3 7 9 6.5L21 7"/>',
  bolo: '<path d="M4 21v-7.5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2V21M2.5 21h19M4 16.5c2.7 2 5.3 2 8 0 2.7 2 5.3 2 8 0M12 11.5V7.5M12 4.7v.1"/>',
};

/** Cada ícone uma vez no documento; os cartões o chamam por `<use>` */
const SIMBOLOS = `<svg width="0" height="0" style="position:absolute">${Object.entries(
  ICONES,
)
  .map(
    ([nome, desenho]) =>
      `<symbol id="${nome}" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${desenho}</g></symbol>`,
  )
  .join(
    '',
  )}<symbol id="estrela" viewBox="0 0 24 24"><path fill="currentColor" d="m12 2 3 6.5 7 .8-5.2 4.8 1.4 7L12 17.6 5.8 21.1l1.4-7L2 9.3l7-.8z"/></symbol></svg>`;

const icone = (nome: keyof typeof ICONES | 'estrela') =>
  `<svg class="icone"><use href="#${nome}"/></svg>`;

// ------------------------------------------------------------ capa e moldura

export const FITAS_DO_QUADRANTE: ModeloDeFitas = {
  arte: 'fitas-quadrante',
  largura: 297,
  altura: 210,
  pixels: [2000, 1414],
  qualidade: 78,
  alturaDaCapa: 150,
  logo: { x: 148.5, y: 58, largura: 150, altura: 78 },
  fita: { x: 118, y: 126, inclinacao: -0.05 },
  letra: { tamanho: 5.5, espaco: 0.2 },
};

/**
 * Duas páginas: a capa e a moldura das equipes.
 *
 * @param fotos já montadas: a capa com as fitas (`fotoComFitas`) e a faixa do
 * alto das páginas (`faixaDaCapa`), as duas com a logo do evento
 */
export function htmlDaArte(
  evento: EventoDoPdf,
  totais: { equipes: number; pessoas: number },
  fotos: { capa: string; faixa: string },
): string {
  const nome = escapeHtml(evento.name);
  const tamanho = evento.name.length;
  const total = (n: number, um: string, varios: string) =>
    `<div><b>${n}</b>${n === 1 ? um : varios}</div>`;

  return documentoPurim(
    `
    @page { size: 297mm 210mm; margin: 0; }
    .pagina {
      position: relative; width: 297mm; height: 210mm;
      overflow: hidden; break-after: page;
    }
    .pagina:last-child { break-after: auto; }
    .foto, .na-fita { position: absolute; inset: 0; width: 100%; height: 100%; }

    .no-lugar-da-logo {
      position: absolute; left: 30mm; right: 30mm; top: 15mm; height: 92mm;
      display: grid; place-items: center; text-align: center;
      color: #fff; font-weight: 600; line-height: 1.1; letter-spacing: -.01em;
      text-wrap: balance; overflow-wrap: anywhere;
    }
    .titulo { position: absolute; left: 22mm; top: 153mm; max-width: 170mm; }
    .titulo div { font-size: 30pt; font-weight: 600; line-height: 1.1; letter-spacing: -.01em; }
    .titulo h1 { margin: 2mm 0 0; font-size: 15pt; font-weight: 600; line-height: 1.25; text-wrap: balance; }
    .titulo p { margin: 1mm 0 0; font-size: 12.5pt; line-height: 1.4; color: #564e60; }
    .totais {
      position: absolute; right: 22mm; top: 154mm;
      display: flex; gap: 12mm; text-align: right;
      font-size: 12.5pt; color: #564e60;
    }
    .totais b { display: block; font-size: 30pt; line-height: 1.1; font-weight: 600; color: ${TINTA}; }
    .capa .purim { position: absolute; right: 22mm; bottom: 12mm; width: 16.92mm; opacity: .5; }

    .faixa { position: absolute; left: 0; top: 0; width: 297mm; height: 15mm; }
    .linha { position: absolute; left: 0; top: 15mm; width: 297mm; height: 1.2mm; background: ${
      coresDasEquipes(evento.colors)[0].aba
    }; }
    .na-faixa {
      position: absolute; left: ${
        evento.temLogo ? 60 : 10
      }mm; right: 10mm; top: 0; height: 15mm;
      display: flex; align-items: center; justify-content: space-between; gap: 8mm;
      color: #fff; font-size: 8.5pt; line-height: 1.25;
    }
    .na-faixa b { display: block; font-size: 10.5pt; font-weight: 600; }
    .na-faixa strong { font-size: 12pt; font-weight: 600; }
    .moldura .purim { position: absolute; left: 10mm; bottom: 3.7mm; width: 14.76mm; opacity: .75; }`,
    `
    <section class="pagina capa">
      <img class="foto" src="${fotos.capa}" alt="" />
      ${nomeNaFita(FITAS_DO_QUADRANTE, evento.name, evento.colors)}
      ${
        evento.temLogo
          ? ''
          : `<div class="no-lugar-da-logo" style="font-size:${
              tamanho > 60 ? 34 : tamanho > 30 ? 44 : 58
            }pt"><span>${nome}</span></div>`
      }
      <div class="titulo">
        <div>Quadrante</div>
        <h1>${nome}</h1>
        <p>${escapeHtml(evento.periodo)}</p>
      </div>
      <div class="totais">
        ${total(totais.equipes, 'equipe', 'equipes')}
        ${total(totais.pessoas, 'pessoa', 'pessoas')}
      </div>
      ${marcaPurim()}
    </section>
    <section class="pagina moldura">
      <img class="faixa" src="${fotos.faixa}" alt="" />
      <div class="linha"></div>
      <div class="na-faixa">
        <div><b>${nome}</b>${escapeHtml(evento.periodo)}</div>
        <strong>Quadrante</strong>
      </div>
      ${marcaPurim()}
    </section>`,
  );
}

// -------------------------------------------------------------------- equipes

const POR_LINHA = 4;

function htmlDoCartao(pessoa: PessoaDoPdf, diasDoEvento: Set<string>): string {
  const lider = pessoa.roleTeam === 'LEADER';
  const noEvento = diasDoEvento.has(diaEMes(new Date(pessoa.birthday)));
  const email = pessoa.email ?? '';

  return `
    <article class="cartao${lider ? ' lider' : ''}">
      <div class="foto">
        ${
          pessoa.profilePhotoUrl
            ? `<img src="${pessoa.profilePhotoUrl}" alt="" />`
            : `<div>${escapeHtml(iniciais(pessoa.fullName))}</div>`
        }
        ${lider ? `<span class="selo">${icone('estrela')}Líder</span>` : ''}
      </div>
      <div class="dados">
        <b>${escapeHtml(pessoa.fullName)}</b>
        ${
          pessoa.cellphone
            ? `<p>${icone('celular')}<span>${escapeHtml(
                formatarCelular(pessoa.cellphone),
              )}</span></p>`
            : ''
        }
        <p${email.length > 27 ? ' class="comprido"' : ''}>${icone(
    'email',
  )}<span>${escapeHtml(email).replace('@', '<wbr>@')}</span></p>
        <p${noEvento ? ' class="no-evento"' : ''}>${icone(
    'bolo',
  )}<span>${escapeHtml(formatarAniversario(pessoa.birthday))}${
    noEvento ? ', no evento' : ''
  }</span></p>
      </div>
    </article>`;
}

/**
 * Cada equipe é uma tabela, com a aba no cabeçalho e uma linha de cartões por
 * linha: é a tabela que faz o Chrome repetir a aba sozinho quando a equipe
 * vira a página, e o `tfoot` que fecha a pasta no pé de cada uma.
 */
export function htmlDasEquipes(
  evento: EventoDoPdf,
  equipes: EquipeDoPdf[],
): string {
  const cores = coresDasEquipes(evento.colors);
  const dias = diasDoEvento(evento.startDate, evento.endDate);

  const secoes = equipes
    .map(({ name, users }, indice) => {
      const cor = cores[indice % cores.length];
      const estilo = `--aba:${cor.aba};--na-aba:${cor.naAba};--icone:${cor.icone};--fundo:${cor.fundo};--borda:${cor.borda};--sem-foto:${cor.semFoto}`;
      const aba = `<div class="aba"><b>${escapeHtml(name)}</b><span>${contar(
        users.length,
        'pessoa',
        'pessoas',
      )}</span></div>`;

      if (!users.length) {
        return `<section class="vazia" style="${estilo}">${aba}<p>Ninguém nesta equipe ainda.</p><div class="risco"></div></section>`;
      }

      const linhas: string[] = [];
      for (let i = 0; i < users.length; i += POR_LINHA) {
        linhas.push(
          `<tr><td class="linha"><div class="grade">${users
            .slice(i, i + POR_LINHA)
            .map((pessoa) => htmlDoCartao(pessoa, dias))
            .join('')}</div></td></tr>`,
        );
      }
      return `
        <table style="${estilo}">
          <thead><tr><th>${aba}<div class="risco"></div></th></tr></thead>
          <tfoot><tr><td><div class="pe"></div></td></tr></tfoot>
          <tbody>${linhas.join('')}</tbody>
        </table>`;
    })
    .join('');

  return documentoPurim(
    `
    /* as margens deixam livres a faixa e a marca da moldura, que vão por baixo */
    @page {
      size: 297mm 210mm; margin: 19mm 10mm 11mm;
      @bottom-right {
        content: "Página " counter(page) " de " counter(pages);
        font: 400 8pt ${FONTE}; color: #564e60; vertical-align: middle;
      }
    }
    table { width: 277mm; border-collapse: separate; border-spacing: 0; margin: 0 0 2.5mm; }
    td, th { padding: 0; font-weight: 400; text-align: left; }
    tr { break-inside: avoid; }
    thead th { height: 9mm; vertical-align: bottom; }

    .aba {
      display: inline-flex; align-items: center; gap: 2.5mm;
      height: 8.3mm; max-width: 200mm; padding: 0 4.5mm;
      border-radius: 2.6mm 2.6mm 0 0; vertical-align: bottom;
      background: var(--aba); color: var(--na-aba);
    }
    .aba b { font-size: 13pt; font-weight: 600; line-height: 1.1; }
    .aba span { font-size: 9pt; white-space: nowrap; }
    .risco { height: 1mm; background: var(--aba); border-radius: 0 1mm 0 0; }
    .linha { background: var(--fundo); padding: 2mm 2.5mm 0; }
    .pe { height: 2.2mm; background: var(--fundo); border-radius: 0 0 2.6mm 2.6mm; }

    .vazia { position: relative; break-inside: avoid; height: 9.8mm; margin: 0 0 2.5mm; padding-top: .5mm; }
    .vazia .aba { display: flex; width: max-content; }
    .vazia p { position: absolute; right: 2mm; top: 2.6mm; margin: 0; font-size: 9pt; color: #3d3547; }

    .grade { display: grid; grid-template-columns: repeat(${POR_LINHA}, minmax(0, 1fr)); gap: 2mm; }
    .cartao {
      display: grid; grid-template-columns: 15.5mm minmax(0, 1fr); gap: 2.5mm;
      min-height: 22.7mm; padding: 1.6mm 1.8mm;
      background: #fff; border: .25mm solid var(--borda); border-radius: 2.2mm;
    }
    .cartao.lider { border: .6mm solid var(--aba); padding: 1.25mm 1.45mm; }

    .foto { position: relative; width: 15.5mm; height: 19mm; }
    .foto > img, .foto > div {
      display: grid; place-items: center; width: 100%; height: 100%;
      border-radius: 1.6mm; object-fit: cover; background: var(--sem-foto);
      font-size: 13pt; font-weight: 600;
    }
    .selo {
      position: absolute; left: 50%; bottom: -.5mm; transform: translateX(-50%);
      display: flex; align-items: center; gap: .6mm;
      height: 4.2mm; padding: 0 1.9mm 0 1.5mm;
      border: .35mm solid #fff; border-radius: 2.1mm;
      background: var(--aba); color: var(--na-aba);
      font-size: 7pt; font-weight: 600; white-space: nowrap;
    }

    .dados { align-self: center; min-width: 0; overflow-wrap: anywhere; }
    .dados b { display: block; margin-bottom: .9mm; font-size: 9.5pt; font-weight: 600; line-height: 1.15; }
    .dados p {
      display: grid; grid-template-columns: 2.9mm minmax(0, 1fr); gap: 1.2mm;
      margin: .35mm 0 0; font-size: 7.6pt; line-height: 1.25; color: #3d3547;
    }
    .dados .comprido { font-size: 7pt; }
    .dados .no-evento { font-weight: 600; color: ${TINTA}; }
    .icone { width: 2.9mm; height: 2.9mm; margin-top: .15mm; color: var(--icone); }
    .selo .icone { width: 2.3mm; height: 2.3mm; margin: 0; color: inherit; }`,
    SIMBOLOS + secoes,
  );
}
