import * as bcrypt from 'bcrypt';
import { avisarDiscord } from 'src/common/discord';
import { requestContext } from 'src/context/request.context';
import { conferirSenhaAtual } from './senha';

jest.mock('src/common/discord', () => ({
  ...jest.requireActual('src/common/discord'),
  avisarDiscord: jest.fn(),
}));
const avisos = jest.mocked(avisarDiscord);

describe('conferirSenhaAtual', () => {
  const user = { fullName: 'Ana', password: bcrypt.hashSync('certa', 4) };
  const tentar = (id: string, senha: string) =>
    conferirSenhaAtual(id, senha, user).then(
      () => 200,
      (e) => e.getStatus(),
    );
  beforeEach(() => avisos.mockClear());

  it('5º erro trava e avisa uma vez só, com o IP', async () => {
    await requestContext.run({ ip: '1.1.1.1' }, async () => {
      for (let i = 0; i < 4; i++) expect(await tentar('a', 'chute')).toBe(400);
      expect(avisos).not.toHaveBeenCalled();
      expect(await tentar('a', 'chute')).toBe(400);
      expect(await tentar('a', 'certa')).toBe(429);
      expect(await tentar('a', 'chute')).toBe(429);
    });
    expect(avisos).toHaveBeenCalledTimes(1);
    expect(avisos.mock.calls[0][0]).toContain('**Ana**');
    expect(avisos.mock.calls[0][0]).toContain('1.1.1.1');
  });

  it('chutes em paralelo: só um é conferido por vez', async () => {
    const respostas = await Promise.all(
      Array.from({ length: 20 }, () => tentar('b', 'chute')),
    );
    expect(respostas.filter((s) => s === 400)).toHaveLength(1);
    expect(respostas.filter((s) => s === 409)).toHaveLength(19);
  });

  it('acertar zera a contagem', async () => {
    for (let i = 0; i < 4; i++) await tentar('c', 'chute');
    expect(await tentar('c', 'certa')).toBe(200);
    for (let i = 0; i < 4; i++) await tentar('c', 'chute');
    expect(avisos).not.toHaveBeenCalled();
  });
});
