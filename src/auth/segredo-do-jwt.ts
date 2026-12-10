import { Logger } from '@nestjs/common';

/** Abaixo disso, um HS256 se quebra offline a partir de qualquer token emitido */
const TAMANHO_MINIMO = 32;
let avisado = false;

/**
 * O segredo que assina e confere as sessões. Sem ele a API não sobe.
 *
 * Até 12/2026 os módulos caíam em `'default_secret'` quando a variável
 * faltava: um deploy sem ela passaria a assinar com um segredo que está no
 * repositório. Lido na injeção (`registerAsync`), e não no import, para não
 * depender de quem carregou o `.env` primeiro.
 */
export function segredoDoJwt(): string {
  const segredo = process.env.JWT_SECRET;
  if (!segredo) {
    throw new Error('JWT_SECRET não configurado: a API não sobe sem ele');
  }
  if (segredo.length < TAMANHO_MINIMO && !avisado) {
    avisado = true;
    new Logger('Sessao').warn(
      `JWT_SECRET com menos de ${TAMANHO_MINIMO} caracteres: troque por um aleatório (openssl rand -hex 32)`,
    );
  }
  return segredo;
}
