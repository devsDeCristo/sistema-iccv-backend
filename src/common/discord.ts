import { Logger } from '@nestjs/common';

const logger = new Logger('Discord');

/** Teto do Discord para uma mensagem */
const TETO = 2000;
const FILA_MAXIMA = 500;
const ESPERA_MS = 60_000;
const ESPERA_MAXIMA_MS = 10 * ESPERA_MS;

/** Corta por caractere inteiro: emoji partido ao meio invalida a mensagem */
const cortar = (texto: string, max: number) =>
  Array.from(texto).slice(0, max).join('');

/**
 * Nome de pessoa e afins numa mensagem do Discord: o cadastro é público, e o
 * nome poderia trazer link, convite, menção ou formatação para enganar quem lê
 * o aviso. Só passam letra, número e a pontuação comum em nomes.
 */
export const limpo = (texto: string | null | undefined, max = 80) =>
  cortar(
    (texto ?? '')
      .replace(/\s+/g, ' ')
      .replace(/[^\p{L}\p{M}\p{N} .,'’()&-]/gu, '')
      .trim(),
    max,
  );

// shortcut: fila na memória do processo — o que não saiu se perde se a API
// reiniciar; vira tabela no banco se algum aviso não puder se perder
const fila: string[] = [];
let enviando = false;

/**
 * Publica no canal de segurança do Discord. Só avisa: nada volta de lá para o
 * sistema. Sem `DISCORD_WEBHOOK_URL` fica desligado (ambiente local).
 *
 * Não lança e não faz ninguém esperar. Passa por uma fila porque o Discord
 * limita as mensagens por minuto: sem ela, uma rajada de bloqueios provocada
 * de propósito engoliria o aviso de um admin entrando.
 */
export function avisarDiscord(mensagem: string): void {
  if (!process.env.DISCORD_WEBHOOK_URL) return;
  if (fila.length >= FILA_MAXIMA) {
    logger.warn('Fila cheia: aviso descartado');
    return;
  }
  // a hora vai no texto (o Discord mostra no fuso de quem lê): o aviso que
  // esperou na fila diria a hora da entrega
  const quando = Math.floor(Date.now() / 1000);
  fila.push(cortar(`<t:${quando}:t> ${mensagem}`, TETO / 2));
  void esvaziar();
}

/** Um envio por vez; o que se acumulou enquanto isso vai junto no próximo */
async function esvaziar() {
  if (enviando) return;
  enviando = true;
  while (fila.length) {
    let texto = fila[0];
    let quantas = 1;
    while (
      quantas < fila.length &&
      texto.length + fila[quantas].length < TETO
    ) {
      texto += `\n${fila[quantas++]}`;
    }
    const espera = await enviar(texto);
    if (espera) {
      await new Promise((seguir) => setTimeout(seguir, espera).unref());
    } else {
      fila.splice(0, quantas);
    }
  }
  enviando = false;
}

/** Quanto esperar para tentar de novo; 0 quando não há mais o que fazer */
async function enviar(texto: string): Promise<number> {
  try {
    const resposta = await fetch(process.env.DISCORD_WEBHOOK_URL ?? '', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // ninguém é mencionado pelo texto
      body: JSON.stringify({ content: texto, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(5000),
    });
    if (resposta.ok) return 0;
    logger.warn(`Aviso recusado: ${resposta.status}`);
    if (resposta.status === 429) {
      const segundos = Number(resposta.headers.get('retry-after'));
      return Math.min(segundos * 1000 || ESPERA_MS, ESPERA_MAXIMA_MS);
    }
    // recusa definitiva (URL errada, mensagem inválida): insistir travaria a
    // fila nesta mensagem para sempre
    return resposta.status < 500 ? 0 : ESPERA_MS;
  } catch (erro) {
    // só o nome: a mensagem do erro pode trazer a URL, que é segredo
    logger.warn(`Aviso não enviado: ${erro?.name}`);
    return ESPERA_MS;
  }
}
