import { CategoriasService } from './categorias.service';
import { lerCsvDeCategorias } from './categorias-csv';

const CSV = [
  'nome;tipo;grupo;conta_do_balanco;ativa;entra_na_base_do_caeb;administrativa;entra_no_balanco;cor;lancamentos_em_2026',
  'Dízimos;Entrada;Receitas ordinárias;Dízimos;sim;sim;sim;sim;#D9D2E9;9',
  'Energia Elétrica;Saída;Despesas gerais;Energia Elétrica;sim;não;sim;sim;#9fc5e8;3',
  'Depósito bancário (entrada);Entrada;Bancos;;sim;não;sim;não;;1',
].join('\n');

describe('lerCsvDeCategorias', () => {
  it('lê o formato da planilha, e coluna desconhecida não atrapalha', () => {
    const { categorias, problemas } = lerCsvDeCategorias('\uFEFF' + CSV);
    expect(problemas).toEqual([]);
    expect(categorias).toHaveLength(3);
    expect(categorias[1]).toEqual({
      linha: 3,
      type: 'EXPENSE',
      name: 'Energia Elétrica',
      group: 'Despesas gerais',
      reportLine: 'Energia Elétrica',
      color: '#9FC5E8',
      active: true,
      inTotals: true,
      inRemittanceBase: false,
    });
    expect(categorias[2]).toMatchObject({ inTotals: false });
    expect(categorias[2]).not.toHaveProperty('reportLine');
  });

  it('"administrativa" é o nome antigo de "conta nos totais"', () => {
    const { categorias } = lerCsvDeCategorias(
      'nome;tipo;administrativa;conta_nos_totais\nA;Saída;não;sim\nB;Saída;sim;\nC;Saída;;não\nD;Saída;;',
    );
    expect(categorias.map((c) => c.inTotals)).toEqual([
      false,
      true,
      false,
      undefined,
    ]);
  });

  it('basta nome e tipo, com vírgula também', () => {
    const { categorias } = lerCsvDeCategorias(
      'Tipo,Nome,Descrição\nDespesa,Gás,"Botijão, cozinha"',
    );
    expect(categorias).toEqual([
      {
        linha: 2,
        type: 'EXPENSE',
        name: 'Gás',
        description: 'Botijão, cozinha',
      },
    ]);
  });

  it('a linha com problema fica de fora e diz por quê', () => {
    const { categorias, problemas } = lerCsvDeCategorias(
      'nome;tipo;cor\nGás;Saída;\ngas;saida;\n;Saída;\nLuz;talvez;\nÁgua;Saída;azul',
    );
    expect(categorias).toHaveLength(1);
    expect(problemas.map((p) => [p.linha, p.motivo])).toEqual([
      [3, 'Repetida no arquivo'],
      [4, 'Sem nome'],
      [5, 'O tipo precisa ser Entrada ou Saída'],
      [6, 'A cor precisa ser como #9FC5E8'],
    ]);
  });

  it('sem as colunas obrigatórias, recusa', () =>
    expect(() => lerCsvDeCategorias('a;b\n1;2')).toThrow(/"nome" e "tipo"/));
});

