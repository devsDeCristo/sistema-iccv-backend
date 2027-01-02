import * as bcrypt from 'bcrypt';
import { UserService } from 'src/user/user.service';
import { AuthService } from './auth.service';
import { Role } from './roles';

/**
 * Login de quem administra igreja: é admin só se a igreja estiver ativa.
 *
 * O `UserService` é o real; o banco é um dublê que aplica o `where` dos
 * vínculos como o Prisma faria (descarta o da igreja com a situação filtrada).
 * O `role` gravado é ADMIN em todos os casos — quem decide é a igreja.
 */
async function logar(
  role: number,
  vinculos: { status: string; role: number }[],
  {
    bloqueada = false,
    senhaDigitada = 'senha-certa',
    falhas = [] as Date[],
    senhaTrocadaEm = null as Date | null,
    liberadoEm = null as Date | null,
    travadaEm = null as Date | null,
    contexto = undefined as any,
  } = {},
  tentativas: any[] = [],
) {
  const senha = 'senha-certa';
  const gravado = {
    id: 'u1',
    cpf: '123',
    role,
    password: await bcrypt.hash(senha, 4),
    passwordChangedAt: senhaTrocadaEm,
    loginUnlockedAt: liberadoEm,
    passwordResetRequiredAt: travadaEm,
    churchRoles: vinculos.map(({ status, role: perfil }, i) => ({
      role: perfil,
      church: { id: `igreja-${i}`, name: `Igreja ${i}`, status },
    })),
  };

  const prisma = {
    user: {
      findUnique: jest.fn(async (args: any) => {
        const fora = args.include?.churchRoles?.where?.church?.status?.not;
        return {
          ...gravado,
          // o bloqueio vem na mesma busca (`findByDocument`)
          block: bloqueada ? { userId: 'u1' } : null,
          churchRoles: gravado.churchRoles.filter(
            (vinculo) => vinculo.church.status !== fora,
          ),
        };
      }),
      update: jest.fn(async ({ data }: any) =>
        tentativas.push({ conta: data }),
      ),
    },
    loginAttempt: {
      findFirst: jest.fn().mockResolvedValue(null),
      // as senhas erradas depois do marco que o serviço pediu, da mais nova
      findMany: jest.fn(async ({ where }: any) =>
        falhas
          .filter((data) => data > where.createdAt.gt)
          .map((createdAt) => ({ createdAt })),
      ),
      create: jest.fn(async ({ data }: any) => tentativas.push(data)),
    },
  };

  const users = new UserService(prisma as any, {} as any, {} as any);
  const auth = new AuthService(users, {} as any, prisma as any);
  return auth.validateUser('123', senhaDigitada, contexto);
}

describe('AuthService — login de quem administra igreja', () => {
  it('igreja ativa: entra como admin', async () => {
    const user = await logar(Role.ADMIN, [
      { status: 'ACTIVE', role: Role.ADMIN },
    ]);
    expect(user.role).toBe(Role.ADMIN);
  });

  it('igreja inativa: entra como usuário comum, sem a igreja no painel', async () => {
    const user = await logar(Role.ADMIN, [
      { status: 'INACTIVE', role: Role.ADMIN },
    ]);
    expect(user.role).toBe(Role.USER);
    expect(user.churchRoles).toEqual([]);
  });

  it('inativa numa, tesouraria na ativa: fica com o perfil da ativa', async () => {
    const user = await logar(Role.ADMIN, [
      { status: 'INACTIVE', role: Role.ADMIN },
      { status: 'ACTIVE', role: Role.TESOURARIA },
    ]);
    expect(user.role).toBe(Role.TESOURARIA);
  });

  it('super admin não depende de igreja', async () => {
    const user = await logar(Role.SUPER_ADMIN, []);
    expect(user.role).toBe(Role.SUPER_ADMIN);
  });
});

describe('AuthService — conta bloqueada', () => {
  it('senha certa: recusa com o aviso genérico e registra BLOCKED', async () => {
    const tentativas: any[] = [];
    const erro = await logar(Role.USER, [], { bloqueada: true }, tentativas)
      .then(() => null)
      .catch((e) => e);

    expect(erro.getStatus()).toBe(403);
    expect(erro.getResponse()).toEqual({
      message: 'Sua conta está bloqueada. Fale com a organização.',
      code: 'CONTA_BLOQUEADA',
    });
    expect(tentativas).toEqual([
      expect.objectContaining({ success: false, reason: 'BLOCKED' }),
    ]);
  });

  it('senha errada: não conta que a conta está bloqueada', async () => {
    const erro = await logar(Role.USER, [], {
      bloqueada: true,
      senhaDigitada: 'chute',
    })
      .then(() => null)
      .catch((e) => e);

    expect(erro.getStatus()).toBe(401);
    expect(JSON.stringify(erro.getResponse())).not.toContain('bloqueada');
  });
});

