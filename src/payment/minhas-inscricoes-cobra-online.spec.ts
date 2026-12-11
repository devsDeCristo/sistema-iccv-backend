import { PaymentService } from './payment.service';

/**
 * Minhas Inscrições mostra "Pagar" por `modulePayment`. Ele precisa ser a
 * mesma pergunta da página do evento — plano **e** gateway ligado —, senão a
 * igreja com plano e sem gateway oferecia o botão e o clique dava 503.
 */
describe('Minhas Inscrições — modulePayment', () => {
  const evento = (id: string, churchId: string) => ({
    id,
    churchId,
    name: id,
    data: {},
    endDate: new Date('2027-01-01'),
    church: { plan: { modules: ['EVENTS'] }, modulePayment: true },
    certConfig: null,
    checkins: [],
    users: [],
    waitlist: [],
  });

  it('só mostra Pagar onde a igreja tem gateway ligado', async () => {
    const prisma = {
      user: { findUnique: async () => null },
      payment: { findMany: async () => [] },
      event: {
        findMany: async () => [
          evento('com-gateway', 'ig-1'),
          evento('sem-gateway', 'ig-2'),
        ],
      },
    };
    const registry = {
      igrejaCobraOnline: async (churchId: string) => churchId === 'ig-1',
      taxasDeServicoDaIgreja: async () => null,
    };
    const service = new PaymentService(
      prisma as any,
      registry as any,
      {} as any,
    );

    const eventos = await service.findUserEventsWithRoles('u-1', 'u-1');

    expect(
      Object.fromEntries(eventos.map((e) => [e.eventId, e.modulePayment])),
    ).toEqual({ 'com-gateway': true, 'sem-gateway': false });
  });
});
