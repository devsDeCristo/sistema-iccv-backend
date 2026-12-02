import { SessionEndReason } from '@prisma/client';
import {
  conferirSessao,
  encerrarSessoes,
  esquecerSessoes,
  INATIVIDADE_MS,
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
        if (data.expiresAt) db.linha.expiresAt = data.expiresAt;
        return { count: 1 };
      }),
      update: jest.fn(async () => ({})),
    },
  };
  return db;
}

const aberta = () => ({
  userId: 'u1',
  createdAt: new Date(),
  endedAt: null,
  endReason: null,
  // como sai do login: 2h de inatividade pela frente
  expiresAt: new Date(Date.now() + INATIVIDADE_MS),
  ips: ['1.1.1.1'],
  userAgents: ['UA'],
  lastIp: '1.1.1.1',
  lastUserAgent: 'UA',
  lastPath: null,
  lastSeenAt: new Date(),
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

  it('voltando à memória, grava o último acesso se ele tem mais de 1 min', async () => {
    const t = Date.now();
    const db = banco({ ...aberta(), lastSeenAt: new Date(t - 30 * 60_000) });
    await conferirSessao(db as any, 's1', 'u1', ctx, t);
    expect(db.escritas).toHaveLength(1);
    expect(db.escritas[0].lastSeenAt).toEqual(new Date(t));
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

  it('pânico: só as sessões em uso, e nunca a de quem pede', async () => {
    const db = banco(aberta());
    // a única aberta é a de quem pede: nada cai
    expect(
      await encerrarSessoes(
        db as any,
        { todas: true, exceto: 's1' },
        SessionEndReason.ADMIN,
        'dev',
      ),
    ).toBe(0);
    const { where } = (db.userSession.findMany as jest.Mock).mock.calls[0][0];
    expect(where).toMatchObject({
      endedAt: null,
      expiresAt: { gt: expect.any(Date) },
    });
    expect(
      await encerrarSessoes(
        db as any,
        { todas: true, exceto: 'outra' },
        SessionEndReason.ADMIN,
        'dev',
      ),
    ).toBe(1);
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

  describe('inatividade', () => {
    const MIN = 60_000;
    const recemAberta = (t: number) => ({
      ...aberta(),
      createdAt: new Date(t),
      lastSeenAt: new Date(t),
      expiresAt: new Date(t + INATIVIDADE_MS),
    });
    const inativa = {
      response: { code: 'SESSAO_ENCERRADA', motivo: 'INATIVIDADE' },
    };

    it('requisição automática, sem ninguém mexer na tela, não segura a sessão', async () => {
      const t = Date.now();
      const db = banco(recemAberta(t));
      await conferirSessao(db as any, 's1', 'u1', ctx, t);
      // as notificações a cada minuto, com a tela parada desde o login
      for (let m = 1; m < 120; m += 1) {
        await conferirSessao(
          db as any,
          's1',
          'u1',
          { ...ctx, inativo: String(m * 60) },
          t + m * MIN,
        );
      }
      await expect(
        conferirSessao(
          db as any,
          's1',
          'u1',
          { ...ctx, inativo: '7200' },
          t + 120 * MIN,
        ),
      ).rejects.toMatchObject(inativa);
      // voltar a mexer depois das 2h não ressuscita
      await expect(
        conferirSessao(
          db as any,
          's1',
          'u1',
          { ...ctx, inativo: '0' },
          t + 121 * MIN,
        ),
      ).rejects.toMatchObject(inativa);
    });

    it('mexer na tela empurra o vencimento, e o banco recebe no minuto', async () => {
      const t = Date.now();
      const db = banco(recemAberta(t));
      await conferirSessao(db as any, 's1', 'u1', ctx, t);
      await conferirSessao(
        db as any,
        's1',
        'u1',
        { ...ctx, inativo: '0' },
        t + 100 * MIN,
      );
      expect(db.escritas.at(-1).expiresAt).toEqual(
        new Date(t + 100 * MIN + INATIVIDADE_MS),
      );
      // outra aba, parada há muito, não puxa o vencimento para trás
      await conferirSessao(
        db as any,
        's1',
        'u1',
        { ...ctx, inativo: '9999' },
        t + 150 * MIN,
      );
      await conferirSessao(db as any, 's1', 'u1', ctx, t + 219 * MIN);
    });

    it('sem o cabeçalho (app, socket), a requisição conta como uso', async () => {
      const t = Date.now();
      const db = banco(recemAberta(t));
      for (let m = 0; m <= 180; m += 30) {
        await conferirSessao(db as any, 's1', 'u1', ctx, t + m * MIN);
      }
    });

    it('o uso não passa das 24h do token', async () => {
      const t = Date.now();
      const db = banco(recemAberta(t));
      for (let h = 0; h < 24; h += 1) {
        await conferirSessao(
          db as any,
          's1',
          'u1',
          { ...ctx, inativo: '0' },
          t + h * 60 * MIN,
        );
      }
      await expect(
        conferirSessao(
          db as any,
          's1',
          'u1',
          { ...ctx, inativo: '0' },
          t + 24 * 60 * MIN,
        ),
      ).rejects.toMatchObject({
        response: { code: 'SESSAO_ENCERRADA', motivo: null },
      });
    });

    it('vencida no banco (outro processo, ou fora da memória) cai com o motivo', async () => {
      const t = Date.now();
      const db = banco({
        ...recemAberta(t - 3 * 60 * MIN),
        expiresAt: new Date(t - MIN),
      });
      await expect(
        conferirSessao(db as any, 's1', 'u1', ctx, t),
      ).rejects.toMatchObject(inativa);
    });
  });
});
