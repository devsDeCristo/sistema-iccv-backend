import { avisarDiscord, limpo } from './discord';

describe('limpo', () => {
  it('nome de cadastro não leva menção, link, convite nem formatação', () => {
    expect(limpo("  Ana  D'Ávila (Sede) ")).toBe("Ana D'Ávila (Sede)");
    expect(limpo('@everyone **Ana**\n[x](https://mau.com)')).toBe(
      'everyone Ana x(httpsmau.com)',
    );
    expect(limpo('discord.gg/golpe')).toBe('discord.gggolpe');
    // inverte a leitura do texto
    expect(limpo('Ana\u202Egnp')).toBe('Anagnp');
  });

  it('não corta um caractere ao meio', () => {
    // letra fora do plano básico: ocupa duas posições na string
    expect(limpo('a'.repeat(79) + '𝒜b')).toBe('a'.repeat(79) + '𝒜');
  });
});

describe('fila do Discord', () => {
  let enviadas: string[];
  let responder: () => any;
  const respirar = () => new Promise((r) => setImmediate(r));
  const recusa = (status: number, retryAfter: string | null = null) => ({
    ok: false,
    status,
    headers: { get: () => retryAfter },
  });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    enviadas = [];
    responder = () => ({ ok: true });
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.invalid/segredo';
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init: any) => {
      const resposta = responder();
      if (resposta.ok) enviadas.push(JSON.parse(init.body).content);
      return resposta;
    });
  });
  afterEach(() => {
    process.env.DISCORD_WEBHOOK_URL = '';
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('rajada: nada se perde, em poucas mensagens dentro do teto', async () => {
    for (let i = 0; i < 100; i++) avisarDiscord(`bloqueio ${i};`);
    avisarDiscord('admin entrou');
    await respirar();
    const tudo = enviadas.join('\n');
    expect(tudo).toContain('bloqueio 99;');
    expect(tudo).toContain('admin entrou');
    expect(tudo.split('\n')).toHaveLength(101);
    expect(enviadas.length).toBeLessThan(6);
    expect(Math.max(...enviadas.map((m) => m.length))).toBeLessThanOrEqual(
      2000,
    );
  });

  it.each([
    ['limite do Discord', () => recusa(429, '3'), 3000],
    ['Discord com erro', () => recusa(503), 60_000],
    [
      'sem internet',
      () => {
        throw new Error('fora');
      },
      60_000,
    ],
  ])('%s: espera e entrega depois', async (_caso, falhar, espera) => {
    responder = falhar;
    avisarDiscord('admin entrou');
    await respirar();
    responder = () => ({ ok: true });
    jest.advanceTimersByTime(espera - 1);
    await respirar();
    expect(enviadas).toHaveLength(0);
    jest.advanceTimersByTime(1);
    await respirar();
    expect(enviadas).toHaveLength(1);
  });

  it('recusa definitiva não trava os próximos', async () => {
    responder = () => recusa(400);
    avisarDiscord('inválida');
    await respirar();
    responder = () => ({ ok: true });
    avisarDiscord('admin entrou');
    await respirar();
    expect(enviadas).toHaveLength(1);
    expect(enviadas[0]).toContain('admin entrou');
  });

  it('sem a URL, não faz nada', async () => {
    process.env.DISCORD_WEBHOOK_URL = '';
    avisarDiscord('x');
    await respirar();
    expect(fetch).not.toHaveBeenCalled();
  });
});
