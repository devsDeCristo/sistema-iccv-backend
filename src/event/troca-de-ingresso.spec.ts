import { BadRequestException } from '@nestjs/common';
import { EventStatus, PaymentStatus } from '@prisma/client';
import { EventService } from './event.service';
import {
  diferencaEmCentavos,
  parearTroca,
  valorDoIngresso,
} from './troca-de-ingresso';

describe('troca de ingresso — contas', () => {
  it('pareia pelo mesmo grupo antes da ordem', () => {
    const { pares, sobram } = parearTroca(
      [
        { id: 'a1', groupId: 'A' },
        { id: 'b1', groupId: 'B' },
      ],
      [{ id: 'b2', groupId: 'B' }],
    );
    expect(pares).toEqual([{ de: 'b1', para: 'b2' }]);
    expect(sobram).toEqual(['a1']);
  });

  it('sem grupo igual, leva o pagamento para o ingresso que entra', () => {
    const { pares, sobram } = parearTroca(
      [{ id: 'a1', groupId: 'A' }],
      [{ id: 'c1', groupId: 'C' }],
    );
    expect(pares).toEqual([{ de: 'a1', para: 'c1' }]);
    expect(sobram).toEqual([]);
  });

  it('valor do ingresso: desconto só no ingresso, não nos produtos', () => {
    expect(valorDoIngresso(200, [{ unitPrice: 30, quantity: 1 }], 12.5)).toBe(
      205,
    );
    expect(valorDoIngresso(100, [], 100)).toBe(0);
  });

  it('valor do ingresso soma os produtos que foram junto', () => {
    expect(valorDoIngresso(150, [{ unitPrice: 40.1, quantity: 2 }])).toBe(
      230.2,
    );
  });

  it('diferença: ingresso novo menos o que foi pago nele, sem os produtos', () => {
    expect(
      diferencaEmCentavos({
        precoNovo: 150,
        pagamento: {
          amount: 140,
          productItems: [{ unitPrice: 40, quantity: 1 }],
        },
        diferencasPagas: [],
      }),
    ).toBe(5000);
  });

  it('diferença: o desconto vale nos dois lados, e diferença paga abate', () => {
    expect(
      diferencaEmCentavos({
        precoNovo: 200,
        // ingresso de R$ 100 com 10%: o gravado já é com o desconto
        pagamento: { amount: 90, productItems: [] },
        descontoPercent: 10,
        diferencasPagas: [{ amount: 30 }],
      }),
    ).toBe(18000 - 9000 - 3000);
  });

  it('ingresso novo mais barato: nada a cobrar', () => {
    expect(
      diferencaEmCentavos({
        precoNovo: 50,
        pagamento: { amount: 100, productItems: [] },
        diferencasPagas: [],
      }),
    ).toBeLessThanOrEqual(0);
  });
});

/**
 * Troca de grupo pelo painel. Antes a inscrição inteira era apagada e
 * refeita: a cascata levava o pagamento já feito, o desconto e o termo.
 */
function montarTroca(
  pagamento: {
    status: PaymentStatus;
    amount: number;
    differences?: { status: PaymentStatus; amount: number }[];
  } | null,
  opcoes: { precoNovo?: number; grupoNovo?: string; pedidas?: string[] } = {},
) {
  const tx = {
    eventOnUsers: {
      findUnique: jest.fn().mockResolvedValue({
        rolesRegistration: [
          {
            roleRegistrationId: 'velha',
            discountPercent: null,
            role: { groupId: 'A', group: { name: 'Participantes' } },
            payment: pagamento && {
              id: 'pag',
              productItems: [],
              differences: [],
              ...pagamento,
            },
          },
        ],
      }),
      deleteMany: jest.fn(),
    },
    eventOnUsersRolesRegistration: {
      deleteMany: jest.fn(),
      update: jest.fn(),
    },
    rolesRegistration: {
      findMany: jest.fn().mockResolvedValue(
        (opcoes.pedidas ?? ['nova']).map((id) => ({
          id,
          groupId: opcoes.grupoNovo ?? 'A',
          price: opcoes.precoNovo ?? 150,
        })),
      ),
    },
    payment: {
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
    },
  };
  const prisma = { $transaction: jest.fn((fn) => fn(tx)) };
  const service = new EventService(prisma as any, {} as any, {} as any) as any;
  service.registerUserInEvent = jest
    .fn()
    .mockResolvedValue([{ roleId: 'nova', type: 'REGISTERED' }]);
  return { service, tx };
}

