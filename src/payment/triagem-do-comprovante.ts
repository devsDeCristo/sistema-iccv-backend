import { recebedorEIdentificador } from 'src/gateways/core/pix-estatico';

/**
 * Triagem do comprovante do Pix estático (inscrição só com pagamento).
 *
 * Nenhum gateway sabe deste Pix — o dinheiro cai direto no banco da igreja —,
 * então nada aqui confirma pagamento: todo comprovante vira "pago – ação
 * necessária" do mesmo jeito. A leitura só separa, para a tesouraria, o
 * comprovante que fecha (código da transação, valor, recebedor) do que não
 * fecha ou não deu para ler. Pega a fraude preguiçosa (comprovante
 * reaproveitado, de outro valor, de outra conta, de antes do QR); a forjada
 * com cuidado só o extrato do banco desmente.
 */
export interface Triagem {
  /** Deu para tirar texto do arquivo */
  lido: boolean;
  /** O código da transação (E2E) achado no texto */
  e2e: string | null;
  valorConfere: boolean;
  recebedorConfere: boolean;
  /** O identificador do nosso QR apareceu: amarra o comprovante a esta cobrança */
  identificadorConfere: boolean;
  /** Tudo o que dá para conferir conferiu */
  consistente: boolean;
  motivos: string[];
  em: string;
}

export interface ContextoDaTriagem {
  /** O que o QR cobrou (sem taxa: o Pix estático não tem) */
  valorEmCentavos: number | null;
  /** Quando o QR foi gerado: comprovante anterior a isto não é deste pagamento */
  geradoEm: Date;
  /** O código Pix do QR, de onde saem o recebedor e o identificador */
  codigoPix: string | null;
}

/** Folga entre o relógio do banco e o nosso */
const FOLGA = 10 * 60 * 1000;

/** Maiúsculas, sem acento e sem nada além de letras e números */
const compactar = (texto: string) =>
  texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

/**
 * O código E2E do Bacen: `E` + ISPB do banco pagador (8 dígitos) + data e hora
 * em UTC (`AAAAMMDDHHmm`) + 11 letras ou números — 32 no total. O OCR quebra
 * linha no meio, por isso a busca é no texto sem espaços.
 */
export function extrairE2E(texto: string): { codigo: string; em: Date } | null {
  const candidatos =
    texto.replace(/\s+/g, '').match(/E\d{20}[A-Za-z0-9]{11}/g) ?? [];

  for (const codigo of candidatos) {
    const [ano, mes, dia, hora, minuto] = [
      codigo.slice(9, 13),
      codigo.slice(13, 15),
      codigo.slice(15, 17),
      codigo.slice(17, 19),
      codigo.slice(19, 21),
    ].map(Number);
    const em = new Date(Date.UTC(ano, mes - 1, dia, hora, minuto));
    // a data tem que existir de verdade (o Date aceita 31/02 e vira março)
    if (
      ano >= 2020 &&
      em.getUTCMonth() === mes - 1 &&
      em.getUTCDate() === dia &&
      hora < 24 &&
      minuto < 60
    ) {
      return { codigo: codigo.toUpperCase(), em };
    }
  }
  return null;
}

/** Os valores em reais escritos no texto ("R$ 1.250,00", "250,00"), em centavos */
export function valoresEmCentavos(texto: string): number[] {
  return (texto.match(/\d{1,3}(?:\.\d{3})*,\d{2}\b|\d+,\d{2}\b/g) ?? []).map(
    (valor) =>
      Math.round(Number(valor.replace(/\./g, '').replace(',', '.')) * 100),
  );
}

/**
 * A conferência em si, sobre o texto já lido. Pura: é o que os testes
 * exercitam, sem OCR.
 */
export function analisarComprovante(
  texto: string,
  contexto: ContextoDaTriagem,
  e2eJaUsado: boolean,
  agora = new Date(),
): Triagem {
  const lido = compactar(texto).length >= 20;
  const motivos: string[] = [];
  if (!lido) motivos.push('Não foi possível ler o comprovante');

  const e2e = lido ? extrairE2E(texto) : null;
  if (lido && !e2e) motivos.push('Código da transação não encontrado');
  if (e2e && e2e.em.getTime() < contexto.geradoEm.getTime() - FOLGA) {
    motivos.push('O pagamento é de antes do QR desta inscrição');
  }
  if (e2e && e2e.em.getTime() > agora.getTime() + FOLGA) {
    motivos.push('A data do código da transação está no futuro');
  }
  if (e2eJaUsado) {
    motivos.push('Este código da transação já foi usado em outro pagamento');
  }

  const valorConfere =
    contexto.valorEmCentavos !== null &&
    valoresEmCentavos(texto).includes(contexto.valorEmCentavos);
  if (lido && !valorConfere) motivos.push('O valor não confere');

  const { recebedor, identificador } = recebedorEIdentificador(
    contexto.codigoPix,
  );
  const textoCompacto = compactar(texto);
  const recebedorConfere =
    !!recebedor && textoCompacto.includes(compactar(recebedor));
  if (lido && !recebedorConfere) motivos.push('O recebedor não confere');

  const identificadorConfere =
    !!identificador && textoCompacto.includes(compactar(identificador));

  return {
    lido,
    e2e: e2e?.codigo ?? null,
    valorConfere,
    recebedorConfere,
    identificadorConfere,
    consistente: lido && !!e2e && motivos.length === 0,
    motivos,
    em: agora.toISOString(),
  };
}

/** O texto do comprovante: PDF pelo texto que ele já tem; imagem pelo OCR */
async function lerTexto(arquivo: Buffer, tipo: string): Promise<string> {
  // carregados só aqui: são pesados, e quase nenhuma requisição precisa deles
  if (tipo === 'application/pdf') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { PDFParse } = require('pdf-parse');
    const leitor = new PDFParse({ data: arquivo });
    try {
      return (await leitor.getText()).text ?? '';
    } finally {
      await leitor.destroy();
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createWorker } = require('tesseract.js');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const portugues = require('@tesseract.js-data/por');
  // o idioma vem do pacote instalado: nada é baixado em produção
  const leitor = await createWorker('por', 1, {
    langPath: portugues.langPath,
    gzip: portugues.gzip,
    cacheMethod: 'none',
    // sem isto o tesseract lança a falha fora da promise e derruba o processo
    // (imagem corrompida enviada por qualquer pessoa); a promise já rejeita
    errorHandler: () => undefined,
  });
  try {
    return (await leitor.recognize(arquivo)).data.text ?? '';
  } finally {
    await leitor.terminate();
  }
}

/**
 * Lê o comprovante e confere. `jaUsado` diz se o código da transação já
 * aparece em outro pagamento (quem chama conhece o banco). Arquivo que não se
 * deixa ler não é erro: vira triagem "não lido", e a tesouraria confere.
 */
export async function triarComprovante(
  arquivo: Buffer,
  tipo: string,
  contexto: ContextoDaTriagem & {
    jaUsado: (e2e: string) => Promise<boolean>;
  },
): Promise<Triagem> {
  let texto = '';
  try {
    texto = await lerTexto(arquivo, tipo);
  } catch {
    texto = '';
  }

  const e2e = extrairE2E(texto);
  return analisarComprovante(
    texto,
    contexto,
    e2e ? await contexto.jaUsado(e2e.codigo) : false,
  );
}
