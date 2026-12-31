import { emBaldes, montarRelatorio } from './relatorio-de-inscricoes';
import { htmlDaFaixa, htmlDoRelatorio } from './relatorio-de-inscricoes-pdf';

// horários em Brasília (-03:00)
const em = (iso: string) => new Date(`${iso}-03:00`);

describe('montarRelatorio', () => {
  const grupos = [
    {
      id: 'completo',
      name: 'Completo',
      capacity: 3,
      opensAt: em('2026-12-09T19:30:00'),
      closesAt: null,
    },
    { id: 'diaria', name: 'Diária', capacity: null, opensAt: null, closesAt: null },
  ];

  const inscricoes = [
    { groupId: 'completo', userId: 'a', createdAt: em('2026-12-09T19:30:10') },
    { groupId: 'completo', userId: 'b', createdAt: em('2026-12-09T19:31:00') },
    { groupId: 'completo', userId: 'c', createdAt: em('2026-12-09T19:45:00') },
    { groupId: 'diaria', userId: 'a', createdAt: em('2026-12-11T08:00:00') },
    // 23h em Brasília já é dia 14 em UTC: tem que contar no dia 13
    { groupId: 'diaria', userId: 'd', createdAt: em('2026-12-13T23:00:00') },
  ];

  const relatorio = montarRelatorio(grupos, inscricoes, [
    { groupId: 'completo', createdAt: em('2026-12-09T20:00:00') },
  ]);

  it('esgota na inscrição de número `capacity`, a contar da abertura', () => {
    const completo = relatorio.grupos[0];
    expect(completo.esgotouEm).toEqual(em('2026-12-09T19:45:00'));
    expect(completo.tempoAteEsgotarMs).toBe(15 * 60 * 1000);
    expect(completo.ocupacao).toBe(1);
    expect(completo.espera).toBe(1);
    expect(completo.reposicoes).toBe(0);
  });

  it('grupo sem teto não esgota', () => {
    const diaria = relatorio.grupos[1];
    expect(diaria.esgotouEm).toBeNull();
    expect(diaria.ocupacao).toBeNull();
    expect(diaria.inscritos).toBe(2);
  });

  it('entradas são as diretas, em ordem', () => {
    expect(relatorio.grupos[0].entradas).toEqual([
      em('2026-12-09T19:30:10'),
      em('2026-12-09T19:31:00'),
      em('2026-12-09T19:45:00'),
    ]);
  });

  it('reposição da lista de espera não move o esgotou nem os picos', () => {
    const r = montarRelatorio(
      [grupos[0]],
      [
        { groupId: 'completo', userId: 'a', createdAt: em('2026-12-09T19:30:10') },
        { groupId: 'completo', userId: 'b', createdAt: em('2026-12-09T19:31:00') },
        // a 3ª vaga original desistiu; quem está nela veio da espera em março
        {
          groupId: 'completo',
          userId: 'e',
          createdAt: em('2027-03-02T10:00:00'),
          waitlistedAt: em('2026-12-09T19:50:00'),
        },
      ],
      [],
    );
    const completo = r.grupos[0];
    // a primeira entrada na espera diz quando o grupo estava cheio
    expect(completo.esgotouEm).toEqual(em('2026-12-09T19:50:00'));
    expect(completo.inscritos).toBe(3);
    expect(completo.reposicoes).toBe(1);
    expect(completo.ultimaInscricao).toEqual(em('2026-12-09T19:31:00'));
    expect(completo.entradas).toHaveLength(2);
  });

  it('sem a marca, quem entrou depois de esgotar conta como reposição', () => {
    const r = montarRelatorio(
      [grupos[0]],
      [
        { groupId: 'completo', userId: 'a', createdAt: em('2026-12-09T19:30:10') },
        { groupId: 'completo', userId: 'b', createdAt: em('2026-12-09T19:31:00') },
        { groupId: 'completo', userId: 'f', createdAt: em('2027-02-01T09:00:00') },
      ],
      // ainda tem gente esperando, desde as 19:40 do dia da abertura
      [{ groupId: 'completo', createdAt: em('2026-12-09T19:40:00') }],
    );
    const completo = r.grupos[0];
    expect(completo.esgotouEm).toEqual(em('2026-12-09T19:40:00'));
    expect(completo.reposicoes).toBe(1);
    expect(completo.ultimaInscricao).toEqual(em('2026-12-09T19:31:00'));
  });

  it('grupo sem inscrição devolve séries vazias', () => {
    const vazio = montarRelatorio(grupos, [], []);
    expect(vazio.grupos[0].entradas).toEqual([]);
    expect(vazio.grupos[0].esgotouEm).toBeNull();
  });
});

describe('emBaldes', () => {
  const MIN = 60 * 1000;

  it('esgotou em 1 h: colunas de 2 min, em minuto redondo', () => {
    const b = emBaldes(
      [em('2026-12-09T19:30:10'), em('2026-12-09T19:33:00'), em('2026-12-09T19:33:59')],
      em('2026-12-09T19:30:00'),
      em('2026-12-09T20:30:00'),
    );
    expect(b.passo).toBe(2 * MIN);
    expect(b.pontos).toHaveLength(31);
    expect(b.pico).toEqual({ inicio: em('2026-12-09T19:32:00'), total: 2 });
  });

  it('um mês aberto: colunas de um dia, da meia-noite de Brasília', () => {
    const b = emBaldes(
      // 23h em Brasília já é outro dia em UTC
      [em('2026-12-13T23:00:00')],
      em('2026-12-01T10:00:00'),
      em('2026-12-30T10:00:00'),
    );
    expect(b.passo).toBe(1440 * MIN);
    expect(b.pontos[0].inicio).toEqual(em('2026-12-01T00:00:00'));
    expect(b.pico.inicio).toEqual(em('2026-12-13T00:00:00'));
  });

  it('o zoom na coluna de pico abre um dia em horas', () => {
    const inicio = em('2026-12-13T00:00:00');
    const b = emBaldes(
      [em('2026-12-13T19:10:00')],
      inicio,
      new Date(inicio.getTime() + 1440 * MIN - 1),
    );
    expect(b.passo).toBe(60 * MIN);
    expect(b.pontos).toHaveLength(24);
    expect(b.pico).toEqual({ inicio: em('2026-12-13T19:00:00'), total: 1 });
  });
});

describe('PDF do relatório', () => {
  it('escapa os nomes e separa as vagas diretas das que vieram da espera', () => {
    const relatorio = montarRelatorio(
      [
        {
          id: 'g',
          name: '<b>Completo</b>',
          capacity: 3,
          opensAt: em('2026-12-09T19:30:00'),
          closesAt: null,
        },
      ],
      ['10', '20', '30'].map((s, i) => ({
        groupId: 'g',
        userId: s,
        createdAt: em(`2026-12-09T19:30:${s}`),
        waitlistedAt: i === 2 ? em('2026-12-09T19:30:25') : null,
      })),
      [],
    );
    const html = htmlDoRelatorio(relatorio, false, em('2026-12-10T08:00:00'));

    expect(html).not.toContain('<b>Completo');
    expect(html).toContain('<h2>&lt;b&gt;Completo');
    expect(html).toContain('3 vagas · 2 diretas · 1 veio da lista de espera');
    expect(html).toContain('width: 100%');
    expect(
      htmlDaFaixa({ name: '<i>Retiro</i>', periodo: '1 de junho' }),
    ).not.toContain('<i>Retiro');
  });
});
