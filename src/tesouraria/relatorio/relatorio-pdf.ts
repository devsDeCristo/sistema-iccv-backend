import { escapeHtml } from 'src/pdf/escape-html';
import { PAPEL, ROXO, TINTA, documentoPurim, marcaPurim } from 'src/pdf/purim';
import { A_CLASSIFICAR, LinhaDoRelatorio, MESES, Relatorio } from './relatorio';

/** O par da tela: passa no validador de daltonismo, e o valor vai escrito */
const VERDE = '#3cb043';
const VERMELHO = '#c81e28';
const APAGADO = '#6a6178';
const LINHA = '#e6dfd0';

const reais = (v: number) =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
/** Nas tabelas de muitos meses, sem o "R$" e sem centavos */
const curto = (v: number) => (v ? Math.round(v).toLocaleString('pt-BR') : '–');
const porcento = (v: number) =>
  `${v.toLocaleString('pt-BR', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}%`;
const mesCurto = (m: number) => MESES[m - 1].slice(0, 3);

/**
 * O que cabe de tabela numa página, em pixels: o total precisa ficar acima do
 * rodapé. `normal` é a de poucos meses; `estreita`, a de muitos.
 */
const ESPACO_DA_TABELA = 470;
const ALTURA = {
  normal: { linha: 33, grupo: 39, total: 42 },
  estreita: { linha: 27, grupo: 33, total: 34 },
};

const ESTILO = `
  @page { size: 1280px 720px; margin: 0; }
  .pagina {
    width: 1280px; height: 720px; padding: 52px 64px 44px;
    display: flex; flex-direction: column; background: ${PAPEL};
    page-break-after: always; overflow: hidden;
  }
  .pagina:last-child { page-break-after: auto; }
  h1, h2, p { margin: 0; }
  h2 { font-size: 34px; font-weight: 600; letter-spacing: -.01em; }
  .sub { margin-top: 4px; font-size: 18px; color: ${APAGADO}; }
  .corpo { flex: 1; min-height: 0; margin-top: 28px; }
  .rodape {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 14px; color: ${APAGADO};
  }
  .rodape .purim { width: 72px; }
  .capa { background: ${TINTA}; color: #f5f0e7; justify-content: space-between; }
  .capa .purim { width: 150px; }
  .capa h1 { font-size: 76px; font-weight: 600; line-height: 1.05; letter-spacing: -.02em; }
  .capa .igreja { font-size: 26px; margin-bottom: 20px; opacity: .85; }
  .capa .periodo { font-size: 36px; margin-top: 18px; color: #f0b44c; }
  .numeros { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }
  .numero { border-top: 4px solid var(--cor); padding-top: 16px; }
  .numero span { font-size: 19px; color: ${APAGADO}; }
  .numero b { display: block; margin: 4px 0; font-size: 44px; font-weight: 600; white-space: nowrap; }
  .numero small { font-size: 17px; color: ${APAGADO}; }
  .notas { margin-top: 40px; display: grid; gap: 12px; font-size: 19px; line-height: 1.45; }
  .notas p { padding-left: 16px; border-left: 3px solid ${LINHA}; }
  table { width: 100%; border-collapse: collapse; font-size: 17px; font-variant-numeric: tabular-nums; }
  th { padding: 0 8px 8px; text-align: right; font-weight: 600; font-size: 15px; color: ${APAGADO}; }
  td { padding: 5px 8px; text-align: right; border-top: 1px solid ${LINHA}; white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; padding-left: 0; }
  td:first-child { white-space: normal; }
  .grupo td { padding-top: 10px; border-top: 0; font-weight: 600; color: ${ROXO}; }
  .total td { border-top: 2px solid ${TINTA}; font-weight: 600; padding-top: 9px; }
  .estreita { font-size: 13px; }
  .estreita th { font-size: 12px; }
  .estreita td, .estreita th { padding-left: 4px; padding-right: 4px; }
  .barra { width: 260px; }
  .barra i { display: block; height: 10px; border-radius: 0 4px 4px 0; background: var(--cor); min-width: 2px; }
  .legenda { display: flex; gap: 24px; font-size: 16px; margin-bottom: 8px; }
  .legenda i { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 8px; }
  svg text { font-family: inherit; fill: ${TINTA}; }
`;

