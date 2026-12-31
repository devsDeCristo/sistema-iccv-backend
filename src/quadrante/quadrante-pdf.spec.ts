import { coresDasEquipes, diasDoEvento, htmlDasEquipes } from './quadrante-pdf';

const utc = (dia: string) => new Date(`${dia}T00:00:00.000Z`);
const evento = {
  name: 'Retiro',
  periodo: 'De 3 a 6 de junho de 2027',
  startDate: utc('2027-06-03'),
  endDate: utc('2027-06-06'),
  temLogo: false,
  colors: null,
};
const pessoa = (id: number, birthday: string) => ({
  id: String(id),
  fullName: `Pessoa <${id}>`,
  profilePhotoUrl: null,
  cellphone: '65900000104',
  birthday: utc(birthday),
  email: `pessoa${id}@exemplo.com`,
  roleTeam: id ? ('MEMBER' as const) : ('LEADER' as const),
});

describe('quadrante', () => {
  it('os dias do evento, virando o mês', () => {
    const dias = diasDoEvento(utc('2027-01-31'), utc('2027-02-01'));
    expect([...dias]).toEqual(['0-31', '1-1']);
  });

  it('cor clara do evento escurece até aparecer no papel', () => {
    const [amarelo] = coresDasEquipes({ primary: '#fff59d' });
    expect(amarelo.aba).not.toBe('#fff59d');
    expect(amarelo.icone).not.toBe(amarelo.aba);
  });

  it('todos os dados da pessoa, e o aniversário no evento em destaque', () => {
    const html = htmlDasEquipes(evento, [
      {
        id: 'e',
        name: 'Louvor',
        users: [
          pessoa(0, '1990-06-04'),
          ...[1, 2, 3, 4].map((i) => pessoa(i, '1990-09-17')),
        ],
      },
    ]);
    expect(html).toContain('5 pessoas');
    expect(html.match(/<article/g)).toHaveLength(5);
    // quatro por linha: a quinta abre outra
    expect(html.match(/<td class="linha">/g)).toHaveLength(2);
    expect(html).toContain('Pessoa &lt;0&gt;');
    expect(html).toContain('(65) 90000-0104');
    expect(html).toContain('pessoa1<wbr>@exemplo.com');
    expect(html).toContain('17 de setembro');
    expect(html.match(/de junho, no evento/g)).toHaveLength(1);
    expect(html.match(/<span class="selo">/g)).toHaveLength(1);
  });

  it('equipe sem ninguém continua na lista', () => {
    const html = htmlDasEquipes(evento, [
      { id: 'e', name: 'Cozinha', users: [] },
    ]);
    expect(html).toContain('Cozinha');
    expect(html).toContain('Ninguém nesta equipe ainda.');
  });
});
