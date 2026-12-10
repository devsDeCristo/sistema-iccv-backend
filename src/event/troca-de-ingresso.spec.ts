import { BadRequestException } from '@nestjs/common';
import {
  CheckoutStatus,
  EventStatus,
  PaymentMethod,
  PaymentReceived,
  PaymentStatus,
} from '@prisma/client';
import { EventService } from './event.service';
import {
  alocacoesForaDosGrupos,
  diferencaEmCentavos,
  parearTroca,
  valorDoIngresso,
  pagoSemCobranca,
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
    receivedFrom?: PaymentReceived;
    differences?: { status: PaymentStatus; amount: number }[];
  } | null,
  opcoes: {
    /** preço da regra que sai */
    precoAntigo?: number;
    precoNovo?: number;
    grupoNovo?: string;
    pedidas?: string[];
    /** os grupos em que a pessoa fica depois da troca, pelo nome */
    gruposDepois?: string[];
    quartos?: { id: string; name: string; groupTags: string[] }[];
    transportes?: { id: string; name: string; groupTags: string[] }[];
  } = {},
) {
  const tx = {
    eventOnUsers: {
      findUnique: jest.fn().mockResolvedValue({
        rolesRegistration: [
          {
            roleRegistrationId: 'velha',
            discountPercent: null,
            createdAt: new Date('2026-01-05'),
            waitlistedAt: null,
            role: {
              groupId: 'A',
              price: opcoes.precoAntigo ?? 100,
              group: { name: 'Participantes' },
            },
            payment: pagamento && {
              id: 'pag',
              receivedFrom: PaymentReceived.PENDING,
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
      findMany: jest.fn().mockResolvedValue(
        (opcoes.gruposDepois ?? ['Participantes']).map((name) => ({
          role: { group: { name } },
        })),
      ),
    },
    bedrooms: { findMany: jest.fn().mockResolvedValue(opcoes.quartos ?? []) },
    transport: {
      findMany: jest.fn().mockResolvedValue(opcoes.transportes ?? []),
    },
    bedroomsOnUsers: { deleteMany: jest.fn() },
    transportOnUsers: { deleteMany: jest.fn() },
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
    paymentCheckout: { updateMany: jest.fn() },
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
    // o link com o valor antigo deixa de valer
    expect(tx.paymentCheckout.updateMany).toHaveBeenCalledWith({
      where: { paymentId: 'pag', status: CheckoutStatus.ACTIVE },
      data: { status: CheckoutStatus.INACTIVE },
    });
    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it('gratuito trocado por regra paga: substitui, sem cobrança de diferença', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.PAID, amount: 0 },
      { precoAntigo: 0 },
    );
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: 'pag' },
      data: {
        roleRegistrationId: 'nova',
        amount: 150,
        status: PaymentStatus.WAITING,
        method: PaymentMethod.OTHER,
      },
    });
    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it('gratuito trocado por outro gratuito: continua pago', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.PAID, amount: 0 },
      { precoAntigo: 0, precoNovo: 0 },
    );
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: 'pag' },
      data: { roleRegistrationId: 'nova', amount: 0 },
    });
  });

  it('pago pelo gateway numa regra que hoje é gratuita: cobra a diferença', async () => {
    const { service, tx } = montarTroca(
      {
        status: PaymentStatus.PAID,
        amount: 100,
        receivedFrom: PaymentReceived.SYSTEM,
      },
      { precoAntigo: 0 },
    );
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 50, differenceOfId: 'pag' }),
    });
  });

  it('troca mantém a data de entrada no grupo e o desconto', async () => {
    const { service, tx } = montarTroca({
      status: PaymentStatus.WAITING,
      amount: 100,
    });
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.eventOnUsersRolesRegistration.update).toHaveBeenCalledWith({
      where: {
        userId_eventId_roleRegistrationId: {
          userId: 'u',
          eventId: 'ev',
          roleRegistrationId: 'nova',
        },
      },
      data: {
        createdAt: new Date('2026-01-05'),
        waitlistedAt: null,
        discountPercent: null,
      },
    });
  });

  it('em aberto trocado por regra gratuita: fica pago, como nasce o gratuito', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.WAITING, amount: 100 },
      { precoNovo: 0 },
    );
    await service.updateUserFromEvent('u', 'ev', ['nova']);
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: 'pag' },
      data: {
        roleRegistrationId: 'nova',
        amount: 0,
        status: PaymentStatus.PAID,
        method: PaymentMethod.CASH,
      },
    });
  });

  it('tirar um ingresso gratuito sem outro no lugar é permitido', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.PAID, amount: 0 },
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

    await service.updateUserFromEvent('u', 'ev', ['fica']);
    expect(tx.payment.delete).toHaveBeenCalledWith({ where: { id: 'pag' } });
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

