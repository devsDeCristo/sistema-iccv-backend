import { CheckoutStatus, PaymentProvider } from '@prisma/client';
import { Logger } from '@nestjs/common';
import { GatewayResourceNotFoundError } from 'src/gateways/core/gateway.errors';
import { CronService } from './cron.service';

/**
 * Pedido que o gateway não conhece mais (o do PayPal some da API quando
 * expira) não pode ser perguntado de novo a cada 3 horas, para sempre.
 */
describe('reconciliação — pedido que o gateway não conhece', () => {
  const HORA = 60 * 60 * 1000;

  const montar = (criadoHa: number) => {
    const updateMany = jest.fn();
    const banco = {
      payment: {
        findMany: jest.fn().mockResolvedValue([
          {
            eventId: null,
            checkouts: [
              {
                referenceId: 'ref-1',
                checkoutId: 'ORDER-1',
                provider: PaymentProvider.PAYPAL,
                configId: 'config-1',
                chargedAmountCents: 1000,
                createdAt: new Date(Date.now() - criadoHa),
                status: CheckoutStatus.ACTIVE,
              },
            ],
          },
        ]),
      },
      paymentCheckout: { updateMany },
    };
    const registry = {
      porConfigId: jest.fn().mockResolvedValue({
        gateway: {
          listCharges: jest
            .fn()
            .mockRejectedValue(
              new GatewayResourceNotFoundError('PayPal', 'ref-1'),
            ),
        },
        context: {},
      }),
    };
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    return {
      service: new CronService(banco as any, registry as any, {} as any),
      updateMany,
    };
  };

  it('passado o prazo, o checkout expira e sai das próximas rodadas', async () => {
    const { service, updateMany } = montar(25 * HORA);

    await service.reconciliar();

    expect(updateMany).toHaveBeenCalledWith({
      where: { referenceId: 'ref-1' },
      data: { status: CheckoutStatus.EXPIRED },
    });
  });

  it('dentro do prazo, o checkout continua ativo', async () => {
    const { service, updateMany } = montar(2 * HORA);

    await service.reconciliar();

    expect(updateMany).not.toHaveBeenCalled();
  });

  it('checkout expirado não é consultado', async () => {
    const { service } = montar(25 * HORA);
    const banco = (service as any).prisma;
    banco.payment.findMany.mockResolvedValue([
      {
        eventId: null,
        checkouts: [
          {
            referenceId: 'ref-1',
            status: CheckoutStatus.EXPIRED,
            createdAt: new Date(),
          },
        ],
      },
    ]);

    const resumo = await service.reconciliar();

    expect(resumo.conferidas).toBe(0);
  });
});

/**
 * Sessões, entradas e atividades saem juntas com 1 ano: são ligadas entre si,
 * e prazos diferentes quebrariam o vínculo. O Marco Civil exige 6 meses.
 */