const pagina = (
  titulo: string,
  sub: string,
  corpo: string,
  rodape: string,
) => `<section class="pagina">
  <h2>${escapeHtml(titulo)}</h2><p class="sub">${escapeHtml(sub)}</p>
  <div class="corpo">${corpo}</div>
  <div class="rodape"><span>${escapeHtml(rodape)}</span>${marcaPurim()}</div>
</section>`;

/**
 * O relatório em páginas 16:9, para projetar na reunião ou mandar por
 * mensagem. Não leva nome de ninguém: a lista dos lançamentos fica na planilha.
 */
export function htmlDoRelatorio(r: Relatorio, igreja: string): string {
  const rodape = `${igreja} · ${r.titulo}`;
  const paginas = [
    `<section class="pagina capa">
      ${marcaPurim(true)}
      <div><p class="igreja">${escapeHtml(igreja)}</p>
        <h1>Relatório financeiro</h1>
        <p class="periodo">${escapeHtml(r.titulo)}</p></div>
      <p style="font-size:18px;opacity:.7">${
        r.comResumo && r.meses.length < 12
          ? `Com o resumo de ${r.ano} até ${MESES[r.ate - 1].toLowerCase()}`
          : 'Tesouraria administrativa'
      }</p>
    </section>`,
    pagina('Resumo', r.titulo, resumo(r), rodape),
    ...tabelas(r, 'Receitas', r.receitas, r.totais.receitas, VERDE, rodape),
    ...tabelas(r, 'Despesas', r.despesas, r.totais.despesas, VERMELHO, rodape),
  ];
  if (r.evolucao.length > 1) {
    const doAno =
      r.comResumo && r.de > 1
        ? `De janeiro a ${MESES[r.ate - 1].toLowerCase()} de ${r.ano}`
        : r.titulo;
    paginas.push(
      pagina('Receitas e despesas, mês a mês', doAno, colunas(r), rodape),
      pagina(
        'Dízimos, ofertas e outras receitas',
        doAno,
        receitasPorMes(r),
        rodape,
      ),
    );
  }
  if (r.contas.length) {
    paginas.push(
      pagina('Saldo das contas', `No fim do período`, contas(r), rodape),
    );
  }
  // começando em janeiro, o acumulado é o próprio resumo da segunda página
  if (r.acumulado && r.de > 1) {
    paginas.push(
      pagina(
        `Acumulado de ${r.ano}`,
        r.ate === 12
          ? 'O ano inteiro'
          : `De janeiro a ${MESES[r.ate - 1].toLowerCase()}`,
        numeros(r.acumulado),
        rodape,
      ),
    );
  }
  return documentoPurim(ESTILO, paginas.join(''));
}

function numeros(
  t: { receitas: number; despesas: number; resultado: number },
  apoio: (campo: 'receitas' | 'despesas' | 'resultado') => string = () => '',
) {
  const um = (
    rotulo: string,
    campo: 'receitas' | 'despesas' | 'resultado',
    cor: string,
  ) => `<div class="numero" style="--cor:${cor}"><span>${rotulo}</span>
    <b>${reais(t[campo])}</b><small>${apoio(campo)}</small></div>`;
  return `<div class="numeros">
    ${um('Receitas', 'receitas', VERDE)}
    ${um('Despesas', 'despesas', VERMELHO)}
    ${um(
      t.resultado < 0 ? 'Resultado (negativo)' : 'Resultado',
      'resultado',
      ROXO,
    )}
  </div>`;
}

function resumo(r: Relatorio) {
  const antes = r.anterior;
  const notas = [
    r.aClassificar.quantidade &&
      `${r.aClassificar.quantidade} ${
        r.aClassificar.quantidade === 1
          ? 'lançamento ainda'
          : 'lançamentos ainda'
      } sem categoria confirmada: ${reais(
        r.aClassificar.entradas,
      )} de entradas e ${reais(
        r.aClassificar.saidas,
      )} de saídas. Estão nos totais, na linha “${A_CLASSIFICAR}”.`,
    r.descontos.length &&
      `${reais(
        r.descontos.reduce((t, d) => t + Math.round(d.valor * 100), 0) / 100,
      )} de ofertas destinadas já estão descontados das despesas que elas pagam, e por isso não aparecem nas receitas.`,
    r.foraDoResultado.length &&
      `Fora dos totais, por não serem receita nem despesa: ${r.foraDoResultado
        .map(
          (f) =>
            `${escapeHtml(f.grupo)} (${reais(f.entradas)} de entrada e ${reais(
              f.saidas,
            )} de saída)`,
        )
        .join('; ')}.`,
  ].filter((n): n is string => !!n);
  return `${numeros(r.totais, (campo) =>
    antes
      ? `${escapeHtml(antes.titulo)}: ${reais(antes[campo])}`
      : 'Sem período anterior para comparar',
  )}${
    notas.length
      ? `<div class="notas">${notas.map((n) => `<p>${n}</p>`).join('')}</div>`
      : ''
  }`;
}

