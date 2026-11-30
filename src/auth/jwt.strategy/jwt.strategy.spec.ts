import { JwtStrategy } from './jwt.strategy';

describe('JwtStrategy', () => {
  it('recusa token sem sessão (emitido antes do controle de sessões)', async () => {
    process.env.JWT_SECRET ??= 'teste';
    const strategy = new JwtStrategy({} as never);
    await expect(
      strategy.validate({ headers: {} }, { sub: 'u1' }),
    ).rejects.toMatchObject({ status: 401 });
  });
});