describe('AuthService — freio de senha errada', () => {
  const segundosAtras = (sg: number) => new Date(Date.now() - sg * 1000);
  /** `n` falhas, uma por minuto, a mais nova há `ultimaHa` segundos */
  const falhasAte = (n: number, ultimaHa: number) =>
    Array.from({ length: n }, (_, i) => segundosAtras(ultimaHa + i * 60));
  const erroDe = (p: Promise<any>) => p.then(() => null).catch((e) => e);

  it('3ª falha há 10 s: bloqueado mesmo com a senha certa', async () => {
    const erro = await erroDe(
      logar(Role.USER, [], { falhas: falhasAte(3, 10) }),
    );
    expect(erro.getStatus()).toBe(429);
    expect(erro.getResponse()).toMatchObject({ captchaRequired: true });
  });

  it('errar a 3ª: bloqueia 30 s', async () => {
    const erro = await erroDe(
      logar(Role.USER, [], { falhas: falhasAte(2, 60), senhaDigitada: 'x' }),
    );
    expect(erro.getStatus()).toBe(429);
    expect(erro.getResponse().message).toContain('30 segundos');
  });

  it('errar a 4ª: só pede captcha', async () => {
    const erro = await erroDe(
      logar(Role.USER, [], { falhas: falhasAte(3, 60), senhaDigitada: 'x' }),
    );
    expect(erro.getStatus()).toBe(401);
    expect(erro.getResponse()).toMatchObject({ captchaRequired: true });
  });

  it('errar a 6ª: bloqueia 5 min', async () => {
    const erro = await erroDe(
      logar(Role.USER, [], { falhas: falhasAte(5, 60), senhaDigitada: 'x' }),
    );
    expect(erro.getStatus()).toBe(429);
    expect(erro.getResponse().message).toContain('5 minutos');
  });

  it('errar a 9ª: trava até redefinir e grava na conta', async () => {
    const tentativas: any[] = [];
    const erro = await erroDe(
      logar(
        Role.USER,
        [],
        { falhas: falhasAte(8, 400), senhaDigitada: 'x' },
        tentativas,
      ),
    );
    expect(erro.getStatus()).toBe(403);
    expect(erro.getResponse()).toMatchObject({ code: 'REDEFINIR_SENHA' });
    expect(tentativas).toContainEqual({
      conta: { passwordResetRequiredAt: expect.any(Date) },
    });
  });

  it('9 falhas sem a trava gravada (paralelo): recusa e grava', async () => {
    const tentativas: any[] = [];
    const erro = await erroDe(
      logar(Role.USER, [], { falhas: falhasAte(9, 400) }, tentativas),
    );
    expect(erro.getStatus()).toBe(403);
    expect(tentativas).toContainEqual({
      conta: { passwordResetRequiredAt: expect.any(Date) },
    });
  });

  it('travada: recusa a senha certa', async () => {
    const erro = await erroDe(
      logar(Role.USER, [], { travadaEm: segundosAtras(3600) }),
    );
    expect(erro.getStatus()).toBe(403);
  });

  it('travada, mas redefiniu depois: entra', async () => {
    const user = await logar(Role.USER, [], {
      travadaEm: segundosAtras(3600),
      senhaTrocadaEm: segundosAtras(60),
    });
    expect(user.id).toBe('u1');
  });

  it('senha redefinida depois dos erros: entra com a nova', async () => {
    const user = await logar(Role.USER, [], {
      falhas: falhasAte(3, 10),
      senhaTrocadaEm: segundosAtras(5),
    });
    expect(user.id).toBe('u1');
  });

  it('super admin liberou depois dos erros: entra', async () => {
    const user = await logar(Role.USER, [], {
      falhas: falhasAte(3, 10),
      liberadoEm: segundosAtras(5),
    });
    expect(user.id).toBe('u1');
  });

  it('Discord: avisa na falha que bloqueia e na que trava, não nas outras', async () => {
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.invalid/x';
    const enviadas: string[] = [];
    const chamada = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (_url, init: any) => {
        enviadas.push(JSON.parse(init.body).content);
        return { ok: true } as any;
      });
    for (const anteriores of [0, 1, 2, 3, 8]) {
      await erroDe(
        logar(Role.USER, [], {
          falhas: falhasAte(anteriores, 60),
          senhaDigitada: 'chute',
          contexto: { captchaFalhou: true },
        }),
      );
    }
    chamada.mockRestore();
    delete process.env.DISCORD_WEBHOOK_URL;
    expect(enviadas).toHaveLength(2);
    expect(enviadas[0]).toContain('bloqueado por 30 segundos');
    expect(enviadas[1]).toContain('até redefinir a senha');
  });

  describe('captcha a partir da 3ª', () => {
    const segredo = process.env.TURNSTILE_SECRET_KEY;
    beforeAll(() => (process.env.TURNSTILE_SECRET_KEY = 'chave'));
    afterAll(() => (process.env.TURNSTILE_SECRET_KEY = segredo));

    it('sem token: pede o captcha', async () => {
      const erro = await erroDe(
        logar(Role.USER, [], { falhas: falhasAte(3, 60) }),
      );
      expect(erro.getResponse()).toMatchObject({ captchaRequired: true });
    });

    it('widget não carregou no aparelho: entra', async () => {
      const user = await logar(Role.USER, [], {
        falhas: falhasAte(3, 60),
        contexto: { captchaFalhou: true },
      });
      expect(user.id).toBe('u1');
    });
  });
});
