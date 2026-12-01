import { Injectable, NotFoundException } from '@nestjs/common';
import { Log, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma';
import { ListLogsDto } from './dto/list-logs.dto';
import { descreverDispositivo } from './dispositivo';
import { buildChanges } from './log-diff';
import {
  actionLabel,
  isMainModel,
  modelLabel,
  OPERATION_LABELS,
  operationLabel,
} from './log-labels';

type Person = { id: string; name: string; photoUrl: string | null };

/**
 * O snapshot sem os carimbos de tempo, que mudam em todo save e não contam
 * como alteração.
 *
 * O `CASE` existe por causa dos lotes: em jsonb, `- 'updatedAt'` tira a chave
 * de um objeto, mas num array ele tenta remover elementos e deixa os carimbos
 * de dentro intactos — com isso todo `updateMany` sem alteração passava pelo
 * filtro e chegava na tela com conteúdo vazio.
 */
function semCarimbos(coluna: 'before' | 'after'): Prisma.Sql {
  const campo = Prisma.raw(`"${coluna}"`);
  return Prisma.sql`
    CASE jsonb_typeof(${campo})
      WHEN 'array' THEN (
        SELECT jsonb_agg(item - 'updatedAt' - 'updateAt' - 'createdAt')
        FROM jsonb_array_elements(${campo}) item
      )
      ELSE ${campo} - 'updatedAt' - 'updateAt' - 'createdAt'
    END`;
}

/**
 * Chave da ação. Linha antiga sem `requestId` cai no próprio id e vira um grupo
 * de um — a migration preencheu o histórico, então isso é só rede de proteção.
 */
const GROUP_KEY = Prisma.sql`COALESCE("requestId", "id")`;

/** A coluna volta NULL no `$queryRaw` e como `[]` pelo client — normaliza os dois */
function targetsRaw(row: Log): string[] {
  return row.targetUserIds ?? [];
}

const DEFAULT_WINDOW_HOURS = 24;
const DEFAULT_LIMIT = 50;

/**
 * A sessão em poucas palavras, para a coluna Sessão de Logins e Atividades:
 * ativa, encerrada (com o motivo) ou vencida. Nula quando não há sessão
 * (falha de login, histórico antigo) ou quando ela já foi apagada (90 dias).
 */
function resumoDaSessao(
  s:
    | { id: string; endedAt: Date | null; endReason: string | null; expiresAt: Date }
    | null
    | undefined,
) {
  if (!s) return null;
  return {
    id: s.id,
    estado: s.endedAt
      ? 'encerrada'
      : s.expiresAt.getTime() <= Date.now()
        ? 'expirada'
        : 'ativa',
    endReason: s.endReason,
    endedAt: s.endedAt,
  };
}

@Injectable()
export class LogsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListLogsDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const where = this.buildWhere(query);

    // Pagina por ação, não por linha: uma inscrição escreve em quatro tabelas,
    // e paginar por linha cortaria a mesma ação ao meio entre duas páginas.
    const [grupos, [{ total }], summary] = await Promise.all([
      this.prisma.$queryRaw<{ grupo: string }[]>`
        SELECT ${GROUP_KEY} AS grupo, max("createdAt") AS quando
        FROM "logs" WHERE ${where}
        GROUP BY grupo
        ORDER BY quando DESC
        LIMIT ${limit} OFFSET ${(page - 1) * limit}
      `,
      this.prisma.$queryRaw<{ total: number }[]>`
        SELECT count(*)::int AS total FROM (
          SELECT ${GROUP_KEY} AS grupo FROM "logs" WHERE ${where} GROUP BY grupo
        ) g
      `,
      this.summarize(where),
    ]);

    const chaves = grupos.map((item) => item.grupo);
    const rows = chaves.length
      ? await this.prisma.$queryRaw<Log[]>`
          SELECT * FROM "logs"
          WHERE ${where} AND ${GROUP_KEY} IN (${Prisma.join(chaves)})
          ORDER BY "createdAt" ASC
        `
      : [];

    const [people, sessoes] = await Promise.all([
      this.resolvePeople(rows),
      this.resolveSessoes(rows),
    ]);

    return {
      // a ordem dos grupos é a da consulta paginada; as linhas vêm soltas
      items: chaves.map((chave) => {
        const grupo = this.toGroup(
          chave,
          rows.filter((row) => (row.requestId ?? row.id) === chave),
          people,
        );
        return { ...grupo, sessao: resumoDaSessao(sessoes.get(grupo.sessionId)) };
      }),
      total,
      page,
      limit,
      summary,
    };
  }

  /**
   * O catálogo de operações, para o filtro da tela.
   *
   * Vem da API e não de uma cópia no front: a lista muda quando uma rota nasce
   * ou muda de caminho, e duas listas mantidas à mão divergem na primeira vez
   * que alguém esquecer de mexer nas duas.
   */
  operations() {
    return Object.entries(OPERATION_LABELS)
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  }

  async loginAttempts(query: ListLogsDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const from = query.from
      ? new Date(query.from)
      : new Date(Date.now() - DEFAULT_WINDOW_HOURS * 60 * 60 * 1000);
    const to = query.to ? new Date(query.to) : undefined;
    const where: Prisma.LoginAttemptWhereInput = {
      createdAt: { gte: from, ...(to ? { lte: to } : {}) },
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.document ? { document: { contains: query.document } } : {}),
      ...(query.success !== undefined ? { success: query.success } : {}),
    };

    const [items, total, summary] = await Promise.all([
      this.prisma.loginAttempt.findMany({
        where,
        include: {
          user: { select: { id: true, fullName: true, profilePhotoUrl: true } },
          session: {
            select: { id: true, endedAt: true, endReason: true, expiresAt: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.loginAttempt.count({ where }),
      this.prisma.loginAttempt.groupBy({
        by: ['success'],
        where,
        _count: { _all: true },
      }),
    ]);

    return {
      items: items.map(({ session, ...item }) => ({
        ...item,
        // a sessão que o login abriu: ativa, encerrada (com o motivo) ou vencida
        sessao: resumoDaSessao(session),
        dispositivo: descreverDispositivo(item.userAgent),
        user: item.user
          ? {
              id: item.user.id,
              name: item.user.fullName,
              photoUrl: item.user.profilePhotoUrl,
            }
          : null,
      })),
      total,
      page,
      limit,
      summary: {
        success: summary.find((item) => item.success)?._count._all ?? 0,
        failure: summary.find((item) => !item.success)?._count._all ?? 0,
      },
    };
  }

  async findOne(chave: string) {
    const rows = await this.prisma.$queryRaw<Log[]>`
      SELECT * FROM "logs" WHERE ${GROUP_KEY} = ${chave}
      ORDER BY "createdAt" ASC
    `;

    if (rows.length === 0) {
      throw new NotFoundException('Registro de atividade não encontrado');
    }

    const [people, sessoes] = await Promise.all([
      this.resolvePeople(rows),
      this.resolveSessoes(rows),
    ]);
    const grupo = this.toGroup(chave, rows, people);
    return { ...grupo, sessao: resumoDaSessao(sessoes.get(grupo.sessionId)) };
  }

  /** As sessões das escritas da página, numa consulta só */
  private async resolveSessoes(rows: Log[]) {
    const ids = [...new Set(rows.map((r) => r.sessionId).filter(Boolean))] as string[];
    const sessoes = ids.length
      ? await this.prisma.userSession.findMany({
          where: { id: { in: ids } },
          select: { id: true, endedAt: true, endReason: true, expiresAt: true },
        })
      : [];
    return new Map(sessoes.map((s) => [s.id, s] as const));
  }

  /**
   * Uma ação da tela: várias escritas amarradas pelo mesmo `requestId`.
   *
   * A linha principal é a que tem mais campos alterados — numa inscrição, é a
   * inscrição em si, e não o vínculo com o grupo que veio junto. As demais
   * viram "+N tabelas" e abrem no painel lateral.
   */
  private toGroup(chave: string, rows: Log[], people: Map<string, Person>) {
    const entries = rows.map((row) => this.toItem(row, people));

    // Tabela de verdade ganha de tabela de vínculo; empatado nisso, ganha quem
    // teve mais campos alterados.
    const peso = (entry: (typeof entries)[number]) =>
      (isMainModel(entry.model) ? 1000 : 0) + entry.changes.length;

    const principal = entries.reduce((maior, atual) =>
      peso(atual) > peso(maior) ? atual : maior,
    );

    const atingidos = new Map<string, Person>();
    entries.forEach((entry) =>
      entry.targets.forEach((target) => atingidos.set(target.id, target)),
    );

    const tabelas = new Set(entries.map((entry) => entry.model));

    /**
     * Todas as linhas do grupo vêm da mesma requisição, então a operação é uma
     * só. O `find` existe para o histórico anterior à coluna, que tem a linha
     * mas não tem a rota: ali o grupo continua se apresentando pela tabela.
     */
    const operation = rows.find((row) => row.operation)?.operation ?? null;

    // uma escrita sem sessão onde não devia já marca a ação inteira
    const foraDeSessao = rows.some((row) => row.origin === 'UNEXPECTED');

    return {
      id: chave,
      /** escrita sem sessão fora dos fluxos públicos: ataque ou erro */
      foraDeSessao,
      /** a sessão em que a ação aconteceu; nula no histórico antigo */
      sessionId: rows.find((row) => row.sessionId)?.sessionId ?? null,
      // a mais recente do grupo: é o instante em que a ação terminou
      createdAt: rows[rows.length - 1].createdAt,
      actorName: principal.actorName,
      actorPhotoUrl: principal.actorPhotoUrl,
      targets: [...atingidos.values()],
      /** a rota que executou a ação; nulo no histórico antigo */
      operation,
      /** o nome da ação, quando a rota é conhecida */
      operationLabel: operationLabel(operation),
      action: principal.action,
      actionLabel: principal.actionLabel,
      model: principal.model,
      modelLabel: principal.modelLabel,
      /** quantas tabelas a mesma ação tocou */
      tablesCount: tabelas.size,
      /** quantas escritas a ação gerou, contando repetições na mesma tabela */
      entriesCount: entries.length,
      changes: principal.changes,
      noChanges: principal.noChanges,
      /** cada escrita da ação, para o painel lateral */
      entries,
    };
  }

  /**
   * Contagem por família de ação para os cards do topo, sobre o mesmo filtro da
   * listagem. Conta escritas, e não ações agrupadas: uma inscrição cria quatro
   * registros, e é isso que o card de "criações" está dizendo.
   */
  private async summarize(where: Prisma.Sql) {
    const porAcao = await this.prisma.$queryRaw<
      { action: string; total: number }[]
    >`SELECT "action", count(*)::int AS total FROM "logs" WHERE ${where} GROUP BY "action"`;

    const soma = (acoes: string[]) =>
      porAcao
        .filter((item) => acoes.includes(item.action))
        .reduce((total, item) => total + item.total, 0);

    return {
      created: soma(['create', 'createMany']),
      updated: soma(['update', 'updateMany', 'upsert']),
      deleted: soma(['delete', 'deleteMany']),
    };
  }

  private buildWhere(query: ListLogsDto): Prisma.Sql {
    const from = query.from
      ? new Date(query.from)
      : new Date(Date.now() - DEFAULT_WINDOW_HOURS * 60 * 60 * 1000);

    const conditions: Prisma.Sql[] = [
      Prisma.sql`"createdAt" >= ${from}`,
      // Só o que as pessoas fizeram (dentro de uma sessão) e o que não devia
      // ter acontecido (escrita sem sessão fora dos fluxos públicos). Rotina,
      // webhook, fluxo público e tarefa interna são o sistema trabalhando, e
      // têm o lugar deles (tesouraria, logs do processo). O histórico anterior
      // à coluna entra quando tem autor: era alguém logado.
      Prisma.sql`("origin" IN ('SESSION', 'UNEXPECTED') OR ("origin" IS NULL AND "userId" IS NOT NULL))`,
    ];

    if (query.to) {
      conditions.push(Prisma.sql`"createdAt" <= ${new Date(query.to)}`);
    }
    if (query.model) {
      conditions.push(Prisma.sql`"model" = ${query.model}`);
    }
    if (query.action) {
      conditions.push(Prisma.sql`"action" = ${query.action}`);
    }
    if (query.operation) {
      conditions.push(Prisma.sql`"operation" = ${query.operation}`);
    }

    // "Envolvido": o que a pessoa fez e o que fizeram com ela, num campo só.
    // Funciona sozinho ou junto com o período — as duas condições entram na
    // mesma cláusula, então nenhuma depende da outra.
    if (query.userId) {
      conditions.push(
        Prisma.sql`("userId" = ${query.userId} OR ${query.userId} = ANY("targetUserIds"))`,
      );
    }

    // Salvar sem mexer em nada dispara `update` no Prisma e gerava linha de
    // log com conteúdo vazio. O middleware já não grava mais, mas metade dos
    // updates que estão na tabela é isso — e ninguém tem o que fazer com eles.
    // Criação e remoção passam direto: lá um dos lados é nulo mesmo.
    conditions.push(Prisma.sql`(
      "before" IS NULL
      OR "after" IS NULL
      OR ${semCarimbos('before')} IS DISTINCT FROM ${semCarimbos('after')}
    )`);

    // Linha sem snapshot dos dois lados: o middleware registrou a operação mas
    // não conseguiu capturar o registro (o `findMany` do `deleteMany` volta
    // vazio quando o `where` não casa, e o `createMany` de chave composta não
    // recupera o que criou). Sem conteúdo e sem atingido, não há o que mostrar.
    conditions.push(Prisma.sql`NOT (
      ("before" IS NULL OR "before" = '[]'::jsonb OR "before" = 'null'::jsonb)
      AND
      ("after" IS NULL OR "after" = '[]'::jsonb OR "after" = 'null'::jsonb)
    )`);

    return Prisma.join(conditions, ' AND ');
  }

  /**
   * Uma consulta para a página inteira, cobrindo quem executou e quem recebeu a
   * ação. Resolver dentro do laço daria dezenas de idas ao banco por página.
   */
  private async resolvePeople(rows: Log[]): Promise<Map<string, Person>> {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.userId) ids.add(row.userId);
      // no SQL cru a coluna volta como NULL quando o array está vazio; o
      // client do Prisma é que normaliza para lista vazia
      targetsRaw(row).forEach((id) => ids.add(id));
    }

    const people = new Map<string, Person>();
    if (ids.size === 0) return people;

    const users = await this.prisma.user.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, fullName: true, profilePhotoUrl: true },
    });

    users.forEach((user) =>
      people.set(user.id, {
        id: user.id,
        name: user.fullName.trim(),
        photoUrl: user.profilePhotoUrl,
      }),
    );
    return people;
  }

  /**
   * Quem recebeu a ação, por nome.
   *
   * Cadastro apagado depois some da consulta de usuários, mas o snapshot ainda
   * guarda o nome de quem era — e é justamente na linha do "removeu" que saber
   * o nome importa mais.
   */
  private targetsOf(row: Log, people: Map<string, Person>): Person[] {
    const targets = targetsRaw(row).map(
      (id): Person => people.get(id) ?? { id, name: '', photoUrl: null },
    );

    const semNome = targets.filter((target) => !target.name);
    if (semNome.length > 0) {
      const snapshot = (row.after ?? row.before) as any;
      const first = Array.isArray(snapshot) ? snapshot[0] : snapshot;
      const nomeNoSnapshot = row.model === 'User' ? first?.fullName : undefined;

      semNome.forEach((target) => {
        target.name =
          typeof nomeNoSnapshot === 'string'
            ? nomeNoSnapshot.trim()
            : 'Registro apagado';
      });
    }

    return targets;
  }

  private toItem(row: Log, people: Map<string, Person>) {
    const author = row.userId ? people.get(row.userId) : undefined;
    const changes = buildChanges(row.before, row.after);

    return {
      id: row.id,
      createdAt: row.createdAt,
      // sem autor são as rotas públicas (inscrição, redefinição de senha)
      actorId: row.userId ?? null,
      actorName: author?.name ?? 'Sistema',
      actorPhotoUrl: author?.photoUrl ?? null,
      /** quem recebeu a ação; vazio quando o registro não é sobre pessoas */
      targets: this.targetsOf(row, people),
      action: row.action,
      actionLabel: actionLabel(row.action, changes.length > 0),
      model: row.model,
      modelLabel: modelLabel(row.model),
      /** conteúdo da coluna: o que mudou, campo a campo */
      changes,
      /** save que não mexeu em nada — a tela precisa dizer isso, não "alterou" */
      noChanges: changes.length === 0,
    };
  }
}
