import {
  arteNaFolha,
  codigoDoCracha,
  corpoDoNome,
  htmlDaArte,
  htmlDosCrachas,
  montarFolhas,
  qrDoCracha,
} from './cracha-pdf';

const ID = 'db062ca4-86cf-4295-b822-7c259b8e4983';

describe('crachá', () => {
  it('o QR leva o id em hex maiúsculo, sem hífen — o que o leitor espera', () => {
    expect(codigoDoCracha(ID)).toBe('DB062CA486CF4295B8227C259B8E4983');
  });

  it('id que não é uuid não vira QR', () => {
    expect(codigoDoCracha('abc')).toBe('');
    expect(qrDoCracha('abc')).toBeNull();
    expect(qrDoCracha(undefined)).toBeNull();
  });

  it('QR de 25 módulos mais 2 de margem de cada lado', () => {
    expect(qrDoCracha(ID)).toContain('viewBox="0 0 29 29"');
  });

  it('quatro por folha, cada seção em folha nova, em branco no fim', () => {
    const cracha = { nome: 'Fulano', qr: null };
    const folhas = montarFolhas(
      [
        { titulo: 'liturgia', crachas: Array(5).fill(cracha) },
        { titulo: 'cozinha', crachas: [cracha] },
      ],
      2,
    );

    expect(folhas.map((f) => [f.titulo, f.crachas.length])).toEqual([
      ['liturgia', 4],
      ['liturgia', 1],
      ['cozinha', 1],
      [null, 2],
    ]);
  });

  it('o que é igual em todos sai só na arte; a folha leva nome e QR', () => {
    // com as imagens em cada crachá, 130 crachás levavam 28s para imprimir no
    // servidor
    const arte = htmlDaArte(
      { nome: 'Retiro <Jovem>', cores: null, temLogo: false },
      'FOTO',
    );
    expect(arte).toContain('src="FOTO"');
    expect(arte).toContain('<span>Retiro &lt;Jovem&gt;</span>');

    const folhas = montarFolhas(
      [{ titulo: null, crachas: Array(8).fill({ nome: 'Fulano', qr: null }) }],
      0,
    );
    const html = htmlDosCrachas(folhas);
    expect(html.match(/<span>Fulano<\/span>/g)).toHaveLength(8);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('class="purim"');
  });

  it('com logo, o nome do evento não se repete sobre a capa', () => {
    const evento = { nome: 'Retiro', cores: null, temLogo: true };
    expect(htmlDaArte(evento, 'FOTO')).not.toContain('<span>Retiro</span>');
  });

  it('sem nome, a linha para escrever à mão', () => {
    const html = htmlDosCrachas(montarFolhas([], 1));
    expect(html).toContain('<div class="a-mao">');
  });

  it('a arte cai uma vez por crachá, e desce quando a folha tem título', () => {
    const crachas = Array(3).fill({ nome: 'Fulano', qr: null });
    const sem = arteNaFolha({ titulo: null, crachas }).split('\n');
    const com = arteNaFolha({ titulo: 'Cozinha', crachas }).split('\n');
    const altura = (linha: string) => Number(linha.split(' ')[6]);

    expect(sem).toHaveLength(3);
    // 13,2pt do título + 6pt de vão, a menos do arredondamento ao pixel
    expect(altura(sem[0]) - altura(com[0])).toBeCloseTo(19.2, 0);
  });

  it('nome comprido encolhe até caber, e com QR há menos espaço', () => {
    expect(corpoDoNome('Ana', true)).toBe(26);
    expect(corpoDoNome('Ana', false)).toBe(36);
    const longo = 'Francisco Eduardo de Albuquerque Montenegro Cavalcanti';
    expect(corpoDoNome(longo, true)).toBeLessThan(corpoDoNome(longo, false));
    expect(corpoDoNome('X'.repeat(120), true)).toBe(8);
  });
});
