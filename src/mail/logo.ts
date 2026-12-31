import * as path from 'path';

/**
 * A marca Purim dos e-mails, anexada inline (`cid:logo`) — os modelos a
 * referenciam no cabeçalho. Já vem sobre a cor da faixa: continua legível se
 * o aplicativo inverter as cores.
 */
export const LOGO_DO_EMAIL = [
  {
    filename: 'purim.png',
    path: path.join(
      process.cwd(),
      'src',
      'mail',
      'templates',
      'assets',
      'purim.png',
    ),
    cid: 'logo',
  },
];
