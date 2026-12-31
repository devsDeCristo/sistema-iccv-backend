import { EventService } from './event.service';

/** Edita um evento no banco dublado e devolve o `data` que seria gravado */
async function editar(dataNoBanco: object, dataDoCorpo: object) {
  let gravado: any;
  const prisma = {
    event: {
      findUnique: async () => ({
        id: 'ev',
        churchId: 'igreja',
        status: 'ACTIVE',
        data: dataNoBanco,
        groupRoles: [],
      }),
      findFirst: async () => null,
      update: async ({ data }: any) => {
        gravado = data.data;
        return { id: 'ev', status: 'ACTIVE', ...data };
      },
    },
    $transaction: async (ops: any) =>
      typeof ops === 'function' ? ops(prisma) : Promise.all(ops),
  };
  const servico = new EventService(prisma as any, {} as any, {} as any);

  await servico.update('ev', {
    name: 'Encontro',
    startDate: '2027-01-08',
    endDate: '2027-01-10',
    status: 'ACTIVE',
    data: dataDoCorpo,
  } as any);
  return gravado;
}

describe('Ocultar vagas ao editar o evento', () => {
  it('continua ligado quando a chave não vem no corpo', async () => {
    const data = await editar({ hideVacancies: true }, { description: 'nova' });
    expect(data.hideVacancies).toBe(true);
    expect(data.description).toBe('nova');
  });

  it('desliga e liga quando a tela manda', async () => {
    expect(
      (await editar({ hideVacancies: true }, { hideVacancies: false }))
        .hideVacancies,
    ).toBe(false);
    expect(
      (await editar({ hideVacancies: false }, { hideVacancies: true }))
        .hideVacancies,
    ).toBe(true);
  });
});
