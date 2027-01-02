import { ForbiddenException } from '@nestjs/common';
import { Role } from 'src/auth/roles';
import { EventService } from './event.service';

/**
 * Inscrever outra pessoa: só quem tem painel ou é admin do evento, e vale para
 * qualquer pessoa do sistema, mesmo sem relação com a igreja.
 */
function montar(requester: object, adminDoEvento = false) {
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(requester),
      // ninguém está no cadastro da igreja: não pode fazer diferença
      findFirst: jest.fn().mockResolvedValue(null),
    },
    eventAdmin: {
      findFirst: jest
        .fn()
        .mockResolvedValue(adminDoEvento ? { eventId: 'ev' } : null),
    },
  };
  const service = new EventService(prisma as any, {} as any, {} as any) as any;
  return { service, prisma };
}

const comum = { role: Role.USER, churchRoles: [] };

describe('EventService — inscrição de terceiros', () => {
  it('a própria inscrição passa sem consulta', async () => {
    const { service, prisma } = montar(comum);
    await expect(
      service.assertPodeInscrever('eu', 'eu', 'ev'),
    ).resolves.toBeUndefined();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    [
      'admin da igreja',
      {
        role: Role.ADMIN,
        churchRoles: [{ churchId: 'A', role: Role.ADMIN }],
      },
      false,
    ],
    ['super admin', { role: Role.SUPER_ADMIN, churchRoles: [] }, false],
    ['admin do evento, sem perfil de igreja', comum, true],
  ])('%s inscreve quem é de fora da igreja', async (_, quem, doEvento) => {
    const { service } = montar(quem, doEvento);
    await expect(
      service.assertPodeInscrever('admin', 'de-fora', 'ev'),
    ).resolves.toBeUndefined();
  });

  it('usuário comum não inscreve outra pessoa', async () => {
    const { service } = montar(comum);
    await expect(
      service.assertPodeInscrever('comum', 'outro', 'ev'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