describe('troca de grupo — quarto e transporte restritos', () => {
  const QUARTOS = [
    {
      id: 'q1',
      name: 'Quarto dos Participantes',
      groupTags: ['Participantes'],
    },
    { id: 'q2', name: 'Quarto aberto', groupTags: [] },
    { id: 'q3', name: 'Quarto da Equipe', groupTags: ['Equipe', 'Servos'] },
  ];

  it('sai só do restrito que não aceita nenhum dos grupos dela', () => {
    expect(alocacoesForaDosGrupos(QUARTOS, ['Equipe'])).toEqual([QUARTOS[0]]);
  });

  it('fica onde algum dos grupos dela ainda é aceito', () => {
    expect(
      alocacoesForaDosGrupos(QUARTOS, ['Participantes', 'Equipe']),
    ).toEqual([]);
  });

  it('tag vazia não restringe', () => {
    expect(
      alocacoesForaDosGrupos([{ id: 'q', groupTags: [''] }], ['Equipe']),
    ).toEqual([]);
  });

  it('a troca tira a pessoa do quarto e do transporte que não a aceitam mais', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.WAITING, amount: 100 },
      {
        grupoNovo: 'B',
        gruposDepois: ['Equipe'],
        quartos: [QUARTOS[0], QUARTOS[1]],
        transportes: [
          {
            id: 't1',
            name: 'Ônibus dos Participantes',
            groupTags: ['Participantes'],
          },
        ],
      },
    );

    const resultado = await service.updateUserFromEvent('u', 'ev', ['nova']);

    expect(tx.bedroomsOnUsers.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u', bedroomsId: { in: ['q1'] } },
    });
    expect(tx.transportOnUsers.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u', transportId: { in: ['t1'] } },
    });
    expect(resultado).toEqual(
      expect.objectContaining({
        saiuDosQuartos: ['Quarto dos Participantes'],
        saiuDosTransportes: ['Ônibus dos Participantes'],
      }),
    );
  });

  it('troca de regra no mesmo grupo não mexe em quarto nem transporte', async () => {
    const { service, tx } = montarTroca(
      { status: PaymentStatus.WAITING, amount: 100 },
      { quartos: [QUARTOS[0]] },
    );

    await service.updateUserFromEvent('u', 'ev', ['nova']);

    expect(tx.bedroomsOnUsers.deleteMany).not.toHaveBeenCalled();
    expect(tx.transportOnUsers.deleteMany).not.toHaveBeenCalled();
  });
});

describe('pagoSemCobranca', () => {
  const pago = (
    amount: number,
    differences: { status: PaymentStatus }[] = [],
  ) => ({
    status: PaymentStatus.PAID,
    amount,
    differences,
  });

  it('pago de R$ 0 (gratuito, 100% de desconto) é sem cobrança', () => {
    expect(pagoSemCobranca(pago(0))).toBe(true);
  });

  it('com dinheiro: valor pago, diferença paga ou ainda em aberto', () => {
    expect(pagoSemCobranca(pago(30))).toBe(false);
    expect(pagoSemCobranca(pago(0, [{ status: PaymentStatus.PAID }]))).toBe(
      false,
    );
    expect(pagoSemCobranca({ ...pago(0), status: PaymentStatus.WAITING })).toBe(
      false,
    );
  });
});