/** As linhas em páginas: nunca some nenhuma, e a soma fecha com o total */
function tabelas(
  r: Relatorio,
  titulo: string,
  linhas: LinhaDoRelatorio[],
  total: number,
  cor: string,
  rodape: string,
): string[] {
  if (!linhas.length) {
    return [pagina(titulo, r.titulo, '<p>Nada no período.</p>', rodape)];
  }
  const variosMeses = r.meses.length > 1;
  const maior = Math.max(1, ...linhas.map((l) => l.total));
  const cabecalho = `<tr><th>Categoria</th>${
    variosMeses
      ? r.meses.map((m) => `<th>${mesCurto(m)}</th>`).join('')
      : '<th class="barra"></th>'
  }<th>Total</th><th>%</th></tr>`;

  const umaLinha = (l: LinhaDoRelatorio) => `<tr><td>${escapeHtml(
    l.nome,
  )}</td>${
    variosMeses
      ? l.porMes.map((v) => `<td>${curto(v)}</td>`).join('')
      : `<td class="barra"><i style="width:${
          // a oferta pode passar da despesa que ela paga
          (Math.max(0, l.total) / maior) * 100
        }%"></i></td>`
  }<td>${
    variosMeses && r.meses.length > 6 ? curto(l.total) : reais(l.total)
  }</td>
    <td>${porcento(l.percentual)}</td></tr>`;

  const folhas: string[][] = [[]];
  const altura = ALTURA[r.meses.length > 6 ? 'estreita' : 'normal'];
  let ocupado = 0;
  let grupo: string | null = null;
  for (const l of linhas) {
    const abreGrupo = l.grupo !== '' && l.grupo !== grupo;
    // o título do grupo não fica sozinho no pé da página
    const precisa =
      altura.linha +
      (abreGrupo ? altura.grupo : 0) +
      (l === linhas[linhas.length - 1] ? altura.total : 0);
    if (ocupado && ocupado + precisa > ESPACO_DA_TABELA) {
      folhas.push([]);
      ocupado = 0;
    }
    if (l.grupo !== '' && (abreGrupo || !ocupado)) {
      folhas[folhas.length - 1].push(
        `<tr class="grupo"><td colspan="20">${escapeHtml(l.grupo)}${
          abreGrupo ? '' : ' (continuação)'
        }</td></tr>`,
      );
      ocupado += altura.grupo;
    }
    grupo = l.grupo;
    folhas[folhas.length - 1].push(umaLinha(l));
    ocupado += altura.linha;
  }
  const somaDoMes = (i: number) =>
    linhas.reduce((t, l) => t + Math.round(l.porMes[i] * 100), 0) / 100;
  const pe = `<tr class="total"><td>Total</td>${
    variosMeses
      ? r.meses.map((_, i) => `<td>${curto(somaDoMes(i))}</td>`).join('')
      : '<td></td>'
  }<td>${
    variosMeses && r.meses.length > 6 ? curto(total) : reais(total)
  }</td><td>100%</td></tr>`;

  return folhas.map((linhasDaFolha, i) =>
    pagina(
      titulo,
      `${r.titulo}${variosMeses ? ' · valores dos meses sem centavos' : ''}${
        folhas.length > 1 ? ` · ${i + 1} de ${folhas.length}` : ''
      }`,
      `<table style="--cor:${cor}" class="${
        r.meses.length > 6 ? 'estreita' : ''
      }">${cabecalho}${linhasDaFolha.join('')}${
        i === folhas.length - 1 ? pe : ''
      }</table>`,
      rodape,
    ),
  );
}

const legenda = (itens: [string, string][]) =>
  `<div class="legenda">${itens
    .map(
      ([nome, cor]) => `<span><i style="background:${cor}"></i>${nome}</span>`,
    )
    .join('')}</div>`;

/** Receitas e despesas lado a lado, com o valor em cima de cada coluna */
function colunas(r: Relatorio) {
  const L = 1152;
  // com muitos meses os valores não cabem em cima das colunas: vão embaixo
  const juntas = r.evolucao.length > 8;
  const base = juntas ? 310 : 400;
  const altura = base - 60;
  const passo = L / r.evolucao.length;
  const largura = Math.min(44, passo / 2 - 8);
  const maior = Math.max(
    1,
    ...r.evolucao.flatMap((e) => [e.receitas, e.despesas]),
  );
  const coluna = (x: number, v: number, cor: string, opaco: boolean) => {
    const h = (Math.max(0, v) / maior) * altura;
    const y = base - h;
    const raio = Math.min(4, h);
    return `<path d="M${x} ${base}V${y + raio}Q${x} ${y} ${x + raio} ${y}H${
      x + largura - raio
    }Q${x + largura} ${y} ${x + largura} ${
      y + raio
    }V${base}Z" fill="${cor}" opacity="${opaco ? 1 : 0.45}"/>
    ${
      juntas
        ? ''
        : `<text x="${x + largura / 2}" y="${
            y - 7
          }" font-size="15" text-anchor="middle">${curto(v)}</text>`
    }`;
  };
  const desenho = r.evolucao
    .map((e, i) => {
      const meio = passo * i + passo / 2;
      return `${coluna(
        meio - largura - 1,
        e.receitas,
        VERDE,
        e.noPeriodo,
      )}${coluna(
        meio + 1,
        e.despesas,
        VERMELHO,
        e.noPeriodo,
      )}<text x="${meio}" y="${
        base + 24
      }" font-size="16" text-anchor="middle" font-weight="${
        e.noPeriodo ? 600 : 400
      }">${mesCurto(e.mes)}</text>`;
    })
    .join('');
  return `${legenda([
    ['Receitas', VERDE],
    ['Despesas', VERMELHO],
  ])}<svg viewBox="0 0 ${L} ${base + 36}" width="${L}">
    <line x1="0" x2="${L}" y1="${base}" y2="${base}" stroke="${LINHA}" stroke-width="2"/>${desenho}</svg>${
    juntas
      ? `<table class="estreita"><tr><th></th>${r.evolucao
          .map((e) => `<th>${mesCurto(e.mes)}</th>`)
          .join('')}</tr>${(
          [
            ['Receitas', 'receitas'],
            ['Despesas', 'despesas'],
          ] as const
        )
          .map(
            ([nome, campo]) =>
              `<tr><td>${nome}</td>${r.evolucao
                .map((e) => `<td>${curto(e[campo])}</td>`)
                .join('')}</tr>`,
          )
          .join('')}</table>`
      : ''
  }`;
}

