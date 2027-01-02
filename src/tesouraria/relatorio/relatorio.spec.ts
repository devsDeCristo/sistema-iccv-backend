import {
  LancamentoDoRelatorio,
  montarRelatorio,
  periodoAnterior,
  tituloDoPeriodo,
  ultimoDia,
} from './relatorio';
import { htmlDoRelatorio } from './relatorio-pdf';

const categoria = (dados: any) => ({
  system: null,
  group: null,
  reportLine: null,
  inTotals: true,
  ...dados,
});
const CATEGORIAS: any[] = [
  categoria({
    id: 'd',
    name: 'Dízimo',
    system: 'TITHE',
    group: { name: 'Ordinárias' },
  }),
  categoria({
    id: 'o',
    name: 'Oferta',
    system: 'OFFERING',
    group: { name: 'Ordinárias' },
  }),
  categoria({ id: 'luz', name: 'Luz', group: { name: 'Gerais' } }),
  categoria({ id: 'maes', name: 'Festa das mães', reportLine: 'Festas' }),
  categoria({ id: 'pais', name: 'Festa dos pais', reportLine: 'Festas' }),
  categoria({
    id: 'dep',
    name: 'Depósito',
    inTotals: false,
    group: { name: 'Bancos' },
  }),
  categoria({ id: 'alheio', name: 'Projeto', inTotals: false }),
  categoria({ id: 'pra-luz', name: 'Oferta da luz', deductsFromId: 'luz' }),
  categoria({
    id: 'pra-projeto',
    name: 'Oferta do projeto',
    deductsFromId: 'alheio',
  }),
];
const l = (
  dia: string,
  centavos: number,
  categoria: string | null,
  dados: Partial<LancamentoDoRelatorio> = {},
): LancamentoDoRelatorio => ({
  dia,
  centavos: Math.abs(centavos),
  type: centavos > 0 ? 'INCOME' : 'EXPENSE',
  category:
    categoria === 'd'
      ? 'TITHE'
      : categoria === 'o'
      ? 'OFFERING'
      : centavos > 0
      ? 'OTHER_INCOME'
      : 'OTHER_EXPENSE',
  categoryId: categoria && !'do'.includes(categoria) ? categoria : null,
  needsConfirmation: false,
  ...dados,
});
const montar = (
  lancamentos: LancamentoDoRelatorio[],
  dados: any = { de: 3, ate: 3 },
) =>
  montarRelatorio({
    ano: 2026,
    comResumo: false,
    categorias: CATEGORIAS,
    lancamentos,
    contas: [],
    ...dados,
  });

describe('período', () => {
  it.each([
    [3, 3, 'Março de 2026'],
    [4, 6, '2º trimestre de 2026'],
    [1, 12, 'Ano de 2026'],
    [2, 4, 'Fevereiro a abril de 2026'],
  ])('%i a %i', (de, ate, titulo) =>
    expect(tituloDoPeriodo(2026, de, ate)).toBe(titulo),
  );

  it('o anterior tem o mesmo tamanho e pode ser do ano passado', () => {
    expect(periodoAnterior(2026, 1, 3)).toEqual({
      de: '2025-10-01',
      ate: '2025-12-31',
      titulo: '4º trimestre de 2025',
    });
    expect(periodoAnterior(2026, 2, 3).titulo).toBe(
      'Dezembro de 2025 a janeiro de 2026',
    );
  });

  it('fevereiro termina no dia certo', () =>
    expect([ultimoDia(2026, 2), ultimoDia(2028, 2)]).toEqual([
      '2026-02-28',
      '2028-02-29',
    ]));
});

