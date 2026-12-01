import {
  captchaValido,
  situacaoDoLogin,
  travadaAteRedefinir,
  umaTentativaPorVez,
} from './protecao-de-login';

const MIN = 60 * 1000;
const agora = new Date('2026-09-28T12:00:00Z');

describe('situacaoDoLogin — degraus', () => {
  const SEG = 1000;
  /** `n` falhas, a mais nova há `ultimaHa` ms */
  const nFalhas = (n: number, ultimaHa: number) =>
    Array.from(
      { length: n },
      (_, i) => new Date(agora.getTime() - ultimaHa - i * MIN),
    );

  it('sem falhas, entra direto', () => {
    expect(situacaoDoLogin([], agora)).toEqual({
      bloqueadoAte: null,
      exigeCaptcha: false,
      exigeRedefinicao: false,
    });
  });

  it('duas falhas: nada ainda', () => {
    const s = situacaoDoLogin(nFalhas(2, SEG), agora);
    expect(s.bloqueadoAte).toBeNull();
    expect(s.exigeCaptcha).toBe(false);
  });

  it('3ª falha: bloqueia 30 s a partir dela e passa a pedir captcha', () => {
    const s = situacaoDoLogin(nFalhas(3, 10 * SEG), agora);
    expect(s.bloqueadoAte).toEqual(new Date(agora.getTime() + 20 * SEG));
    expect(s.exigeCaptcha).toBe(true);
  });

  it('passados os 30 s, segue pedindo captcha', () => {
    const s = situacaoDoLogin(nFalhas(3, 31 * SEG), agora);
    expect(s.bloqueadoAte).toBeNull();
    expect(s.exigeCaptcha).toBe(true);
  });

  it('4ª e 5ª: só captcha, sem bloqueio', () => {
    expect(situacaoDoLogin(nFalhas(4, SEG), agora).bloqueadoAte).toBeNull();
    expect(situacaoDoLogin(nFalhas(5, SEG), agora).bloqueadoAte).toBeNull();
  });

  it('6ª falha: bloqueia 5 min', () => {
    const s = situacaoDoLogin(nFalhas(6, MIN), agora);
    expect(s.bloqueadoAte).toEqual(new Date(agora.getTime() + 4 * MIN));
  });

  it('9ª falha: exige redefinir a senha', () => {
    expect(situacaoDoLogin(nFalhas(9, MIN), agora).exigeRedefinicao).toBe(true);
    expect(situacaoDoLogin(nFalhas(8, MIN), agora).exigeRedefinicao).toBe(
      false,
    );
  });
});

describe('travadaAteRedefinir', () => {
  const em = (m: number) => new Date(agora.getTime() - m * MIN);
  const conta = (travou: number, trocou?: number, liberou?: number) => ({
    passwordResetRequiredAt: em(travou),
    passwordChangedAt: trocou === undefined ? null : em(trocou),
    loginUnlockedAt: liberou === undefined ? null : em(liberou),
  });

  it('travada e nada depois: segue travada', () => {
    expect(travadaAteRedefinir(conta(10, 60))).toBe(true);
  });

  it('senha trocada ou liberada depois da trava: solta', () => {
    expect(travadaAteRedefinir(conta(10, 5))).toBe(false);
    expect(travadaAteRedefinir(conta(10, undefined, 5))).toBe(false);
  });
});

describe('captchaValido — só o token ruim barra', () => {
  const segredo = process.env.TURNSTILE_SECRET_KEY;
  const fetchOriginal = global.fetch;
  beforeAll(() => (process.env.TURNSTILE_SECRET_KEY = 'chave'));
  afterAll(() => {
    process.env.TURNSTILE_SECRET_KEY = segredo;
    global.fetch = fetchOriginal;
  });
  const cloudflare = (corpo: object) =>
    (global.fetch = jest
      .fn()
      .mockResolvedValue({ status: 200, json: async () => corpo }));

  it('token recusado pela Cloudflare: barra', async () => {
    cloudflare({ success: false, 'error-codes': ['invalid-input-response'] });
    expect(await captchaValido('t')).toBe(false);
  });

  it('chave errada no servidor: passa', async () => {
    cloudflare({ success: false, 'error-codes': ['invalid-input-secret'] });
    expect(await captchaValido('t')).toBe(true);
  });

  it('Cloudflare fora do ar: passa', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('timeout'));
    expect(await captchaValido('t')).toBe(true);
  });
});

describe('umaTentativaPorVez', () => {
  it('a segunda tentativa do mesmo documento, com a primeira em andamento: 409', async () => {
    let soltar!: () => void;
    const primeira = umaTentativaPorVez(
      '123',
      () => new Promise<void>((r) => (soltar = r)),
    );
    const segunda = await umaTentativaPorVez('123', async () => 'ok').catch(
      (e) => e,
    );
    expect(segunda.getStatus()).toBe(409);

    // outro documento não espera
    expect(await umaTentativaPorVez('456', async () => 'ok')).toBe('ok');

    soltar();
    await primeira;
    // terminada a primeira, libera
    expect(await umaTentativaPorVez('123', async () => 'ok')).toBe('ok');
  });

  it('libera mesmo quando a tentativa falha', async () => {
    await umaTentativaPorVez('789', async () => {
      throw new Error('senha errada');
    }).catch(() => null);
    expect(await umaTentativaPorVez('789', async () => 'ok')).toBe('ok');
  });
});
