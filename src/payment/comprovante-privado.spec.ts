import { NotFoundException } from '@nestjs/common';
import { PaymentService } from './payment.service';
import * as bucket from 'src/oportunidades/bucket';

/**
 * O comprovante é privado no bucket e só sai pela API. A rota lê o caminho
 * do payload, e o payload não pode escolher outro arquivo do bucket (um
 * currículo, a logo de outro evento): só comprovante.
 */
describe('comprovante privado', () => {
  const baixar = jest
    .spyOn(bucket, 'baixarDoBucket')
    .mockResolvedValue(Buffer.from('img'));

  const montar = (payload: object | null) =>
    new PaymentService(
      {
        payment: {
          findUnique: jest.fn().mockResolvedValue(payload && { payload }),
        },
      } as any,
      {} as any,
      {} as any,
    );

  afterEach(() => baixar.mockClear());

  it('lê pelo caminho gravado', async () => {
    const service = montar({
      comprovanteFilePath: 'events/ev/payments/receipt-p-1',
      comprovanteFileType: 'image/png',
    });

    await expect(service.comprovante('p')).resolves.toMatchObject({
      contentType: 'image/png',
    });
    expect(baixar).toHaveBeenCalledWith('events/ev/payments/receipt-p-1');
  });

  it('entende a url pública dos comprovantes antigos', async () => {
    const service = montar({
      comprovanteFileUrl:
        'https://firebasestorage.googleapis.com/v0/b/x.appspot.com/o/events%2Fev%2Fpayments%2Freceipt-p-1?alt=media&v=2',
    });

    await service.comprovante('p');
    expect(baixar).toHaveBeenCalledWith('events/ev/payments/receipt-p-1');
  });

  it('recusa caminho que não é de comprovante', async () => {
    const service = montar({
      comprovanteFilePath: 'oportunidades/v/curriculos/u.pdf',
    });

    await expect(service.comprovante('p')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(baixar).not.toHaveBeenCalled();
  });

  it('pagamento sem comprovante é 404', async () => {
    await expect(montar({}).comprovante('p')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
