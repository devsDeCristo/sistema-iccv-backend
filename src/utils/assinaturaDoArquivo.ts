/** A assinatura de cada formato de imagem aceito: o mime vem do cliente */
export const ASSINATURAS: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  jpg: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  webp: (b) =>
    b.subarray(0, 4).toString('latin1') === 'RIFF' &&
    b.subarray(8, 12).toString('latin1') === 'WEBP',
};

/**
 * O tipo do comprovante pelo conteúdo, ou `null` se não é PNG, JPG, WebP nem
 * PDF. Não usa o mime do envio: o celular manda PDF do app do banco como
 * `application/octet-stream`, e o comprovante bom era recusado.
 */
export function tipoDoComprovante(b: Buffer): string | null {
  if (ASSINATURAS.png(b)) return 'image/png';
  if (ASSINATURAS.jpg(b)) return 'image/jpeg';
  if (ASSINATURAS.webp(b)) return 'image/webp';
  // o PDF pode trazer alguns bytes antes do cabeçalho
  if (b.subarray(0, 1024).includes('%PDF-')) return 'application/pdf';
  return null;
}
