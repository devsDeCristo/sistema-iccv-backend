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
  administrative: true,
  ...dados,
});
const CATEGORIAS: any[] = [
  categoria({ id: 'd', name: 'Dízimo', system: 'TITHE', group: 'Ordinárias' }),
  categoria({
    id: 'o',
    name: 'Oferta',
    system: 'OFFERING',
    group: 'Ordinárias',
  }),
  categoria({ id: 'luz', name: 'Luz', group: 'Gerais' }),
  categoria({ id: 'maes', name: 'Festa das mães', reportLine: 'Festas' }),
  categoria({ id: 'pais', name: 'Festa dos pais', reportLine: 'Festas' }),
  categoria({ id: 'dep', name: 'Depósito', inTotals: false }),
  categoria({ id: 'alheio', name: 'Projeto', administrative: false }),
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

  it('dízimo sem confirmar não aparece como dízimo', () => {
    const r = montar([l('2026-03-01', 1000, 'd', { needsConfirmation: true })]);
    expect(r.receitas).toHaveLength(1);
    expect(r.receitas[0].nome).toBe('A classificar');
    expect(r.aClassificar).toEqual({ entradas: 10, saidas: 0, quantidade: 1 });
    expect(r.evolucao[0]).toMatchObject({ dizimos: 0, outras: 10 });
  });

  it('transferência e dinheiro alheio ficam fora, e aparecem à parte', () => {
    const r = montar([
      l('2026-03-01', 5000, 'dep'),
      l('2026-03-01', -5000, 'dep'),
      l('2026-03-01', 700, 'alheio'),
    ]);
    expect(r.totais).toEqual({ receitas: 0, despesas: 0, resultado: 0 });
    expect(r.foraDoResultado).toEqual({
      transferencias: { entradas: 50, saidas: 50 },
      naoAdministrativas: { entradas: 7, saidas: 0 },
    });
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
      categoria({ id: `c${i}`, name: `<Categoria ${i}>`, group: `G${i % 7}` }),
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
