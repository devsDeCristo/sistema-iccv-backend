import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UserService } from 'src/user/user.service';
import { CPFS_INEXISTENTES_PARA_CAPTCHA } from './protecao-de-login';

/**
 * Varredura de CPF: cada documento é tentado uma vez só, e o "não encontrado"
 * diz quais existem. O freio por documento não pega isso; o IP pega, pedindo
 * captcha (e não bloqueando: muita gente entra pelo Wi-Fi da igreja).
 */
describe('login — varredura de CPF pelo mesmo IP', () => {
  const segredo = process.env.TURNSTILE_SECRET_KEY;
  beforeAll(() => (process.env.TURNSTILE_SECRET_KEY = 'chave'));
  afterAll(() => (process.env.TURNSTILE_SECRET_KEY = segredo));

  const tentar = (inexistentesDoIp: number) => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      loginAttempt: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(inexistentesDoIp),
        create: jest.fn(),
      },
    };
    const users = new UserService(prisma as any, {} as any, {} as any);
    const auth = new AuthService(users, {} as any, prisma as any);
    return auth.validateUser('00000000000', 'x', { ip: '10.0.0.1' });
  };

  it('poucos CPFs inexistentes: segue o fluxo normal (leva ao cadastro)', async () => {
    await expect(tentar(0)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('muitos CPFs inexistentes do mesmo IP: pede captcha antes de responder', async () => {
    const erro = await tentar(CPFS_INEXISTENTES_PARA_CAPTCHA).catch((e) => e);
    expect(erro).toBeInstanceOf(UnauthorizedException);
    expect(erro.getResponse()).toMatchObject({ captchaRequired: true });
  });
});
