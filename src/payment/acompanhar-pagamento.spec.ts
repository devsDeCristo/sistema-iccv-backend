import { PaymentStatus } from '@prisma/client';
import { PaymentService } from './payment.service';

/**
 * Inscrição só com pagamento: a tela da inscrição espera o pagamento feito em
 * outra aba lendo daqui. O estado tem de bater com o que aconteceu.
 */
describe('acompanharPagamento', () => {
  const montar = (antes: any, depois = antes, inscricaoPaga: any = {}) => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(antes)
      .mockResolvedValueOnce(depois);
    const service = new PaymentService(
      { payment: { findFirst } } as any,
      {} as any,
      inscricaoPaga,
    );
    const perguntar = jest
      .spyOn(service as any, 'perguntarAoGateway')
      .mockResolvedValue(undefined);
    return { service, perguntar };
  };
  const intencao = (status: PaymentStatus, extra = {}) => ({
    status,
    intentEventId: 'ev-1',
    reviewRequired: false,
    checkouts: [{ referenceId: 'ref-1' }],
    ...extra,
  });

  it('em aberto pergunta ao gateway; pago e inscrito é confirmado', async () => {
    const { service, perguntar } = montar(
      intencao(PaymentStatus.WAITING),
      intencao(PaymentStatus.PAID, { intentEventId: null }),
    );
    await expect(
      service.acompanharPagamento('ev-1', 'u-1', 'p-1'),
    ).resolves.toEqual({ state: 'CONFIRMED', refunded: false });
    expect(perguntar).toHaveBeenCalled();
  });

  it('pago sem vaga: estornado ou à espera da tesouraria', async () => {
    const estornado = montar(intencao(PaymentStatus.REFUNDED));
    await expect(
      estornado.service.acompanharPagamento('ev-1', 'u-1', 'p-1'),
    ).resolves.toEqual({ state: 'NOT_INCLUDED', refunded: true });
    expect(estornado.perguntar).not.toHaveBeenCalled();

    const manual = montar(
      intencao(PaymentStatus.PAID, { reviewRequired: true }),
    );
    await expect(
      manual.service.acompanharPagamento('ev-1', 'u-1', 'p-1'),
    ).resolves.toEqual({ state: 'NOT_INCLUDED', refunded: false });
  });

  // a conclusão caiu no meio: sem isto a tela esperava a rotina (até 15 min)
  it('pago e ainda intenção: a consulta conclui', async () => {
    const concluir = jest.fn();
    const { service } = montar(
      intencao(PaymentStatus.PAID),
      intencao(PaymentStatus.PAID, { intentEventId: null }),
      { concluir },
    );
    await expect(
      service.acompanharPagamento('ev-1', 'u-1', 'p-1'),
    ).resolves.toEqual({ state: 'CONFIRMED', refunded: false });
    expect(concluir).toHaveBeenCalledWith('ref-1');
  });

  it('cancelada não pergunta; recusada continua em aberto', async () => {
    const cancelada = montar(intencao(PaymentStatus.CANCELED));
    await expect(
      cancelada.service.acompanharPagamento('ev-1', 'u-1', 'p-1'),
    ).resolves.toEqual({ state: 'CANCELED', refunded: false });
    expect(cancelada.perguntar).not.toHaveBeenCalled();

    const recusada = montar(intencao(PaymentStatus.DECLINED));
    await expect(
      recusada.service.acompanharPagamento('ev-1', 'u-1', 'p-1'),
    ).resolves.toEqual({ state: 'DECLINED', refunded: false });
    expect(recusada.perguntar).toHaveBeenCalled();
  });
});
