import {
  AssinaturaDoCertificado,
  htmlDoFundo,
  htmlDosCertificados,
} from './certificado-pdf';

const assinatura = (name: string): AssinaturaDoCertificado => ({
  name,
  role: 'Pastor',
  signature: 'data:image/png;base64,AAAA',
});
const evento = (assinaturas: AssinaturaDoCertificado[]) => ({
  nome: 'Encontro <b>',
  igreja: 'Igreja Vida Nova',
  periodo: 'de 4 a 7 de fevereiro de 2027',
  cargaHoraria: '20 horas',
  logo: 'data:image/png;base64,LOGO',
  assinaturas,
  emitidoEm: '20 de outubro de 2026',
});
const pessoas = ['Ana & Lia', 'Bruno'].map((nome) => ({
  nome,
  codigo: 'K7P3-QX9M',
  urlDeVerificacao: 'https://purim.exemplo/certificado/K7P3-QX9M',
}));

describe('certificado', () => {
  it('moldura, logo e assinatura saem uma vez, no fundo', () => {
    const fundo = htmlDoFundo(evento([assinatura('Pr. Marcos')]));
    expect(fundo).toContain('class="moldura"');
    expect(fundo).toContain('base64,LOGO');
    expect(fundo).toContain('base64,AAAA');

    const folhas = htmlDosCertificados(
      evento([assinatura('Pr. Marcos')]),
      pessoas,
    );
    expect(folhas.match(/<section/g)).toHaveLength(2);
    expect(folhas).not.toContain('<img');
    expect(folhas).not.toContain('class="moldura"');
  });

  it('a folha da pessoa traz os dados dela, escapados', () => {
    const html = htmlDosCertificados(evento([]), pessoas);
    for (const texto of [
      'Ana &amp; Lia',
      'Encontro &lt;b&gt;',
      'Igreja Vida Nova',
      'de 4 a 7 de fevereiro de 2027',
      '20 horas',
      'K7P3-QX9M',
      '20 de outubro de 2026',
    ]) {
      expect(html).toContain(texto);
    }
  });

  it('com duas assinaturas cadastradas, saem as duas', () => {
    const fundo = htmlDoFundo(
      evento([assinatura('Pr. Marcos'), assinatura('Pra. Lúcia')]),
    );
    expect(fundo).toContain('<footer class="duas">');
    expect(fundo).toContain('Pr. Marcos');
    expect(fundo).toContain('Pra. Lúcia');
  });
});