describe('EventService — troca de grupo', () => {
  it('pago e ingresso novo mais caro: mantém o pago e cobra a diferença', async () => {
    const { service, tx } = montarTroca({
      status: PaymentStatus.PAID,
      amount: 100,
    });

    await service.updateUserFromEvent('u', 'ev', ['nova']);

    // a inscrição fica: termo do menor e aceite não se perdem
    expect(tx.eventOnUsers.deleteMany).not.toHaveBeenCalled();
    // o pagamento se solta antes da regra sair, e vai para a nova
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['pag'] } },
      data: { roleRegistrationId: null },
    });
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: 'pag' },
      data: { roleRegistrationId: 'nova' },
    });
    // a cobrança criada pela inscrição nova dá lugar à antiga
    expect(tx.payment.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u', eventId: 'ev', roleRegistrationId: 'nova' },
    });
    expect(tx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amount: 50,
        status: PaymentStatus.WAITING,
        differenceOfId: 'pag',
      }),
    });
  });

  it('pago e ingresso novo mais barato: nada a cobrar', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.PAID, amount: 100 },
      { precoNovo: 80 },
    );
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it('em aberto: passa a cobrar o ingresso novo, sem diferença', async () => {
    const { service, tx } = montarTroca({
      status: PaymentStatus.WAITING,
      amount: 100,
    });
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: 'pag' },
      data: { roleRegistrationId: 'nova', amount: 150 },
    });
    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it('tirar um ingresso pago sem outro no lugar é recusado', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.PAID, amount: 100 },
      { pedidas: [] },
    );
    service.registerUserInEvent = jest.fn().mockResolvedValue([]);
    tx.eventOnUsers.findUnique.mockResolvedValue({
      rolesRegistration: [
        ...(await tx.eventOnUsers.findUnique()).rolesRegistration,
        {
          roleRegistrationId: 'fica',
          discountPercent: null,
          role: { groupId: 'B', group: { name: 'Equipe' } },
          payment: null,
        },
      ],
    });

    await expect(
      service.updateUserFromEvent('u', 'ev', ['fica']),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.payment.delete).not.toHaveBeenCalled();
  });
});

describe('EventService — evento desligado', () => {
  it('não recebe inscrição', async () => {
    const tx = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'u' }) },
      event: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ev',
          status: EventStatus.INACTIVE,
          startDate: new Date(),
          data: {},
        }),
      },
      rolesRegistration: { findMany: jest.fn() },
    };
    const service = new EventService({} as any, {} as any, {} as any) as any;

    await expect(
      service._registerUserInEventTx(tx, 'u', 'ev', ['r']),
    ).rejects.toThrow('As inscrições deste evento estão fechadas');
    expect(tx.rolesRegistration.findMany).not.toHaveBeenCalled();
  });
});

describe('EventService — preço novo', () => {
  it('reprecifica só o que está em aberto, com os produtos', async () => {
    const db = {
      payment: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'p1', productItems: [{ unitPrice: 30, quantity: 1 }] },
          ]),
        update: jest.fn().mockReturnValue('op'),
      },
    };
    const service = new EventService({} as any, {} as any, {} as any) as any;

    const ops = await service.reprecificarEmAberto(db, 'regra', 120);

    expect(db.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          roleRegistrationId: 'regra',
          status: {
            notIn: [
              PaymentStatus.PAID,
              PaymentStatus.IN_ANALYSIS,
              PaymentStatus.REFUNDED,
            ],
          },
        },
      }),
    );
    expect(db.payment.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { amount: 150 },
    });
    expect(ops).toEqual(['op']);
  });
});