describe('montarRelatorio', () => {
  it('a soma das linhas é o total, ao centavo', () => {
    const r = montar([
      l('2026-03-01', 1010, 'd'),
      l('2026-03-02', 2020, 'o'),
      l('2026-03-31', 3030, null),
      l('2026-03-10', -1999, 'luz'),
    ]);
    expect(r.totais).toEqual({
      receitas: 60.6,
      despesas: 19.99,
      resultado: 40.61,
    });
    expect(r.receitas.map((x) => x.nome)).toEqual([
      'Oferta',
      'Dízimo',
      'A classificar',
    ]);
  });

  it('a oferta destinada diminui a despesa, e não soma nas receitas', () => {
    const r = montar(
      [
        l('2026-02-01', -5000, 'luz'),
        l('2026-02-02', 2000, 'pra-luz'),
        l('2026-03-01', 10000, 'o'),
        l('2026-03-10', -5000, 'luz'),
        l('2026-03-11', 1500, 'pra-luz'),
        l('2026-03-12', 700, 'pra-projeto'),
        l('2026-04-01', 900, 'pra-luz'),
      ],
      { de: 3, ate: 4 },
    );
    expect(r.totais).toEqual({ receitas: 100, despesas: 26, resultado: 74 });
    expect(r.receitas.map((x) => x.nome)).toEqual(['Oferta']);
    // em abril a oferta passou da despesa: fica negativo, e a soma fecha
    expect(r.despesas).toMatchObject([
      { grupo: 'Gerais', nome: 'Luz', porMes: [35, -9], total: 26 },
    ]);
    expect(r.descontos).toEqual([
      { nome: 'Oferta da luz', despesa: 'Luz', valor: 24 },
    ]);
    expect(r.anterior).toMatchObject({ receitas: 0, despesas: 30 });
    expect(r.evolucao.map((e) => [e.receitas, e.despesas])).toEqual([
      [100, 35],
      [0, -9],
    ]);
    // a despesa dela está fora dos totais: ela também fica
    expect(r.foraDoResultado).toEqual([
      { grupo: 'Outras', entradas: 7, saidas: 0 },
    ]);
    const html = htmlDoRelatorio(r, 'Igreja');
    expect(html).toContain('de ofertas destinadas');
    expect(html).not.toMatch(/width:-|NaN/);
  });

  it('dízimo sem confirmar não aparece como dízimo', () => {
    const r = montar([l('2026-03-01', 1000, 'd', { needsConfirmation: true })]);
    expect(r.receitas).toHaveLength(1);
    expect(r.receitas[0].nome).toBe('A classificar');
    expect(r.aClassificar).toEqual({ entradas: 10, saidas: 0, quantidade: 1 });
    expect(r.evolucao[0]).toMatchObject({ dizimos: 0, outras: 10 });
  });

  it('o que não conta nos totais fica fora, e aparece à parte por grupo', () => {
    const r = montar([
      l('2026-03-01', 5000, 'dep'),
      l('2026-03-01', -5000, 'dep'),
      l('2026-03-01', 700, 'alheio'),
    ]);
    expect(r.totais).toEqual({ receitas: 0, despesas: 0, resultado: 0 });
    expect(r.foraDoResultado).toEqual([
      { grupo: 'Bancos', entradas: 50, saidas: 50 },
      { grupo: 'Outras', entradas: 7, saidas: 0 },
    ]);
  });

  it('categorias da mesma linha do relatório somam juntas, mês a mês', () => {
    const r = montar(
      [l('2026-05-10', -100, 'maes'), l('2026-06-10', -200, 'pais')],
      { de: 4, ate: 6 },
    );
    expect(r.despesas).toEqual([
      {
        grupo: 'Outras',
        nome: 'Festas',
        porMes: [0, 1, 2],
        total: 3,
        percentual: 100,
      },
    ]);
  });

  it('a mesma linha soma junta mesmo com as categorias em grupos diferentes', () => {
    const r = montarRelatorio({
      ano: 2026,
      de: 3,
      ate: 3,
      comResumo: false,
      contas: [],
      categorias: [
        categoria({
          id: 'maes',
          name: 'Festa das mães',
          reportLine: 'Festas',
          group: { name: 'Destinadas' },
        }),
        categoria({
          id: 'festas',
          name: 'Festas',
          group: { name: 'Administrativas' },
        }),
      ],
      lancamentos: [
        l('2026-03-10', -100, 'maes'),
        l('2026-03-11', -200, 'festas'),
      ],
    });
    expect(r.despesas).toMatchObject([
      { grupo: 'Administrativas', nome: 'Festas', total: 3 },
    ]);
  });

  it('com resumo, o ano até o mês; sem, só o período', () => {
    const lancamentos = [
      l('2026-01-05', 1000, 'd'),
      l('2026-02-05', 2000, 'd'),
      l('2026-03-05', 4000, 'd'),
      l('2026-04-05', 8000, 'd'),
      l('2025-12-05', 9000, 'd'),
    ];
    const sem = montar(lancamentos);
    expect(sem.acumulado).toBeNull();
    expect(sem.evolucao.map((e) => e.mes)).toEqual([3]);
    expect(sem.anterior).toMatchObject({
      titulo: 'Fevereiro de 2026',
      receitas: 20,
    });

    const com = montar(lancamentos, { de: 3, ate: 3, comResumo: true });
    expect(com.acumulado).toMatchObject({ receitas: 70 });
    expect(com.evolucao.map((e) => [e.mes, e.noPeriodo])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });
});

describe('o PDF', () => {
  it('tem todas as linhas, mesmo em várias páginas, e escapa o nome', () => {
    const categorias = Array.from({ length: 60 }, (_, i) =>
      categoria({
        id: `c${i}`,
        name: `<Categoria ${i}>`,
        group: { name: `G${i % 7}` },
      }),
    );
    const html = htmlDoRelatorio(
      montar(
        categorias.map((c, i) => l('2026-03-01', -(i + 1), c.id)),
        { de: 3, ate: 3, categorias },
      ),
      'Igreja & Cia',
    );
    for (let i = 0; i < 60; i++) {
      expect(html).toContain(`&lt;Categoria ${i}&gt;`);
    }
    expect(html).toContain('Igreja &amp; Cia');
    expect(html.match(/class="total"/g)).toHaveLength(1);
  });
});
