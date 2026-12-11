import {
  ChurchModule,
  CheckoutStatus,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
} from '@prisma/client';
import { PaymentService } from './payment.service';

const casa = (gateway: any) => ({
  gateway: { descriptor: { label: 'Mercado Pago', fields: [] }, ...gateway },
  context: { credentials: {} },
  config: { id: 'config-1', provider: PaymentProvider.MERCADO_PAGO },
  webhookSecret: 's',
});

/**
 * Clique duplo em "Pagar": os dois pedidos leem "nenhum checkout ativo" e
 * abrem duas cobranças no gateway. O banco aceita um checkout ativo por
 * pagamento; o segundo a gravar é recusado e recebe o link do primeiro.
 */
describe('createCheckout — clique duplo', () => {
  it('o segundo a gravar devolve o link do primeiro e desfaz a própria cobrança', async () => {
    const gateway = {
      createCheckout: jest
        .fn()
        .mockResolvedValue({ checkoutId: 'PREF-2', payUrl: 'https://dois' }),
      inactivateCheckout: jest.fn().mockResolvedValue(undefined),
    };
    const tx = {
      payment: { findMany: async () => [], updateMany: async () => ({}) },
      paymentCheckout: {
        updateMany: async () => ({}),
        createMany: jest
          .fn()
          .mockRejectedValue(
            Object.assign(new Error('único'), { code: 'P2002' }),
          ),
      },
    };
    const prisma = {
      event: {
        findUnique: async () => ({
          id: 'ev-1',
          churchId: 'ig-1',
          name: 'Retiro',
          church: { plan: { modules: [ChurchModule.EVENTS] } },
        }),
      },
      user: {
        findUnique: async () => ({ id: 'u-1', cellphone: '84991234567' }),
      },
      payment: {
        findMany: async () => [
          {
            id: 'p-1',
            status: PaymentStatus.WAITING,
            checkouts: [],
            productItems: [],
            eventUserRole: { role: { price: 100 }, discountPercent: null },
          },
        ],
      },
      paymentCheckout: {
        findFirst: jest.fn().mockResolvedValue({ link: 'https://um' }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    const registry = { paraIgreja: async () => casa(gateway) };
    const service = new PaymentService(
      prisma as any,
      registry as any,
      {} as any,
    );

    const resposta = await service.createCheckout({
      userId: 'u-1',
      eventId: 'ev-1',
      roleRegistrationId: ['r-1'],
    });

    expect(resposta).toEqual({
      message: 'Checkout already exists',
      link: 'https://um',
    });
    expect(prisma.paymentCheckout.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentId: { in: ['p-1'] }, status: CheckoutStatus.ACTIVE },
      }),
    );
    expect(gateway.inactivateCheckout).toHaveBeenCalledWith(
      'PREF-2',
      expect.anything(),
    );
  });
});

/**
 * Estorno ou contestação depois de pago: antes o retorno parava no "já está
 * pago". Agora vale, mas só confirmado no gateway que criou o checkout.
 */
describe('retorno do gateway — estorno de pagamento pago', () => {
  const montar = (statusNoGateway: PaymentStatus) => {
    const listCharges = jest.fn().mockResolvedValue([
      {
        status: statusNoGateway,
        createdAt: new Date(),
        payload: { status: 'refunded' },
      },
    ]);
    const prisma = {
      paymentCheckout: {
        findMany: jest.fn().mockResolvedValue([
          {
            paymentId: 'p-1',
            checkoutId: 'PREF-1',
            referenceId: 'ref-1',
            configId: 'config-1',
            provider: PaymentProvider.MERCADO_PAGO,
            payment: { status: PaymentStatus.PAID, eventId: 'ev-1' },
          },
        ]),
      },
      event: { findUnique: async () => ({ churchId: 'ig-1' }) },
      payment: { updateMany: jest.fn() },
      $transaction: jest.fn(),
    };
    const registry = { porConfigId: async () => casa({ listCharges }) };
    const service = new PaymentService(
      prisma as any,
      registry as any,
      {} as any,
    );
    return { service, prisma, listCharges };
  };

  it('confirmado no gateway: o pago vira estornado', async () => {
    const { service, prisma, listCharges } = montar(PaymentStatus.REFUNDED);

    await service.updatePaymentWebhook(
      'ref-1',
      PaymentStatus.REFUNDED,
      PaymentMethod.PIX,
      {},
    );

    expect(listCharges).toHaveBeenCalledWith(
      'ref-1',
      expect.anything(),
      'PREF-1',
    );
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['p-1'] }, status: PaymentStatus.PAID },
      data: expect.objectContaining({ status: PaymentStatus.REFUNDED }),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('o gateway ainda diz pago: o aviso não desfaz a baixa', async () => {
    const { service, prisma } = montar(PaymentStatus.PAID);
    jest
      .spyOn((service as any).logger, 'warn')
      .mockImplementation(() => undefined);

    await service.updatePaymentWebhook(
      'ref-1',
      PaymentStatus.REFUNDED,
      PaymentMethod.PIX,
      {},
    );

    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * Inscrição só com pagamento: a intenção estornada por não caber é final. Um
 * "pago" atrasado do gateway a devolvia a PAID, e a conclusão estornava de
 * novo — o dinheiro saía duas vezes.
 */
describe('retorno do gateway — intenção estornada por não caber', () => {
  it('um "pago" atrasado não a ressuscita nem estorna de novo', async () => {
    const tx = {
      paymentCheckout: {
        findMany: jest.fn().mockResolvedValue([
          {
            paymentId: 'p-1',
            referenceId: 'ref-1',
            chargedAmountCents: 5000,
            provider: PaymentProvider.PAGBANK,
            payment: {
              status: PaymentStatus.REFUNDED,
              intentEventId: 'ev-1',
            },
          },
        ]),
        updateMany: jest.fn(),
      },
      payment: {
        findMany: jest.fn().mockResolvedValue([{ amount: 50 }]),
        updateMany: jest.fn(),
      },
    };
    const prisma = { $transaction: async (fn: any) => fn(tx) };
    const inscricaoPaga = { concluir: jest.fn() };
    const service = new PaymentService(
      prisma as any,
      {} as any,
      inscricaoPaga as any,
    );

    await service.updatePaymentWebhook(
      'ref-1',
      PaymentStatus.PAID,
      PaymentMethod.PIX,
      {},
      undefined,
      5000,
    );

    // continua REFUNDED: `concluir` só age sobre intenção paga, e não acha nada
    expect(tx.payment.updateMany).not.toHaveBeenCalled();
  });
});
