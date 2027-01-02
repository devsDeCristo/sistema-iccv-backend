import { CategoriasService } from './categorias.service';
import { GruposService } from './grupos.service';

const grupo = (dados: any) => ({
  description: null,
  active: true,
  _count: { categories: 0 },
  ...dados,
});
const GRUPOS = [
  grupo({ id: 'gerais', type: 'EXPENSE', name: 'Despesas gerais' }),
  grupo({
    id: 'cheio',
    type: 'EXPENSE',
    name: 'Ajustes',
    _count: { categories: 2 },
  }),
];

function montar() {
  const gravado: any = { criados: [], mudados: [], apagados: [] };
  const prisma: any = {
    treasuryGroup: {
      findMany: async () => GRUPOS,
      findFirst: async ({ where }: any) =>
        where.churchId === 'igreja'
          ? GRUPOS.find((g) => g.id === where.id) ?? null
          : null,
      create: async ({ data }: any) => grupo({ id: 'novo', ...data }),
      createMany: ({ data }: any) => gravado.criados.push(...data),
      update: (args: any) => gravado.mudados.push(args),
      delete: async ({ where }: any) => gravado.apagados.push(where.id),
    },
    treasuryCategory: {
      findMany: async () => [
        { id: 'd', type: 'INCOME', system: 'TITHE', name: 'Dízimo' },
        { id: 'o', type: 'INCOME', system: 'OFFERING', name: 'Oferta' },
      ],
      findFirst: async () => ({
        id: 'd',
        type: 'INCOME',
        system: 'TITHE',
        name: 'Dízimo',
      }),
    },
    $transaction: async (x: any[]) => x,
  };
  return { prisma, gravado, grupos: new GruposService(prisma) };
}

describe('grupos de categorias', () => {
  it('nome repetido é recusado sem olhar caixa; na outra ponta, pode', async () => {
    const { grupos } = montar();
    await expect(
      grupos.criar('igreja', { type: 'EXPENSE', name: 'DESPESAS  Gerais' }),
    ).rejects.toThrow(/já existe/);
    await expect(
      grupos.criar('igreja', { type: 'INCOME', name: 'Ajustes' }),
    ).resolves.toMatchObject({ name: 'Ajustes', categorias: 0 });
  });

  it('só o vazio se apaga, e só na igreja dele', async () => {
    const { grupos, gravado } = montar();
    await expect(grupos.remover('igreja', 'cheio')).rejects.toThrow(
      /2 categorias/,
    );
    await expect(grupos.remover('outra', 'gerais')).rejects.toThrow(
      /não encontrado/,
    );
    await grupos.remover('igreja', 'gerais');
    expect(gravado.apagados).toEqual(['gerais']);
  });

  it('o CSV cria os novos e muda só o que traz', async () => {
    const { grupos, gravado } = montar();
    const csv =
      'nome;tipo;descricao;ativo\n' +
      'Ajustes;Entrada;Erros de operação;sim\n' +
      'Ajustes;Saída;;sim\n' +
      'Despesas gerais;Saída;Contas da casa;não';
    const previa = await grupos.importar('igreja', csv, false);
    expect(previa).toMatchObject({
      novas: [{ type: 'INCOME', name: 'Ajustes' }],
      atualizadas: 1,
      iguais: 1,
      problemas: [],
    });
    expect(gravado.criados).toEqual([]);
    await grupos.importar('igreja', csv, true);
    expect(gravado.criados).toHaveLength(1);
    expect(gravado.mudados[0]).toMatchObject({
      where: { id: 'gerais' },
      data: { description: 'Contas da casa', active: false },
    });
  });
});

describe('a categoria e o grupo', () => {
  it('o grupo precisa ser do mesmo tipo e desta igreja', async () => {
    const categorias = new CategoriasService(montar().prisma);
    const nova = { type: 'INCOME' as const, name: 'Rifa', groupId: 'gerais' };
    await expect(categorias.criar('igreja', nova)).rejects.toThrow(
      /é de saída/,
    );
    await expect(categorias.criar('outra', nova)).rejects.toThrow(
      /não encontrado/,
    );
  });

  it('dízimo e oferta não saem das receitas', async () => {
    const categorias = new CategoriasService(montar().prisma);
    await expect(
      categorias.atualizar('igreja', 'd', { inTotals: false }),
    ).rejects.toThrow(/sempre contam/);
  });
});
