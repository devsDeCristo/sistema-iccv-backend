/**
 * As origens que o navegador pode usar para falar com a API (HTTP e o socket
 * do check-in): o site (`URL_FRONTEND`) e as de `CORS_ORIGINS`, separadas por
 * vírgula. Fora de produção vale qualquer uma, para o front local.
 *
 * Até 30/11/2026 qualquer origem era aceita, com credenciais. O app e os
 * gateways não mandam `Origin` e não passam por esta regra.
 */
export function origensPermitidas(): string[] | true {
  if (process.env.NODE_ENV !== 'production') return true;

  return [
    process.env.URL_FRONTEND,
    ...(process.env.CORS_ORIGINS ?? '').split(','),
  ]
    .map((origem) => origem?.trim().replace(/\/$/, ''))
    .filter((origem): origem is string => !!origem);
}
