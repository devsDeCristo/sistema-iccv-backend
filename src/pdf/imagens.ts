import * as sharp from 'sharp';
import { buscarImagem } from 'src/common/imagem-externa';

/**
 * Imagens dos PDFs (quadrante, crachá e certificado), prontas para o Puppeteer.
 *
 * As fotos são os originais do Firebase: um evento real tinha 145 fotos
 * distintas somando 64 MB, com arquivo de 2 MB para um quadrinho de 50×65. O
 * Chrome esperava baixar tudo antes de imprimir e estourava os 30s; disparando
 * tudo de uma vez, parte dos downloads ainda falhava.
 *
 * Aqui o servidor baixa com concorrência limitada, reduz cada imagem ao tamanho
 * em que ela sai no papel e entrega como data URI — o HTML chega ao Chrome sem
 * nada para buscar. As mesmas 145 fotos viram ~850 KB.
 */

/**
 * Downloads ao mesmo tempo. O tempo aqui é latência do Firebase (~1s por foto,
 * qualquer que seja o tamanho), não banda: num evento de 145 fotos, 8 por vez
 * levava 19s e 32 por vez leva 5s, sem nenhuma falha. O que derrubava
 * download era o Chrome disparando as 145 de uma vez, não 32.
 */
const CONCORRENCIA = 32;

/** Por imagem. Foto que não chega a tempo sai como o quadro cinza vazio. */
const TIMEOUT_MS = 10_000;

/**
 * Cache em memória por URL. A URL do Firebase muda quando a foto é trocada
 * (token novo), então foto antiga em cache nunca é servida no lugar da nova. O
 * teto só impede o processo de crescer sem limite: ~6 KB por foto.
 *
 * Guarda a promessa, e não o resultado: a tela do quadrante começa os downloads
 * quando abre, e o clique em "Baixar PDF" logo depois pega carona nos que ainda
 * estão a caminho em vez de baixar tudo de novo.
 */
const LIMITE_DO_CACHE = 3000;
const cache = new Map<string, Promise<string | null>>();

function guardar(chave: string, valor: Promise<string | null>) {
  if (cache.size >= LIMITE_DO_CACHE) {
    // o Map mantém a ordem de inserção: a primeira chave é a mais antiga
    cache.delete(cache.keys().next().value as string);
  }
  cache.set(chave, valor);
}

/**
 * O que já foi feito com a mesma chave, ou `fazer`. Vale também para o que é
 * montado a partir das imagens (a foto das fitas): o quadrante do evento é
 * baixado por centenas de inscritos, e a capa é a mesma. Falha e resultado
 * nulo não ficam guardados: a foto que não veio agora tenta de novo na próxima
 * geração, em vez de sair com as iniciais até o servidor reiniciar.
 */
export function comCache<T extends string | null>(
  chave: string,
  fazer: () => Promise<T>,
): Promise<T> {
  const emCache = cache.get(chave);
  if (emCache) return emCache as Promise<T>;

  const pendente = fazer().then(
    (valor) => {
      if (!valor) cache.delete(chave);
      return valor;
    },
    (erro) => {
      cache.delete(chave);
      throw erro;
    },
  );
  guardar(chave, pendente);
  return pendente;
}

export type FormatoDeImagem = 'foto' | 'capa' | 'logo';

/** Tamanho em pixels de cada uso, com folga para a impressão (~2×). */
const FORMATOS: Record<FormatoDeImagem, (img: sharp.Sharp) => sharp.Sharp> = {
  foto: (img) => img.resize(150, 195, { fit: 'cover' }).jpeg({ quality: 78 }),
  capa: (img) =>
    img
      .resize(2000, 1400, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 }),
  // A logo costuma ter fundo transparente: continua PNG. Sem a sobra em volta,
  // que a deixava pequena e fora do centro no espaço dela
  logo: (img) =>
    img
      .trim()
      .resize(1000, 1000, { fit: 'inside', withoutEnlargement: true })
      .png(),
};

async function reduzir(
  original: Buffer,
  formato: FormatoDeImagem,
): Promise<string> {
  const reduzida = await FORMATOS[formato](sharp(original).rotate()).toBuffer();
  const mime = formato === 'logo' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${reduzida.toString('base64')}`;
}

/**
 * A logo para sair direto no papel claro, no tamanho em que cabe no
 * certificado (60 × 19 mm a 300 dpi). As dos eventos são feitas para ir sobre a
 * capa, e a toda branca (ou amarela) sumiria: nela, o claro vira escuro na
 * mesma cor. A que tem partes escuras, ou fundo próprio, fica como é.
 */
export async function logoNoPapel(logo: string): Promise<string> {
  const { data, info } = await sharp(Buffer.from(logo.split(',')[1], 'base64'))
    .resize(709, 225, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let visiveis = 0;
  let escuros = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    visiveis++;
    if (Math.max(data[i], data[i + 1], data[i + 2]) < 200) escuros++;
  }
  const temFundo = visiveis > 0.95 * info.width * info.height;

  if (!temFundo && escuros < 0.1 * visiveis) {
    for (let i = 0; i < data.length; i += 4) {
      // inverte só a claridade: branco vira preto, amarelo vira marrom
      const soma =
        Math.max(data[i], data[i + 1], data[i + 2]) +
        Math.min(data[i], data[i + 1], data[i + 2]);
      if (soma <= 255) continue;
      for (let c = 0; c < 3; c++) data[i + c] += 255 - soma;
    }
  }

  const png = await sharp(data, { raw: info }).png().toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function baixar(
  url: string,
  formato: FormatoDeImagem,
): Promise<string | null> {
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), TIMEOUT_MS);

  try {
    // só os hosts do storage: a URL é texto gravado por quem edita o evento ou
    // o próprio perfil (ver `buscarImagem`)
    const resposta = await buscarImagem(url, controle.signal);
    if (!resposta?.ok) return null;

    // `rotate()` sem argumento, em `reduzir`, aplica a orientação do EXIF:
    // foto de celular deitada no arquivo sai em pé
    return await reduzir(Buffer.from(await resposta.arrayBuffer()), formato);
  } catch {
    // URL velha, arquivo apagado, timeout, imagem corrompida: sai sem foto
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Baixa e reduz as imagens pedidas, no máximo `CONCORRENCIA` por vez. Devolve
 * URL original → data URI; a que falhou fica de fora do mapa.
 */
export async function prepararImagens(
  pedidos: { url: string; formato: FormatoDeImagem }[],
): Promise<Map<string, string>> {
  const unicos = [
    ...new Map(pedidos.map((p) => [`${p.formato}:${p.url}`, p])).values(),
  ];
  const resultado = new Map<string, string>();
  let proximo = 0;

  async function trabalhador() {
    while (proximo < unicos.length) {
      const { url, formato } = unicos[proximo++];
      const chave = `${formato}:${url}`;
      const dataUri = await comCache(chave, () => baixar(url, formato));
      if (dataUri) resultado.set(chave, dataUri);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCORRENCIA, unicos.length) }, trabalhador),
  );

  return resultado;
}
