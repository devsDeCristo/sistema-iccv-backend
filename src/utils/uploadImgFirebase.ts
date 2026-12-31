import * as admin from 'firebase-admin';
import * as sharp from 'sharp';
import { BadRequestException } from '@nestjs/common';

/** Mime types aceitos em upload de imagem -> extensão segura no storage */
const ALLOWED_IMAGE_MIME_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
};

/**
 * Valida o mime type do arquivo e devolve a extensão a ser usada no storage.
 * Evita que o mime type (controlado pelo cliente) entre cru no path do bucket e
 * que arquivos não-imagem sejam servidos pelo domínio do storage.
 */
export function resolveImageExtension(file: { mimetype?: string }): string {
  const mimetype = (file?.mimetype ?? '').toLowerCase().trim();
  const extension = ALLOWED_IMAGE_MIME_TYPES[mimetype];

  if (!extension) {
    throw new BadRequestException(
      `Tipo de imagem não suportado: ${mimetype || 'desconhecido'}`,
    );
  }

  return extension;
}

/** Mime types aceitos em upload de documento -> extensão segura no storage */
const ALLOWED_DOCUMENT_MIME_TYPES: Record<string, string> = {
  ...ALLOWED_IMAGE_MIME_TYPES,
  'application/pdf': 'pdf',
};

/**
 * Mesma validação de `resolveImageExtension`, mas para documentos que também
 * podem chegar em PDF — o termo de autorização e o termo assinado, que tanto
 * são fotografados quanto escaneados.
 */
export function resolveDocumentExtension(file: { mimetype?: string }): string {
  const mimetype = (file?.mimetype ?? '').toLowerCase().trim();
  const extension = ALLOWED_DOCUMENT_MIME_TYPES[mimetype];

  if (!extension) {
    throw new BadRequestException(
      `Tipo de arquivo não suportado: ${mimetype || 'desconhecido'}`,
    );
  }

  return extension;
}

type UploadImageResponse = {
  url: string;
  path: string;
};

/**
 * Sem `cacheControl` explícito o Storage responde `private, max-age=0`, ou seja,
 * o navegador rebaixa a mesma imagem a cada renderização (pesado nas listas de
 * avatares). Como a URL devolvida carrega um `v` novo a cada upload, o arquivo
 * pode ser tratado como imutável sem risco de servir versão antiga.
 */
const IMAGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Só o que o `sharp` devolve no mesmo formato: svg e gif animado ficam como vieram */
const REDUZIVEIS = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];

/**
 * A foto de celular chega com vários MB e aparece em poucos centímetros de
 * tela: guardada inteira, travava o aparelho fraco em cada lista. O formato não
 * muda, porque a extensão já está no caminho do arquivo.
 */
export async function reduzirImagem(
  file: Pick<Express.Multer.File, 'buffer' | 'mimetype'>,
  ladoMaximo: number,
): Promise<Buffer> {
  if (!REDUZIVEIS.includes(file.mimetype)) return file.buffer;
  try {
    const imagem = sharp(file.buffer);
    if ((await imagem.metadata()).pages > 1) return file.buffer;
    const reduzida = await imagem
      .rotate()
      .resize(ladoMaximo, ladoMaximo, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .toBuffer();
    return reduzida.length < file.buffer.length ? reduzida : file.buffer;
  } catch {
    // o que o sharp não lê continua subindo como sempre subiu
    return file.buffer;
  }
}

export async function uploadImageFirebase(
  file: Express.Multer.File,
  path: string,
  ladoMaximo = 1920,
): Promise<UploadImageResponse> {
  const bucket = admin.storage().bucket();
  const bucketName = bucket.name;

  const fileRef = bucket.file(path);

  await fileRef.save(await reduzirImagem(file, ladoMaximo), {
    contentType: file.mimetype,
    metadata: {
      contentType: file.mimetype,
      cacheControl: IMAGE_CACHE_CONTROL,
    },
  });

  // o caminho no bucket é fixo (é sobrescrito a cada upload): o `v` faz a URL
  // mudar quando a imagem muda, invalidando o cache do navegador
  const publicUrl = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(
    path,
  )}?alt=media&v=${Date.now()}`;

  return {
    url: publicUrl,
    path,
  };
}

/**
 * Copia no Storage um arquivo que mora em `de` para o mesmo nome em `para`
 * (ex.: `events/<id antigo>/` → `events/<id novo>/`) e devolve a URL da cópia.
 *
 * Na clonagem de evento a capa e a logo não podem ser a mesma URL do original:
 * o caminho é fixo e sobrescrito a cada upload, então trocar a capa de um
 * trocaria a do outro.
 *
 * URL vazia volta nula; URL de fora do Storage, ou de fora de `de`, volta como
 * está. Se a cópia falhar, também volta a original — imagem compartilhada é
 * melhor que evento sem capa, e quem edita pode subir outra.
 */
export async function copiarNoStorage(
  url: string | null | undefined,
  de: string,
  para: string,
): Promise<string | null> {
  if (!url) return null;

  const achado = url.match(
    /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?]+)/,
  );
  const origem = achado && decodeURIComponent(achado[2]);
  if (!achado || !origem.startsWith(de)) return url;

  const destino = para + origem.slice(de.length);
  try {
    const bucket = admin.storage().bucket(achado[1]);
    await bucket.file(origem).copy(bucket.file(destino));
  } catch {
    return url;
  }

  return `https://firebasestorage.googleapis.com/v0/b/${
    achado[1]
  }/o/${encodeURIComponent(destino)}?alt=media&v=${Date.now()}`;
}
