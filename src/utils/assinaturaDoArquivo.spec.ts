import { tipoDoComprovante } from './assinaturaDoArquivo';

describe('tipoDoComprovante', () => {
  it.each([
    ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['image/webp', Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1')],
    ['application/pdf', Buffer.from('%PDF-1.7')],
    ['application/pdf', Buffer.from('\n\n%PDF-1.4')],
  ])('reconhece %s pelo conteúdo', (tipo, conteudo) => {
    expect(tipoDoComprovante(conteudo)).toBe(tipo);
  });

  it.each([
    ['HEIC', Buffer.from('\x00\x00\x00\x18ftypheic', 'latin1')],
    ['texto', Buffer.from('comprovante')],
    ['vazio', Buffer.alloc(0)],
  ])('recusa %s', (_, conteudo) => {
    expect(tipoDoComprovante(conteudo)).toBeNull();
  });
});
