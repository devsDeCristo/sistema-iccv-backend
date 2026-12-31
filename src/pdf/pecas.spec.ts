import { coresDasFitas } from './fitas';
import { letra } from './letra';

describe('cores das fitas', () => {
  it('a mais clara vai na frente, com a mais diferente dela atrás', () => {
    expect(
      coresDasFitas({
        primary: '#0a2a9c',
        secondary: '#0b2b9d',
        tertiary: '#f5a814',
      }),
    ).toEqual(['#f5a814', '#0a2a9c']);
  });

  it('sem cor que sirva, as do Purim', () => {
    const doPurim = coresDasFitas(null);
    expect(coresDasFitas({ primary: '#ffffff', secondary: 'red' })).toEqual(
      doPurim,
    );
  });

  it('com uma cor só, a outra sai dela', () => {
    const [frente, tras] = coresDasFitas({ primary: '#e8674f' });
    expect(frente).toBe('#e8674f');
    expect(tras).toMatch(/^#[0-9a-f]{6}$/);
    expect(tras).not.toBe(frente);
  });
});

describe('letra', () => {
  it('escreve os acentos, simplifica o que falta e some com emoji', () => {
    const { limpar } = letra(400);
    expect(limpar('Zoë Łukasz Şahin')).toBe('Zoë Łukasz Şahin');
    expect(limpar('Ana 🌸 李\nLima')).toBe('Ana ? Lima');
  });

  it('o espaço que não quebra continua não quebrando', () => {
    expect(letra(400).limpar('R$\u00a0180,50')).toBe('R$\u00a0180,50');
  });
});