function receitasPorMes(r: Relatorio) {
  const campos = [
    ['Dízimos', 'dizimos'],
    ['Ofertas', 'ofertas'],
    ['Outras receitas', 'outras'],
    ['Total', 'receitas'],
  ] as const;
  const soma = (campo: (typeof campos)[number][1]) =>
    r.evolucao.reduce((t, e) => t + Math.round(e[campo] * 100), 0) / 100;
  return `<table><tr><th>Mês</th>${campos
    .map(([nome]) => `<th>${nome}</th>`)
    .join('')}</tr>${r.evolucao
    .map(
      (e) =>
        `<tr${e.noPeriodo ? ' style="font-weight:600"' : ''}><td>${
          MESES[e.mes - 1]
        }</td>${campos
          .map(([, c]) => `<td>${reais(e[c])}</td>`)
          .join('')}</tr>`,
    )
    .join('')}<tr class="total"><td>Total</td>${campos
    .map(([, c]) => `<td>${reais(soma(c))}</td>`)
    .join('')}</tr></table>`;
}

function contas(r: Relatorio) {
  const soma = (campo: 'inicial' | 'variacao' | 'final') =>
    r.contas.reduce((t, c) => t + Math.round(c[campo] * 100), 0) / 100;
  const linha = (nome: string, v: [number, number, number]) =>
    `<td>${escapeHtml(nome)}</td>${v
      .map((x) => `<td>${reais(x)}</td>`)
      .join('')}`;
  return `<table><tr><th>Conta</th><th>Antes do período</th><th>Movimento</th><th>No fim</th></tr>${r.contas
    .map((c) => `<tr>${linha(c.nome, [c.inicial, c.variacao, c.final])}</tr>`)
    .join('')}<tr class="total">${linha('Total', [
    soma('inicial'),
    soma('variacao'),
    soma('final'),
  ])}</tr></table>
  <p class="sub" style="margin-top:20px">O saldo é de tudo o que está em cada conta, inclusive o que não é da administração.</p>`;
}
