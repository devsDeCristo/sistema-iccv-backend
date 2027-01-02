import { CategoriasService } from './categorias.service';
import { LancamentosService } from './lancamentos.service';

const DO_BANCO = {
  id: 'l1',
  churchId: 'igreja',
  type: 'INCOME',
  category: 'TITHE',
  amount: 150,
  date: new Date('2026-12-05T00:00:00.000Z'),
  method: 'PIX',
  source: 'BANK_FILE',
  categoryId: null,
  time: null as string | null,
  timeSource: null as string | null,
  bankAccountId: 'conta-1',
  needsConfirmation: true,
};

const CATEGORIAS = [
  { id: 'dizimo', type: 'INCOME', system: 'TITHE', name: 'Dízimo' },
  { id: 'oferta', type: 'INCOME', system: 'OFFERING', name: 'Oferta' },
  {
    id: 'luz',
    type: 'EXPENSE',
    system: null,
    name: 'Energia',
    description: 'Conta de luz do templo',
  },
  { id: 'evento', type: 'INCOME', system: null, name: 'Festa' },
];

function montar(lancamento: any = DO_BANCO) {
  const update = jest.fn(async ({ data }: any) => ({
    ...lancamento,
    ...data,
    user: null,
    reconciledBy: null,
  }));
  const prisma: any = {
    treasuryCategory: {
      findFirst: async ({ where }: any) =>
        CATEGORIAS.find((c) => c.id === where.id) ?? null,
    },
    bankAccount: {
      findFirst: async ({ where }: any) =>
        where.id === 'caixa' ? { id: 'caixa', kind: 'CASH' } : null,
      findMany: async () => [{ id: 'caixa' }],
    },
    financialEntry: {
      findFirst: async () => lancamento,
      update,
      create: jest.fn(async ({ data }: any) => ({
        ...data,
        user: null,
        reconciledBy: null,
      })),
      delete: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 2 })),
    },
  };
  return {
    servico: new LancamentosService(
      prisma,
      {} as any,
      new CategoriasService(prisma),
    ),
    update,
    prisma,
  };
}

describe('lançamento que veio do banco', () => {
  it.each([
    [{ date: '2026-12-06' }],
    [{ amount: 151 }],
    [{ type: 'EXPENSE' }],
    [{ method: 'CASH' }],
    [{ bankAccountId: null }],
  ])('não muda %j', async (dto: any) => {
    const { servico, update } = montar();
    await expect(servico.atualizar('igreja', 'l1', dto)).rejects.toThrow(
      /importado do banco/,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('não se apaga', async () => {
    const { servico, prisma } = montar();
    await expect(servico.remover('igreja', 'l1')).rejects.toThrow();
    expect(prisma.financialEntry.delete).not.toHaveBeenCalled();
  });

  it('a hora que falta se digita, e fica marcada como digitada', async () => {
    const { servico, update } = montar();
    await servico.atualizar('igreja', 'l1', { time: '17:57' }, 'tesoureira');
    expect(update.mock.calls[0][0].data).toMatchObject({
      time: '17:57',
      timeSource: 'MANUAL',
      timeSetById: 'tesoureira',
    });
  });

  it('a hora que o banco mandou não muda nem se apaga', async () => {
    const { servico } = montar({
      ...DO_BANCO,
      time: '10:00',
      timeSource: 'BANK',
    });
    for (const time of ['10:01', null]) {
      await expect(servico.atualizar('igreja', 'l1', { time })).rejects.toThrow(
        /veio do banco/,
      );
    }
    // a tela manda o formulário inteiro: a mesma hora não é mudança
    await servico.atualizar('igreja', 'l1', { time: '10:00' });
  });
});

describe('dízimo sugerido', () => {
  it('salvar com a mesma categoria não confirma; trocar, sim', async () => {
    const { servico, update } = montar();
    await servico.atualizar('igreja', 'l1', { categoryId: 'dizimo' });
    expect(update.mock.calls[0][0].data).not.toHaveProperty(
      'needsConfirmation',
    );
    await servico.atualizar('igreja', 'l1', { categoryId: 'oferta' }, 'eu');
    expect(update.mock.calls[1][0].data).toMatchObject({
      category: 'OFFERING',
      needsConfirmation: false,
      classifiedById: 'eu',
    });
  });

  it('o botão confirma só desta igreja e só o que espera', async () => {
    const { servico, prisma } = montar();
    await servico.confirmarDizimos('igreja', ['l1', 'l2'], 'eu');
    expect(prisma.financialEntry.updateMany.mock.calls[0][0]).toMatchObject({
      where: {
        churchId: 'igreja',
        category: 'TITHE',
        needsConfirmation: true,
        id: { in: ['l1', 'l2'] },
      },
      data: { needsConfirmation: false, classifiedById: 'eu' },
    });
  });
});

describe('categoria', () => {
  it('a da igreja fica por id, e a do sistema pelo que ela é', async () => {
    const { servico, update } = montar();
    await servico.atualizar('igreja', 'l1', { categoryId: 'evento' });
    expect(update.mock.calls[0][0].data).toMatchObject({
      category: 'OTHER_INCOME',
      categoryId: 'evento',
    });
    await servico.atualizar('igreja', 'l1', { categoryId: 'oferta' });
    expect(update.mock.calls[1][0].data).toMatchObject({
      category: 'OFFERING',
      categoryId: null,
    });
  });

  it('de saída não serve numa entrada', async () => {
    const { servico } = montar();
    await expect(
      servico.atualizar('igreja', 'l1', { categoryId: 'luz' }),
    ).rejects.toThrow(/é de saída/);
  });

  it('a descrição digitada no do banco não apaga o texto do extrato', async () => {
    const { servico, update } = montar();
    await servico.atualizar('igreja', 'l1', { description: ' Ajuda ' });
    expect(update.mock.calls[0][0].data.customDescription).toBe('Ajuda');
    expect(update.mock.calls[0][0].data).not.toHaveProperty('description');
  });
});

describe('dinheiro em espécie', () => {
  const novo = {
    type: 'EXPENSE',
    amount: 10,
    date: '2026-12-05',
    categoryId: 'luz',
  } as any;

  it('vai para o caixa e não fica pendente; sem descrição, vale a da categoria', async () => {
    const { servico, prisma } = montar();
    const criado = await servico.criar('igreja', { ...novo, method: 'CASH' });
    expect(prisma.financialEntry.create.mock.calls[0][0].data).toMatchObject({
      bankAccountId: 'caixa',
      description: 'Conta de luz do templo',
      notInBankAt: expect.any(Date),
    });
    expect(criado.situacao).toBe('ESPECIE');
  });

  it('no caixa, a forma é dinheiro mesmo que digam outra', async () => {
    const { servico, prisma } = montar();
    await servico.criar('igreja', {
      ...novo,
      method: 'PIX',
      bankAccountId: 'caixa',
    });
    expect(prisma.financialEntry.create.mock.calls[0][0].data.method).toBe(
      'CASH',
    );
  });

  it('cartão lançado à mão espera o extrato', async () => {
    const { servico } = montar();
    const criado = await servico.criar('igreja', { ...novo, method: 'CARD' });
    expect(criado.situacao).toBe('PENDENTE');
  });
});