describe('importar', () => {
  it('"Dízimos" é o dízimo do sistema, e não uma segunda categoria', async () => {
    const gravado: any = { criadas: [], mudadas: [], grupos: [] };
    const prisma: any = {
      treasuryCategory: {
        findMany: async () => [
          { id: 'd', type: 'INCOME', system: 'TITHE', name: 'Dízimo' },
          { id: 'o', type: 'INCOME', system: 'OFFERING', name: 'Oferta' },
        ],
        createMany: ({ data }: any) => gravado.criadas.push(...data),
        update: (args: any) => gravado.mudadas.push(args),
      },
      treasuryGroup: {
        // com outra caixa: é o mesmo grupo, e não um segundo
        findMany: async () => [
          { id: 'g', type: 'EXPENSE', name: 'DESPESAS GERAIS' },
        ],
        createMany: ({ data }: any) => gravado.grupos.push(...data),
      },
      $transaction: async (x: any[]) => x,
    };
    const r = await new CategoriasService(prisma).importar('i', CSV, true);
    expect(r).toMatchObject({ atualizadas: 1, problemas: [] });
    expect(gravado.criadas.map((c: any) => c.name)).toEqual([
      'Energia Elétrica',
      'Depósito bancário (entrada)',
    ]);
    expect(gravado.mudadas[0]).toMatchObject({
      where: { id: 'd' },
      data: { name: 'Dízimos', inRemittanceBase: true },
    });
    // o dízimo não sai das receitas por arquivo
    expect(gravado.mudadas[0].data).not.toHaveProperty('inTotals');

    expect(r.gruposNovos).toEqual([
      { type: 'INCOME', name: 'Receitas ordinárias' },
      { type: 'INCOME', name: 'Bancos' },
    ]);
    expect(gravado.criadas[0].groupId).toBe('g');
    expect(gravado.criadas[1].groupId).toBe(gravado.grupos[1].id);
    expect(gravado.criadas[0]).not.toHaveProperty('group');
  });

  const comCadastro = (existentes: any[], outros: any = {}) => {
    const gravado: any = { criadas: [], mudadas: [] };
    const prisma: any = {
      treasuryCategory: {
        findMany: async () => [
          { id: 'd', type: 'INCOME', system: 'TITHE', name: 'Dízimo' },
          { id: 'o', type: 'INCOME', system: 'OFFERING', name: 'Oferta' },
          ...existentes,
        ],
        createMany: ({ data }: any) => gravado.criadas.push(...data),
        update: (args: any) => gravado.mudadas.push(args),
        ...outros,
      },
      treasuryGroup: { findMany: async () => [], createMany: () => null },
      $transaction: async (x: any[]) => x,
    };
    return { gravado, servico: new CategoriasService(prisma) };
  };

  it('"desconta_de" acha a despesa do cadastro ou do próprio arquivo', async () => {
    const { gravado, servico } = comCadastro([
      { id: 'luz', type: 'EXPENSE', name: 'Energia Elétrica' },
      { id: 'pl', type: 'INCOME', name: 'Oferta da luz' },
    ]);
    const r = await servico.importar(
      'i',
      [
        'nome;tipo;desconta_de',
        'Oferta da luz;Entrada;energia eletrica',
        'Oferta de missão;Entrada;Repasse de missão',
        'Repasse de missão;Saída;',
        'Oferta perdida;Entrada;Não existe',
        'Gás;Saída;Energia Elétrica',
        'Ofertas;Entrada;Energia Elétrica',
      ].join('\n'),
      true,
    );
    expect(gravado.mudadas).toMatchObject([
      { where: { id: 'pl' }, data: { deductsFromId: 'luz' } },
    ]);
    const [oferta, repasse] = gravado.criadas;
    expect(gravado.criadas).toHaveLength(2);
    expect(oferta.deductsFromId).toBe(repasse.id);
    expect(oferta).not.toHaveProperty('deductsFrom');
    expect(r.problemas.map((p) => p.linha)).toEqual([5, 6, 7]);
  });

  it('só entrada da igreja desconta, e só de despesa dela', async () => {
    const criar = (type: any, despesa: any) =>
      comCadastro([], {
        findFirst: async () => despesa,
        create: async ({ data }: any) => data,
      }).servico.criar('i', { type, name: 'X', deductsFromId: 'luz' } as any);
    await expect(criar('INCOME', { id: 'luz' })).resolves.toMatchObject({
      deductsFromId: 'luz',
    });
    await expect(criar('INCOME', null)).rejects.toThrow('não encontrada');
    await expect(criar('EXPENSE', { id: 'luz' })).rejects.toThrow('Só cat');
  });
});
