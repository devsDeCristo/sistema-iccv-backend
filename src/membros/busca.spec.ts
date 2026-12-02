import { termosDaBusca } from './membros.service';

/** A busca de pessoas: CPF completo ou dois nomes, sem acento */
describe('termosDaBusca', () => {
  it('CPF completo, com ou sem máscara, busca pelo CPF', () => {
    expect(termosDaBusca('123.456.789-01')).toEqual({ cpf: '12345678901' });
  });

  it('um nome só, ou CPF pela metade, ainda não é busca', () => {
    expect(termosDaBusca('Maria')).toBeNull();
    expect(termosDaBusca('Maria 1')).toBeNull();
    expect(termosDaBusca('123.456')).toBeNull();
  });

  it('dois nomes saem sem acento e em minúsculas', () => {
    expect(termosDaBusca('  Lívia  ARAÚJO ')).toEqual({
      nomes: ['livia', 'araujo'],
    });
  });
});
