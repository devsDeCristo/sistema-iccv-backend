import {
  crcDoBrCode,
  pixEstaticoComValor,
} from 'src/gateways/core/pix-estatico';
import {
  analisarComprovante,
  extrairE2E,
  triarComprovante,
} from './triagem-do-comprovante';

// um código de chave qualquer, como a igreja cola nas credenciais
const corpo =
  '00020126360014BR.GOV.BCB.PIX0114+5511999999999' +
  '5204000053039865802BR5914IGREJA CENTRAL6009SAO PAULO62070503***6304';
const CHAVE = corpo + crcDoBrCode(corpo);

describe('triagem do comprovante do Pix estático', () => {
  const geradoEm = new Date('2026-12-10T12:00:00Z');
  const agora = new Date('2026-12-10T12:30:00Z');
  const codigoPix = pixEstaticoComValor(CHAVE, 25000, 'MARIASILVAABCD');
  const contexto = { valorEmCentavos: 25000, geradoEm, codigoPix };
  // E + ISPB + 2026-12-10 12:10 UTC + 11
  const E2E = 'E18236120202612101210s0123456789';

  const comprovante = (e2e = E2E, valor = 'R$ 250,00') => `
    Comprovante de transferência Pix
    Valor ${valor}
    Para IGREJA CENTRAL
    Identificador MARIASILVAABCD
    ID da transação: ${e2e.slice(0, 16)}
    ${e2e.slice(16)}`;

  it('acha o E2E mesmo quebrado em duas linhas, e só com data que existe', () => {
    expect(extrairE2E(comprovante())?.codigo).toBe(E2E.toUpperCase());
    // 31 de fevereiro
    expect(extrairE2E('E18236120202602311210s0123456789')).toBeNull();
  });

  it('comprovante que fecha: consistente, sem motivos', () => {
    const t = analisarComprovante(comprovante(), contexto, false, agora);
    expect(t).toMatchObject({
      lido: true,
      valorConfere: true,
      recebedorConfere: true,
      identificadorConfere: true,
      consistente: true,
      motivos: [],
    });
  });

  it('valor errado, de antes do QR e reaproveitado: tudo vai para os motivos', () => {
    const antigo = 'E18236120202612091210s0123456789';
    const t = analisarComprovante(
      comprovante(antigo, 'R$ 25,00'),
      contexto,
      true,
      agora,
    );
    expect(t.consistente).toBe(false);
    expect(t.motivos).toEqual(
      expect.arrayContaining([
        'O valor não confere',
        'O pagamento é de antes do QR desta inscrição',
        'Este código da transação já foi usado em outro pagamento',
      ]),
    );
  });

  it('foto ilegível não é consistente', () => {
    const t = analisarComprovante('', contexto, false, agora);
    expect(t.lido).toBe(false);
    expect(t.consistente).toBe(false);
  });

  // o tesseract, sem errorHandler, lança a falha fora da promise: uma imagem
  // corrompida enviada por qualquer pessoa derrubava o processo
  it('imagem corrompida vira "não lido" sem derrubar o processo', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const t = await triarComprovante(png, 'image/png', {
      ...contexto,
      jaUsado: async () => false,
    });
    expect(t.lido).toBe(false);
    expect(t.consistente).toBe(false);
  }, 60000);
});