describe('limpeza do histórico de acesso', () => {
  const montar = (lotes: number[], hypertables: string[] = []) => {
    const executeRaw = jest.fn();
    lotes.forEach((n) => executeRaw.mockResolvedValueOnce(n));
    executeRaw.mockResolvedValue(0);
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ tem: hypertables.length > 0 }])
      .mockResolvedValueOnce(hypertables.map((nome) => ({ nome })));
    const banco = {
      $executeRaw: executeRaw,
      $queryRaw: queryRaw,
      sessionPageView: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      userSession: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    return {
      service: new CronService(banco as any, {} as any, {} as any),
      banco,
    };
  };
  const umAnoAtras = () => Date.now() - 365 * 86_400_000;

  it('apaga o que passou de 1 ano, e só isso', async () => {
    const { service, banco } = montar([]);
    await service.purgarHistoricoDeAcesso();

    const limite: Date = banco.userSession.deleteMany.mock.calls[0][0].where.OR[0].endedAt.lt;
    expect(Math.abs(limite.getTime() - umAnoAtras())).toBeLessThan(5000);
    expect(banco.sessionPageView.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: limite } },
    });
    // logs e login_attempts pelo mesmo limite
    expect(banco.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it('em lotes: repete enquanto o lote vier cheio', async () => {
    // logs: dois lotes cheios e um parcial; login_attempts: um parcial
    const { service, banco } = montar([5000, 5000, 12, 3]);
    await service.purgarHistoricoDeAcesso();
    expect(banco.$executeRaw).toHaveBeenCalledTimes(4);
  });

  it('sessão ainda aberta não sai, por mais antiga', async () => {
    const { service, banco } = montar([]);
    await service.purgarHistoricoDeAcesso();
    const where = banco.userSession.deleteMany.mock.calls[0][0].where;
    expect(Object.keys(where)).toEqual(['OR']);
    expect(where.OR.map((c: object) => Object.keys(c)[0])).toEqual(['endedAt', 'expiresAt']);
  });

  it('com TimescaleDB, a retenção é dele: a rotina só apaga as sessões', async () => {
    const { service, banco } = montar([], ['logs', 'login_attempts', 'session_page_views']);
    await service.purgarHistoricoDeAcesso();
    expect(banco.$executeRaw).not.toHaveBeenCalled();
    expect(banco.sessionPageView.deleteMany).not.toHaveBeenCalled();
    expect(banco.userSession.deleteMany).toHaveBeenCalled();
  });
});

/**
 * Inscrição só com pagamento: a tentativa trocada por uma nova (cancelada)
 * ainda é conferida — o link dela pode ter sido pago —, mas só volta se pagou,
 * e a do evento com o módulo desligado fica de fora como as outras.
 */
describe('reconciliação — intenção cancelada', () => {
  const montar = (statusNoGateway: string, desligado = false) => {
    const banco = {
      payment: {
        findMany: jest
          .fn()
          // as pendentes; depois, o que a cobrança deve hoje
          .mockResolvedValueOnce([
            {
              eventId: null,
              intentEventId: 'ev',
              checkouts: [
                {
                  referenceId: 'ref-1',
                  checkoutId: 'ORDER-1',
                  provider: PaymentProvider.PAYPAL,
                  configId: 'config-1',
                  chargedAmountCents: 25000,
                  createdAt: new Date(),
                  status: CheckoutStatus.INACTIVE,
                },
              ],
            },
          ])
          .mockResolvedValue([{ amount: 250, intentRole: { price: 250 } }]),
        findFirst: jest
          .fn()
          .mockResolvedValue({ status: 'CANCELED', intentEventId: 'ev' }),
      },
      event: {
        findMany: jest.fn().mockResolvedValue(desligado ? [{ id: 'ev' }] : []),
      },
      $transaction: jest.fn(),
    };
    const listCharges = jest.fn().mockResolvedValue([
      {
        status: statusNoGateway,
        paidAmountCents: 25000,
        createdAt: new Date(),
        method: 'PIX',
        payload: {},
      },
    ]);
    const registry = {
      porConfigId: jest
        .fn()
        .mockResolvedValue({ gateway: { listCharges }, context: {} }),
    };
    const inscricaoPaga = { concluir: jest.fn() };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    return {
      service: new CronService(
        banco as any,
        registry as any,
        inscricaoPaga as any,
      ),
      banco,
      listCharges,
      inscricaoPaga,
    };
  };

  it('ainda aguardando no gateway: continua cancelada', async () => {
    const { service, banco } = montar('WAITING');
    await service.reconciliar();
    expect(banco.$transaction).not.toHaveBeenCalled();
  });

  it('paga no gateway: dá baixa e conclui a inscrição (ou o estorno)', async () => {
    const { service, banco, inscricaoPaga } = montar('PAID');
    banco.$transaction.mockResolvedValue(undefined);
    await service.reconciliar();
    expect(banco.$transaction).toHaveBeenCalled();
    expect(inscricaoPaga.concluir).toHaveBeenCalledWith('ref-1');
  });

  it('igreja com o módulo desligado: nem pergunta ao gateway', async () => {
    const { service, listCharges } = montar('PAID', true);
    await service.reconciliar();
    expect(listCharges).not.toHaveBeenCalled();
  });
});
