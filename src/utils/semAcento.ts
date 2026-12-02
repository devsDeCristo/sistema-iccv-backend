import { Prisma } from '@prisma/client';

/** O que o `translate` do Postgres troca: o Prisma não ignora acento, e o
 * `unaccent` não está instalado */
export const COM_ACENTO = 'áàâãäéèêëíìîïóòôõöúùûüçñ';
export const SEM_ACENTO = 'aaaaaeeeeiiiiooooouuuucn';

/** "Félix" → "felix": o lado do texto digitado, para comparar com o banco */
export const semAcento = (texto: string) =>
  texto.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** O nome da pessoa sem acento e em minúsculas, no SQL (tabela `users`) */
export const nomeSemAcentoSql = Prisma.sql`translate(lower("fullName"), ${COM_ACENTO}, ${SEM_ACENTO})`;
