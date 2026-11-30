jest.mock('./baileys.loader', () => ({
  loadBaileys: async () => ({
    BufferJSON: { replacer: undefined, reviver: undefined },
    initAuthCreds: () => ({ registered: false }),
    proto: { Message: { AppStateSyncKeyData: { fromObject: (v: any) => v } } },
  }),
}));

import {
  hasStoredCredentials,
  useDatabaseAuthState,
} from './whatsapp-auth.store';

/**
 * A sessão do WhatsApp vai cifrada para o banco: em claro, um dump tomava o
 * número da igreja. As linhas antigas, em claro, continuam legíveis e saem
 * cifradas na primeira leitura — ninguém precisa parear de novo.
 */
describe('sessão do WhatsApp cifrada no banco', () => {
  const chaveAntes = process.env.PAYMENT_CREDENTIALS_KEY;
  beforeAll(() => {
    process.env.PAYMENT_CREDENTIALS_KEY = Buffer.alloc(32, 7).toString(
      'base64',
    );
  });
  afterAll(() => {
    process.env.PAYMENT_CREDENTIALS_KEY = chaveAntes;
  });

  const banco = () => {
    const linhas = new Map<string, string>();
    const k = (churchId: string, id: string) => `${churchId}/${id}`;
    const prisma = {
      whatsappAuth: {
        findUnique: async ({ where: { churchId_id: c } }: any) => {
          const data = linhas.get(k(c.churchId, c.id));
          return data ? { churchId: c.churchId, id: c.id, data } : null;
        },
        upsert: async ({ where: { churchId_id: c }, update }: any) =>
          linhas.set(k(c.churchId, c.id), update.data),
        findMany: async () => [],
        deleteMany: async () => undefined,
      },
    };
    return { prisma: prisma as any, linhas, k };
  };

  it('linha antiga em claro: lê e regrava cifrada', async () => {
    const { prisma, linhas, k } = banco();
    linhas.set(k('ig', 'creds'), JSON.stringify({ registered: true }));

    const { state } = await useDatabaseAuthState(prisma, 'ig');

    expect(state.creds).toMatchObject({ registered: true });
    expect(linhas.get(k('ig', 'creds'))).toMatch(/^v\d+\./);
    expect(linhas.get(k('ig', 'creds'))).not.toContain('registered');
  });

  it('grava cifrado e lê de volta', async () => {
    const { prisma, linhas, k } = banco();
    const { state, saveCreds } = await useDatabaseAuthState(prisma, 'ig');
    (state.creds as any).registered = true;
    await saveCreds();

    expect(linhas.get(k('ig', 'creds'))).toMatch(/^v\d+\./);
    await expect(hasStoredCredentials(prisma, 'ig')).resolves.toBe(true);
  });

  it('o envelope é da igreja: o de outra não abre aqui', async () => {
    const { prisma, linhas, k } = banco();
    const { state, saveCreds } = await useDatabaseAuthState(prisma, 'ig-a');
    (state.creds as any).registered = true;
    await saveCreds();
    linhas.set(k('ig-b', 'creds'), linhas.get(k('ig-a', 'creds'))!);

    await expect(hasStoredCredentials(prisma, 'ig-b')).rejects.toThrow();
  });
});
