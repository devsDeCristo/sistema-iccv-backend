import { BadRequestException } from '@nestjs/common';
import { EventService } from './event.service';

/** Liberar o menor pede o termo assinado, salvo com os pais no evento. */
function montar(signedTermUrl: string | null) {
  const update = jest.fn().mockResolvedValue({});
  const prisma = {
    eventOnUsers: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ minorApprovalStatus: 'PENDING', signedTermUrl }),
      update,
    },
  };
  const service = new EventService(prisma as any, {} as any, {} as any);
  const revisar = (body: object) =>
    service.reviewGuardianApproval('menor', 'ev', body as any, 'admin');
  return { revisar, update };
}

describe('EventService — liberação de menor', () => {
  it('sem termo e sem os pais no evento: não aprova', async () => {
    const { revisar, update } = montar(null);
    await expect(revisar({ status: 'APPROVED' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('sem termo, com os pais no evento: aprova e registra o motivo', async () => {
    const { revisar, update } = montar(null);
    await revisar({ status: 'APPROVED', guardianAtEvent: true });
    expect(update.mock.calls[0][0].data).toMatchObject({
      minorApprovalStatus: 'APPROVED',
      minorApprovalReviewedById: 'admin',
      guardianAtEvent: true,
    });
  });

  it('com termo: aprova sem marcar os pais no evento', async () => {
    const { revisar, update } = montar('data:termo');
    await revisar({ status: 'APPROVED' });
    expect(update.mock.calls[0][0].data.guardianAtEvent).toBe(false);
  });

  it('recusa nunca fica com os pais no evento', async () => {
    const { revisar, update } = montar(null);
    await revisar({ status: 'REJECTED', reason: 'x', guardianAtEvent: true });
    expect(update.mock.calls[0][0].data.guardianAtEvent).toBe(false);
  });
});
