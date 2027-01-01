import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AvisosController } from './avisos.controller';
import { MarcarAvisoVistoDto } from './avisos.dto';
import { AvisosService } from './avisos.service';

/** Guarda as linhas como o banco: a chave é pessoa + aviso */
function montar() {
  const linhas = new Set<string>();
  const criadaEm = new Date('2026-01-01');
  const prisma = {
    user: {
      findUniqueOrThrow: jest.fn(async ({ where }: any) => ({
        createdAt: criadaEm,
        announcementViews: [...linhas]
          .map((linha) => linha.split('|'))
          .filter(([userId]) => userId === where.id)
          .map(([, announcement]) => ({ announcement })),
      })),
    },
    announcementView: {
      createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
        for (const { userId, announcement } of data) {
          const linha = `${userId}|${announcement}`;
          if (linhas.has(linha) && !skipDuplicates) throw new Error('P2002');
          linhas.add(linha);
        }
      }),
    },
  };
  const controller = new AvisosController(new AvisosService(prisma as any));
  const de = (userId: string) => ({ user: { userId } });
  return { controller, de, criadaEm };
}

describe('avisos do sistema', () => {
  it('o aviso visto vale só para quem viu, e repetir não dá erro', async () => {
    const { controller, de, criadaEm } = montar();

    await controller.marcarVisto(de('ana'), { aviso: 'cara-nova' });
    await controller.marcarVisto(de('ana'), { aviso: 'cara-nova' });

    expect(await controller.status(de('ana'))).toEqual({
      contaCriadaEm: criadaEm,
      vistos: ['cara-nova'],
    });
    expect((await controller.status(de('bia'))).vistos).toEqual([]);
  });

  it.each([
    ['cara-nova', true],
    ['', false],
    ['Cara Nova', false],
    ['a'.repeat(61), false],
    [undefined, false],
  ])('identificador %p válido: %p', (aviso, valido) => {
    const dto = plainToInstance(MarcarAvisoVistoDto, { aviso });
    expect(validateSync(dto).length === 0).toBe(valido);
  });
});
