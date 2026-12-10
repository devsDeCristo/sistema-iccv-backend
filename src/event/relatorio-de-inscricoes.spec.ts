import { montarRelatorio } from './relatorio-de-inscricoes';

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

  it('dias em Brasília, sem buraco entre o primeiro e o último', () => {
    const { serie } = relatorio.grupos[1];
    expect(serie.porDia).toEqual([
      { dia: '2026-12-11', total: 1 },
      { dia: '2026-12-12', total: 0 },
      { dia: '2026-12-13', total: 1 },
    ]);
  });

  it('pico do dia e da hora, com as 24 horas do dia de pico', () => {
    const { serie } = relatorio.grupos[0];
    expect(serie.picoDoDia).toEqual({ dia: '2026-12-09', total: 3 });
    expect(serie.picoDaHora).toEqual({ dia: '2026-12-09', hora: 19, total: 3 });
    expect(serie.porHoraNoPico).toHaveLength(24);
    expect(serie.porHoraNoPico[19].total).toBe(3);
    expect(serie.entradas).toHaveLength(3);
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
    expect(completo.serie.porDia).toEqual([{ dia: '2026-12-09', total: 2 }]);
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
    expect(vazio.grupos[0].serie.porDia).toEqual([]);
    expect(vazio.grupos[0].serie.picoDoDia).toBeNull();
    expect(vazio.grupos[0].serie.porHoraNoPico).toEqual([]);
    expect(vazio.grupos[0].esgotouEm).toBeNull();
  });
});
