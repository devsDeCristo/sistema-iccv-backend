import { CheckinStatus, PaymentStatus } from '@prisma/client';
import { CheckinService } from './checkin.service';
import { EventService } from '../event/event.service';

/**
 * Financeiro antes do crachá: a baixa do pagamento é a liberação. Com
 * cobrança em aberto o crachá não sai; quem pagou online já chega liberado.
 */
function montar(emAberto: { userId: string; amount: number }[]) {
  const prisma = {
    eventOnUsers: {
      findUnique: jest.fn().mockResolvedValue({
        userId: 'u',
        eventId: 'ev',
        user: { id: 'u', fullName: 'Maria', bedrooms: [], TeamOnUsers: [] },
        rolesRegistration: [],
      }),
    },
    payment: { findMany: jest.fn().mockResolvedValue(emAberto) },
    checkin: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      update: jest.fn(),
    },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    event: { findUnique: jest.fn().mockResolvedValue({ data: {} }) },
  };
  const gateway = { notifyQueueChanged: jest.fn() };
  const service = new CheckinService(prisma as any, gateway as any);
  return { service, prisma };
}

describe('check-in — financeiro antes do crachá', () => {
  it('com cobrança em aberto, o crachá não sai e diz quanto falta', async () => {
    const { service, prisma } = montar([
      { userId: 'u', amount: 150 },
      { userId: 'u', amount: 30.5 },
    ]);

    await expect(service.deliverBadge('ev', 'u', 'op')).rejects.toThrow(
      /180,50 em aberto/,
    );
    // o mesmo recorte da lista de pagamentos, onde o financeiro dá baixa
    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: [PaymentStatus.WAITING, PaymentStatus.DECLINED] },
          OR: [
            { eventUserRole: { is: { eventId: 'ev', userId: { in: ['u'] } } } },
            {
              eventId: 'ev',
              userId: { in: ['u'] },
              roleRegistrationId: null,
              OR: [
                { productItems: { some: {} } },
                { differenceOfId: { not: null } },
              ],
            },
          ],
        },
      }),
    );
    expect(prisma.checkin.create).not.toHaveBeenCalled();
  });

  it('sem nada em aberto, entrega o crachá', async () => {
    const { service, prisma } = montar([]);

    const participante = await service.deliverBadge('ev', 'u', 'op');

    expect(prisma.checkin.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: CheckinStatus.QUEUED }),
    });
    expect(participante.amountDue).toBe(0);
  });

  it('a lista traz quanto cada um deve', async () => {
    const { service, prisma } = montar([{ userId: 'u', amount: 99.9 }]);
    (prisma.eventOnUsers as any).findMany = jest
      .fn()
      .mockResolvedValue([await prisma.eventOnUsers.findUnique()]);
    (prisma.checkin as any).findMany = jest.fn().mockResolvedValue([]);

    const [maria] = await service.search('ev');

    expect(maria.amountDue).toBe(99.9);
  });
});

describe('check-in — quem sai do evento', () => {
  it('a remoção da inscrição leva o check-in junto', async () => {
    const apagar = () => jest.fn().mockResolvedValue({ count: 1 });
    const tx: any = new Proxy(
      {},
      {
        get: (alvo: any, tabela) => (alvo[tabela] ??= { deleteMany: apagar() }),
      },
    );
    const prisma = {
      user: { findUnique: async () => ({ id: 'u' }) },
      event: { findUnique: async () => ({ id: 'ev' }) },
      eventOnUsersRolesRegistration: {
        findFirst: async () => ({ userId: 'u', role: { groupId: 'g' } }),
        count: async () => 0,
      },
      $transaction: (fn: any) => fn(tx),
    };
    const service = new EventService(prisma as any, {} as any, {} as any);

    await service.removeUserFromEvent('u', 'ev', 'r');

    expect(tx.checkin.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u', eventId: 'ev' },
    });
  });

  it('inscrita em outro grupo, sai só do grupo da regra', async () => {
    const tx: any = {
      eventOnUsersRolesRegistration: {
        findMany: async () => [{ roleRegistrationId: 'r' }],
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentCheckout: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      payment: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      checkin: { deleteMany: jest.fn() },
      eventOnUsers: { deleteMany: jest.fn() },
    };
    const prisma = {
      user: { findUnique: async () => ({ id: 'u' }) },
      event: { findUnique: async () => ({ id: 'ev' }) },
      eventOnUsersRolesRegistration: {
        findFirst: async () => ({ userId: 'u', role: { groupId: 'g' } }),
        count: async () => 1,
      },
      $transaction: (fn: any) => fn(tx),
    };
    const service = new EventService(prisma as any, {} as any, {} as any);

    await service.removeUserFromEvent('u', 'ev', 'r');

    const dosIngressos = {
      where: { userId: 'u', eventId: 'ev', roleRegistrationId: { in: ['r'] } },
    };
    expect(tx.payment.deleteMany).toHaveBeenCalledWith(dosIngressos);
    expect(tx.eventOnUsersRolesRegistration.deleteMany).toHaveBeenCalledWith(
      dosIngressos,
    );
    expect(tx.eventOnUsers.deleteMany).not.toHaveBeenCalled();
    expect(tx.checkin.deleteMany).not.toHaveBeenCalled();
  });
});
