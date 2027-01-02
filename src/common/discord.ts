import { Logger } from '@nestjs/common';

const logger = new Logger('Discord');

/**
 * Nome de pessoa e afins numa mensagem do Discord: o cadastro é público, e o
 * nome poderia trazer link, menção ou formatação para enganar quem lê o aviso.
 */
export const limpo = (texto: string | null | undefined, max = 80) =>
  (texto ?? '')
    .replace(/[*_~`|<>[\]\\@#]/g, '')
    .replace(/:\/\//g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/**
 * Publica no canal de segurança do Discord. Só avisa: nada volta de lá para o
 * sistema. Sem `DISCORD_WEBHOOK_URL` fica desligado (ambiente local).
 *
 * Nunca lança: o Discord fora do ar não pode derrubar um login. Devolve se a
 * mensagem foi aceita, para quem quiser tentar de novo.
 */
export async function avisarDiscord(mensagem: string): Promise<boolean> {
  const url = process.env.DISCORD_WEBHOOK_URL;
  if (!url) return false;
  try {
    const resposta = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // 2000 é o teto do Discord; ninguém é mencionado pelo texto
      body: JSON.stringify({
        content: mensagem.slice(0, 2000),
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!resposta.ok) logger.warn(`Aviso recusado: ${resposta.status}`);
    return resposta.ok;
  } catch (erro) {
    // só o nome: a mensagem do erro pode trazer a URL, que é segredo
    logger.warn(`Aviso não enviado: ${erro?.name}`);
    return false;
  }
}
