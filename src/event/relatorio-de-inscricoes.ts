/**
 * Relatório de inscrições de um evento: quando as pessoas se inscreveram
 * (picos por dia e por hora) e quanto cada grupo levou para esgotar.
 *
 * Conta as inscrições que existem hoje: quem cancelou não deixa rastro. A vaga
 * de quem desistiu é ocupada pela lista de espera meses depois, e essa entrada
 * não é procura nova. Por isso cada grupo separa:
 * - **diretas:** quem se inscreveu e conseguiu vaga na hora;
 * - **reposições:** quem veio da lista de espera (`waitlistedAt`, gravado
 *   desde 09/12/2026) ou entrou depois de o grupo esgotar (as anteriores, que
 *   não têm a marca).
 * Picos, ritmo, primeira e última inscrição contam só as diretas.
 *
 * Os dias e as horas são os de Brasília.
 */

const FUSO = 'America/Sao_Paulo';

export type GrupoDoRelatorio = {
  id: string;
  name: string;
  capacity: number | null;
  opensAt: Date | null;
  closesAt: Date | null;
};

export type EntradaNoGrupo = { groupId: string; createdAt: Date };

export type InscricaoNoGrupo = EntradaNoGrupo & {
  userId: string;
  /** veio da lista de espera: quando entrou nela */
  waitlistedAt?: Date | null;
};

const partes = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSO,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

/** "2026-12-09" e a hora (0–23), em Brasília */
function diaEHora(data: Date) {
  const p = Object.fromEntries(
    partes.formatToParts(data).map(({ type, value }) => [type, value]),
  );
  return { dia: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour) };
}

/** o dia seguinte de "AAAA-MM-DD", sem depender de fuso */
function diaSeguinte(dia: string) {
  const d = new Date(`${dia}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Picos de um conjunto de inscrições, já em ordem de entrada: por dia (sem
 * buraco entre o primeiro e o último), o dia de pico com as 24 horas dele, e
 * a hora mais movimentada do período todo.
 */
function serieNoTempo(ordenadas: { createdAt: Date }[]) {
  const contagemPorDia = new Map<string, number>();
  const contagemPorHora = new Map<string, number>();
  for (const { createdAt } of ordenadas) {
    const { dia, hora } = diaEHora(createdAt);
    const chave = `${dia}|${hora}`;
    contagemPorDia.set(dia, (contagemPorDia.get(dia) ?? 0) + 1);
    contagemPorHora.set(chave, (contagemPorHora.get(chave) ?? 0) + 1);
  }

  const porDia: { dia: string; total: number }[] = [];
  if (ordenadas.length) {
    const ultimo = diaEHora(ordenadas[ordenadas.length - 1].createdAt).dia;
    for (
      let dia = diaEHora(ordenadas[0].createdAt).dia;
      dia <= ultimo;
      dia = diaSeguinte(dia)
    ) {
      porDia.push({ dia, total: contagemPorDia.get(dia) ?? 0 });
    }
  }

  const picoDoDia = porDia.reduce<{ dia: string; total: number } | null>(
    (pico, d) => (!pico || d.total > pico.total ? d : pico),
    null,
  );

  let picoDaHora: { dia: string; hora: number; total: number } | null = null;
  for (const [chave, total] of contagemPorHora) {
    if (!picoDaHora || total > picoDaHora.total) {
      const [dia, hora] = chave.split('|');
      picoDaHora = { dia, hora: Number(hora), total };
    }
  }

  const porHoraNoPico = picoDoDia
    ? Array.from({ length: 24 }, (_, hora) => ({
        hora,
        total: contagemPorHora.get(`${picoDoDia.dia}|${hora}`) ?? 0,
      }))
    : [];

  return {
    porDia,
    picoDoDia,
    picoDaHora,
    porHoraNoPico,
    // os horários, em ordem: a curva do ritmo no PDF
    entradas: ordenadas.map((i) => i.createdAt),
  };
}

export type SerieNoTempo = ReturnType<typeof serieNoTempo>;

export function montarRelatorio(
  grupos: GrupoDoRelatorio[],
  inscricoes: InscricaoNoGrupo[],
  espera: EntradaNoGrupo[],
) {
  const ordenadas = [...inscricoes].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );

  const relatorioDosGrupos = grupos.map((grupo) => {
    const doGrupo = ordenadas.filter((i) => i.groupId === grupo.id);
    const inscritos = doGrupo.length;
    const esperaDoGrupo = espera.filter((e) => e.groupId === grupo.id);

    /**
     * Esgotou no que vier primeiro: a inscrição direta de número `capacity`,
     * ou a primeira pessoa na lista de espera — ela só recebe gente com o
     * grupo cheio. A segunda pega o caso em que inscritos da primeira leva
     * desistiram e a vaga foi reposta pela espera, depois.
     */
    const marcadas = doGrupo.filter((i) => !i.waitlistedAt);
    const naCapacidade =
      grupo.capacity && marcadas.length >= grupo.capacity
        ? marcadas[grupo.capacity - 1].createdAt.getTime()
        : Infinity;
    const primeiraNaEspera = Math.min(
      ...esperaDoGrupo.map((e) => e.createdAt.getTime()),
      ...doGrupo
        .filter((i) => i.waitlistedAt)
        .map((i) => i.waitlistedAt!.getTime()),
    );
    const momento = Math.min(naCapacidade, primeiraNaEspera);
    const esgotouEm =
      grupo.capacity && Number.isFinite(momento) ? new Date(momento) : null;

    // depois de esgotar, quem entra está repondo vaga
    const ehReposicao = (i: InscricaoNoGrupo) =>
      !!i.waitlistedAt || (!!esgotouEm && i.createdAt > esgotouEm);
    const diretas = doGrupo.filter((i) => !ehReposicao(i));

    const primeiraInscricao = diretas[0]?.createdAt ?? null;
    const abertura = grupo.opensAt ?? primeiraInscricao;

    return {
      id: grupo.id,
      name: grupo.name,
      capacity: grupo.capacity,
      opensAt: grupo.opensAt,
      closesAt: grupo.closesAt,
      inscritos,
      reposicoes: inscritos - diretas.length,
      espera: esperaDoGrupo.length,
      ocupacao: grupo.capacity ? inscritos / grupo.capacity : null,
      primeiraInscricao,
      ultimaInscricao: diretas[diretas.length - 1]?.createdAt ?? null,
      esgotouEm,
      // a contar da abertura do grupo; sem data de abertura, da primeira
      // inscrição dele
      tempoAteEsgotarMs:
        esgotouEm && abertura
          ? Math.max(0, esgotouEm.getTime() - abertura.getTime())
          : null,
      serie: serieNoTempo(diretas),
      diretas,
    };
  });

  return {
    grupos: relatorioDosGrupos.map(({ diretas: _, ...grupo }) => grupo),
  };
}

export type Relatorio = ReturnType<typeof montarRelatorio>;
