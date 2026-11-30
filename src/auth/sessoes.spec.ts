import { SessionEndReason } from '@prisma/client';
import {
  conferirSessao,
  encerrarSessoes,
  esquecerSessoes,
  paginaValida,
  RECONFERIR_MS,
} from './sessoes';

/** Um banco de mentira com uma sessão, o bastante para o fluxo */
function banco(linha: Record<string, any>) {
  const db = {
    linha,
    leituras: 0,
    escritas: [] as any[],
    userSession: {
      findUnique: jest.fn(async () => {
        db.leituras += 1;
        return db.linha;
      }),
      findMany: jest.fn(async () => (db.linha.endedAt ? [] : [{ id: 's1' }])),
      updateMany: jest.fn(async ({ data }: any) => {
        if (db.linha.endedAt && !data.endedAt) return { count: 0 };
        db.escritas.push(data);
        if (data.endedAt) Object.assign(db.linha, data);
        return { count: 1 };
      }),
      update: jest.fn(async () => ({})),
    },
  };
  return db;
}

const aberta = () => ({
  userId: 'u1',
  endedAt: null,
  endReason: null,
  expiresAt: new Date(Date.now() + 3_600_000),
  ips: ['1.1.1.1'],
  userAgents: ['UA'],
  lastIp: '1.1.1.1',
  lastUserAgent: 'UA',
  lastPath: null,
});

const ctx = { ip: '1.1.1.1', userAgent: 'UA' };

describe('sessões', () => {
  beforeEach(esquecerSessoes);

  it('a primeira requisição lê o banco; as seguintes, dentro do minuto, não', async () => {
    const db = banco(aberta());
    const t = Date.now();
    await conferirSessao(db as any, 's1', 'u1', ctx, t);
    await conferirSessao(db as any, 's1', 'u1', ctx, t + 1000);
    expect(db.leituras).toBe(1);
    expect(db.escritas).toHaveLength(0);
    await conferirSessao(db as any, 's1', 'u1', ctx, t + RECONFERIR_MS);
    expect(db.escritas).toHaveLength(1);
  });

  it('IP novo grava na hora, sem esperar o minuto', async () => {
    const db = banco(aberta());
    const t = Date.now();
    await conferirSessao(db as any, 's1', 'u1', ctx, t);
    await conferirSessao(
      db as any,
      's1',
      'u1',
      { ...ctx, ip: '2.2.2.2' },
      t + 1,
    );
    expect(db.escritas[0]).toMatchObject({
      ips: { push: '2.2.2.2' },
      lastIp: '2.2.2.2',
    });
  });

  it('token de outra pessoa com o sid não passa', async () => {
    const db = banco(aberta());
    await expect(
      conferirSessao(db as any, 's1', 'outro', ctx),
    ).rejects.toMatchObject({
      status: 401,
    });
  });

  it('encerrada neste processo cai na hora, com o motivo', async () => {
    const db = banco(aberta());
    const t = Date.now();
    await conferirSessao(db as any, 's1', 'u1', ctx, t);
    await encerrarSessoes(
      db as any,
      { ids: ['s1'] },
      SessionEndReason.ADMIN,
      'dev',
    );
    await expect(
      conferirSessao(db as any, 's1', 'u1', ctx, t + 1),
    ).rejects.toMatchObject({
      status: 401,
      response: { code: 'SESSAO_ENCERRADA', motivo: 'ADMIN' },
    });
  });

  it('encerrada em outro processo cai na reconferência do minuto', async () => {
    const db = banco(aberta());
    const t = Date.now();
    await conferirSessao(db as any, 's1', 'u1', ctx, t);
    db.linha.endedAt = new Date();
    db.linha.endReason = SessionEndReason.BLOCKED;
    await conferirSessao(db as any, 's1', 'u1', ctx, t + 1000);
    await expect(
      conferirSessao(db as any, 's1', 'u1', ctx, t + RECONFERIR_MS),
    ).rejects.toMatchObject({
      status: 401,
      response: { code: 'CONTA_BLOQUEADA' },
    });
  });

  it('troca de senha mantém a sessão de quem trocou', async () => {
    const db = banco(aberta());
    const n = await encerrarSessoes(
      db as any,
      { userId: 'u1', exceto: 's1' },
      SessionEndReason.PASSWORD_CHANGED,
    );
    expect(n).toBe(0);
    expect(db.linha.endedAt).toBeNull();
  });

  it('página: só o caminho, sem query', () => {
    expect(paginaValida('/admin/eventos?x=1#a')).toBe('/admin/eventos');
    expect(paginaValida('https://fora.com')).toBeNull();
    expect(paginaValida(undefined)).toBeNull();
  });
});

describe('sessões — corrida com o encerramento', () => {
  beforeEach(esquecerSessoes);

  it('leitura que começou antes do encerramento não entra na memória como válida', async () => {
    const db = banco(aberta());
    // o banco responde a sessão aberta, mas o encerramento acontece enquanto
    // a resposta está a caminho
    db.userSession.findUnique.mockImplementationOnce(async () => {
      const linha = { ...db.linha };
      await encerrarSessoes(db as any, { ids: ['s1'] }, SessionEndReason.ADMIN, 'dev');
      return linha;
    });
    await expect(conferirSessao(db as any, 's1', 'u1', ctx)).rejects.toMatchObject({ status: 401 });
    // e as seguintes também não passam pela memória
    await expect(conferirSessao(db as any, 's1', 'u1', ctx)).rejects.toMatchObject({ status: 401 });
  });
});
