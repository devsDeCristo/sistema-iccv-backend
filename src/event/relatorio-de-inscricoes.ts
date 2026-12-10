/**
 * Relatório de inscrições de um evento: quando as pessoas se inscreveram
 * (os picos) e quanto cada grupo levou para esgotar.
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
 * Os dias e as horas são os de Brasília; as colunas dos gráficos mudam de
 * tamanho com o período (`emBaldes`).
 */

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

const MINUTO = 60 * 1000;

/** os tamanhos de coluna possíveis, em minutos: de 1 min a 1 semana */
const PASSOS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080].map(
  (min) => min * MINUTO,
);

/**
 * Segunda-feira, 05/01/1970, 0h em Brasília: as colunas começam em minuto,
 * hora, dia e semana redondos de Brasília.
 * ponytail: Brasília fixa em -03:00 (sem horário de verão desde 2019); se ele
 * voltar, alinhar pelo Intl.
 */
const ORIGEM = 4 * 1440 * MINUTO + 3 * 60 * MINUTO;

const alinhar = (t: number, passo: number) =>
  Math.floor((t - ORIGEM) / passo) * passo + ORIGEM;

/**
 * Conta as entradas de `inicio` a `fim` em colunas de tamanho variável: o
 * menor passo que cobre o período em até `maximo` colunas. Um grupo que
 * esgota em 1 h sai de 2 em 2 min; um aberto por um mês, de dia em dia.
 */
export function emBaldes(
  entradas: Date[],
  inicio: Date,
  fim: Date,
  maximo = 36,
) {
  const t0 = inicio.getTime();
  const t1 = Math.max(fim.getTime(), t0);
  const colunas = (passo: number) =>
    (alinhar(t1, passo) - alinhar(t0, passo)) / passo + 1;
  const passo =
    PASSOS.find((p) => colunas(p) <= maximo) ?? PASSOS[PASSOS.length - 1];
  const comeco = alinhar(t0, passo);
  const pontos = Array.from({ length: colunas(passo) }, (_, i) => ({
    inicio: new Date(comeco + i * passo),
    total: 0,
  }));
  for (const data of entradas) {
    const i = Math.floor((data.getTime() - comeco) / passo);
    if (i >= 0 && i < pontos.length) pontos[i].total++;
  }
  const pico = pontos.reduce((a, b) => (b.total > a.total ? b : a));
  return { passo, pontos, pico };
}

export type Baldes = ReturnType<typeof emBaldes>;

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
      // os horários das diretas, em ordem: a curva e as colunas do PDF
      entradas: diretas.map((i) => i.createdAt),
      diretas,
    };
  });

  return {
    grupos: relatorioDosGrupos.map(({ diretas: _, ...grupo }) => grupo),
  };
}

export type Relatorio = ReturnType<typeof montarRelatorio>;
