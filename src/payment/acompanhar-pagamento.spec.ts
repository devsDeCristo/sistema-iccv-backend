import { PaymentStatus } from '@prisma/client';
import { PaymentService } from './payment.service';

/**
 * Inscrição só com pagamento: a tela da inscrição espera o pagamento feito em
 * outra aba lendo daqui. Só o banco: quem muda o status é o aviso do gateway.
 */
describe('acompanharPagamento', () => {
  const montar = (pagamento: any) => {
    const registry = { porConfigId: jest.fn() };
    const service = new PaymentService(
      { payment: { findFirst: jest.fn().mockResolvedValue(pagamento) } } as any,
      registry as any,
      {} as any,
    );
    return { service, registry };
  };
  const intencao = (status: PaymentStatus, extra = {}) => ({
    status,
    intentEventId: 'ev-1',
    reviewRequired: false,
    ...extra,
  });
  const estado = async (pagamento: any) => {
    const { service, registry } = montar(pagamento);
    const r = await service.acompanharPagamento('ev-1', 'u-1', 'p-1');
    // nunca pergunta ao gateway
    expect(registry.porConfigId).not.toHaveBeenCalled();
    return r;
  };

  it('cada situação do banco vira o estado da tela', async () => {
    expect(await estado(intencao(PaymentStatus.WAITING))).toEqual({
      state: 'WAITING',
      refunded: false,
    });
    expect(await estado(intencao(PaymentStatus.DECLINED))).toEqual({
      state: 'DECLINED',
      refunded: false,
    });
    expect(await estado(intencao(PaymentStatus.CANCELED))).toEqual({
      state: 'CANCELED',
      refunded: false,
    });
    // pago e inscrito: a intenção virou inscrição
    expect(
      await estado(intencao(PaymentStatus.PAID, { intentEventId: null })),
    ).toEqual({ state: 'CONFIRMED', refunded: false });
    // pago sem vaga: estornado, ou à espera da tesouraria
    expect(await estado(intencao(PaymentStatus.REFUNDED))).toEqual({
      state: 'NOT_INCLUDED',
      refunded: true,
    });
    expect(
      await estado(intencao(PaymentStatus.PAID, { reviewRequired: true })),
    ).toEqual({ state: 'NOT_INCLUDED', refunded: false });
    // pago e ainda intenção: a conclusão vem logo (aviso, cron)
    expect(await estado(intencao(PaymentStatus.PAID))).toEqual({
      state: 'WAITING',
      refunded: false,
    });
  });

  it('pagamento de outra pessoa ou de outro evento: não encontrado', async () => {
    const { service } = montar(null);
    await expect(
      service.acompanharPagamento('ev-1', 'u-2', 'p-1'),
    ).rejects.toThrow('Pagamento não encontrado');
  });
});
