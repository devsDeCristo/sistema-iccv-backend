import { origemDaRequisicao } from './request.context';

/**
 * O registro de atividades mostra o que as pessoas fizeram (sessão) e o que
 * não devia ter acontecido. A origem de cada escrita decide isso.
 */
describe('origem da escrita', () => {
  it('com sessão é atividade de pessoa, em qualquer rota', () => {
    expect(origemDaRequisicao('PUT /events/:idEvent', 'sid')).toBe('SESSION');
  });

  it('fluxos públicos previstos', () => {
    for (const rota of [
      'POST /users',
      'POST /auth/login',
      'POST /auth/google',
      'POST /auth/password/forgot',
      'POST /auth/password/verify-code',
      'POST /auth/password/reset',
    ]) {
      expect(origemDaRequisicao(rota, undefined)).toBe('PUBLIC');
    }
  });

  it('retorno de gateway', () => {
    expect(origemDaRequisicao('POST /webhooks/pagbank/payments', undefined)).toBe('WEBHOOK');
  });

  it('escrita sem sessão em qualquer outra rota é anomalia', () => {
    expect(origemDaRequisicao('PUT /events/:idEvent', undefined)).toBe('UNEXPECTED');
    expect(origemDaRequisicao('POST /users/panel', undefined)).toBe('UNEXPECTED');
    expect(origemDaRequisicao(undefined, undefined)).toBe('UNEXPECTED');
  });
});
