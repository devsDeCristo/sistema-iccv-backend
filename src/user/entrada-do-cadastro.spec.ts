import { LoginMethod } from '@prisma/client';
import { UserService } from './user.service';

/**
 * Todo início de sessão entra no registro de entradas — o cadastro público
 * também. O cadastro pelo painel não: a pessoa cadastrada não entrou.
 */
function montar() {
  const prisma = {
    user: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => ({ id: 'novo', ...data })),
    },
    userSession: { create: jest.fn(async () => ({ id: 'sid-1' })) },
    loginAttempt: { create: jest.fn(async () => ({ id: 't1' })) },
  };
  const jwt = { sign: jest.fn(() => 'token') };
  return { servico: new UserService(prisma as any, jwt as any, {} as any), prisma };
}

const dados = {
  cpf: '12345678909',
  email: 'nova@gmail.com',
  fullName: 'Pessoa Nova',
  birthday: '1990-01-01',
  password: 'senha-forte-1',
} as any;

describe('UserService — entrada do cadastro', () => {
  it('cadastro público abre sessão e grava a entrada ligada a ela', async () => {
    const { servico, prisma } = montar();
    const resposta = await servico.create(dados, { ip: '1.1.1.1', userAgent: 'UA' });

    expect(resposta).toHaveProperty('access_token');
    expect(prisma.loginAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        document: '12345678909',
        userId: 'novo',
        success: true,
        method: LoginMethod.SIGNUP,
        sessionId: 'sid-1',
        ip: '1.1.1.1',
      }),
    });
  });

  it('cadastro pelo painel: sem sessão, sem entrada, sem token', async () => {
    const { servico, prisma } = montar();
    const resposta = await servico.create(dados, {}, { peloPainel: true });

    expect(resposta).not.toHaveProperty('access_token');
    expect(prisma.userSession.create).not.toHaveBeenCalled();
    expect(prisma.loginAttempt.create).not.toHaveBeenCalled();
  });

  it('falha ao gravar a entrada não desfaz o cadastro', async () => {
    const { servico, prisma } = montar();
    prisma.loginAttempt.create.mockRejectedValueOnce(new Error('fora do ar'));

    await expect(servico.create(dados, {})).resolves.toHaveProperty('access_token');
  });
});
