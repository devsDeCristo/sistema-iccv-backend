import { LoginMethod } from '@prisma/client';
import { AuthService } from 'src/auth/auth.service';
import { Role } from 'src/auth/roles';
import { limpo } from 'src/common/discord';
import { UserService } from 'src/user/user.service';
import { Alerta } from './alertas-de-sessao';
import {
  AlertasNoDiscordService,
  vaiParaODiscord,
} from './alertas-no-discord.service';

const enviadas: string[] = [];
let resposta: () => Promise<any>;

beforeEach(() => {
  enviadas.length = 0;
  resposta = async () => ({ ok: true, status: 204 });
  process.env.DISCORD_WEBHOOK_URL = 'https://discord.invalid/segredo';
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init: any) => {
    enviadas.push(JSON.parse(init.body).content);
    return resposta();
  });
});
afterEach(() => {
  delete process.env.DISCORD_WEBHOOK_URL;
  jest.restoreAllMocks();
});

const alerta = (p: Partial<Alerta> = {}): Alerta => ({
  nivel: 'alta',
  tipo: 'varredura_cpf',
  titulo: 'Varredura de CPF',
  detalhe: '1.1.1.1 tentou 10 documentos',
  alvo: '1.1.1.1',
  ...p,
});

describe('o que vai para o Discord', () => {
  it('alto sempre; médio comum só de admin; baixo nunca', () => {
    expect(vaiParaODiscord(alerta())).toBe(true);
    const ipNovo = alerta({ nivel: 'media', tipo: 'ip_novo' });
    expect(vaiParaODiscord(ipNovo, Role.USER)).toBe(false);
    expect(vaiParaODiscord(ipNovo, Role.ADMIN)).toBe(true);
    expect(
      vaiParaODiscord(alerta({ nivel: 'media', tipo: 'bloqueada_tentou' })),
    ).toBe(true);
    expect(
      vaiParaODiscord(alerta({ nivel: 'baixa', tipo: 'ip_mudou' }), Role.DEV),
    ).toBe(false);
    expect(vaiParaODiscord(alerta({ tipo: 'login_travado' }))).toBe(false);
  });

  it('nome de cadastro não leva menção, link nem formatação', () => {
    expect(limpo('@everyone **Ana**\n[x](https://mau.com)')).toBe(
      'everyone Ana x(https mau.com)',
    );
  });
});

describe('alertas do painel', () => {
  const montar = (alertas: Alerta[]) =>
    new AlertasNoDiscordService({
      painel: async () => ({
        alertas: alertas.map((a) => ({ ...a, user: null })),
      }),
    } as any);

  it('avisa uma vez, mesmo com a contagem mudando, e de novo após 24h', async () => {
    const lista = [alerta()];
    const servico = montar(lista);
    await servico.enviarNovos(0);
    lista[0] = alerta({ detalhe: '1.1.1.1 tentou 50 documentos' });
    await servico.enviarNovos(60_000);
    expect(enviadas).toHaveLength(1);

    lista.push(alerta({ alvo: '2.2.2.2' }));
    await servico.enviarNovos(120_000);
    expect(enviadas).toHaveLength(2);

    await servico.enviarNovos(24 * 60 * 60 * 1000);
    expect(enviadas).toHaveLength(3);
  });

  it('o que o Discord recusou vai na próxima rodada', async () => {
    const servico = montar([alerta()]);
    resposta = async () => ({ ok: false, status: 429 });
    await servico.enviarNovos(0);
    resposta = async () => ({ ok: true, status: 204 });
    await servico.enviarNovos(60_000);
    await servico.enviarNovos(120_000);
    expect(enviadas).toHaveLength(2);
  });

  it('muitos de uma vez: uma mensagem só, dentro do teto', async () => {
    const muitos = Array.from({ length: 30 }, (_, i) =>
      alerta({ alvo: `ip-${i}`, detalhe: 'x'.repeat(900) }),
    );
    await montar(muitos).enviarNovos();
    expect(enviadas).toHaveLength(1);
    expect(enviadas[0].length).toBeLessThan(2000);
    expect(enviadas[0]).toContain('mais 24');
  });
});

describe('login e bloqueio', () => {
  const entrar = async (role: number, method?: LoginMethod) => {
    const prisma = {
      userSession: { create: jest.fn().mockResolvedValue({ id: 's1' }) },
      eventTreasurer: { findMany: jest.fn().mockResolvedValue([]) },
      eventAdmin: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const auth = new AuthService(
      {} as any,
      { sign: () => 'token' } as any,
      prisma as any,
    );
    return auth.login(
      {
        id: 'u1',
        fullName: 'Ana',
        role,
        churchRoles: [{ role: Role.ADMIN, church: { name: 'Sede' } }],
      },
      { ip: '1.1.1.1' },
      method,
    );
  };

  it('dev, super admin e admin avisam; tesouraria e usuário não', async () => {
    await entrar(Role.DEV);
    await entrar(Role.SUPER_ADMIN, LoginMethod.GOOGLE);
    await entrar(Role.ADMIN);
    await entrar(Role.TESOURARIA);
    await entrar(Role.USER);
    expect(enviadas).toHaveLength(3);
    expect(enviadas[0]).toContain('**Dev** entrou no sistema: **Ana**');
    expect(enviadas[1]).toContain('Pelo Google');
    expect(enviadas[2]).toContain('— Sede');
  });

  it('Discord fora do ar ou lento não segura o login', async () => {
    resposta = () => Promise.reject(new Error('fora'));
    expect((await entrar(Role.DEV)).access_token).toBe('token');
    resposta = () => new Promise(() => undefined);
    expect((await entrar(Role.DEV)).access_token).toBe('token');
  });

  it('bloquear a conta avisa quem e por quem, sem o motivo', async () => {
    const pessoas = {
      dev: { id: 'dev', role: Role.DEV, fullName: 'Davi' },
      u1: { id: 'u1', role: Role.USER, fullName: 'Ana' },
    };
    const prisma = {
      user: { findUnique: async ({ where }: any) => pessoas[where.id] },
      userBlock: { upsert: jest.fn() },
      userSession: { findMany: async () => [] },
    };
    const users = new UserService(prisma as any, {} as any, {} as any);
    await users.bloquear('u1', 'motivo interno', 'dev');
    expect(enviadas).toEqual([
      '⛔ Conta bloqueada: **Ana** (Usuário), por Davi',
    ]);
  });
});
