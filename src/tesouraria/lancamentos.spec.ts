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
  time: null as string | null,
  timeSource: null as string | null,
  bankAccountId: 'conta-1',
  needsConfirmation: true,
};

function montar(lancamento: any = DO_BANCO) {
  const update = jest.fn(async ({ data }: any) => ({
    ...lancamento,
    ...data,
    user: null,
    reconciledBy: null,
  }));
  const prisma: any = {
    financialEntry: {
      findFirst: async () => lancamento,
      update,
      delete: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 2 })),
    },
  };
  return {
    servico: new LancamentosService(prisma, {} as any),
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
    await servico.atualizar('igreja', 'l1', { category: 'TITHE' });
    expect(update.mock.calls[0][0].data).not.toHaveProperty(
      'needsConfirmation',
    );
    await servico.atualizar('igreja', 'l1', { category: 'OFFERING' }, 'eu');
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
