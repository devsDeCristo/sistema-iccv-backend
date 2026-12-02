import { UnauthorizedException } from '@nestjs/common';
import { LoginMethod, PrismaClient, SessionEndReason } from '@prisma/client';
import { contaBloqueadaNaSessao } from './bloqueio';
import { ONLINE_NO_APP_MS, avisarMonitor, derrubarAbas } from './presenca';
import { requestContext } from 'src/context/request.context';

/**
 * Sessões encerráveis pelo servidor. Cada login abre uma `UserSession`, e o
 * id dela vai no JWT (`sid`). O `JwtStrategy` confere a sessão em toda
 * requisição: encerrada, o token não vale mais, mesmo dentro das 24h.
 *
 * Para não custar uma consulta por requisição, o processo guarda o que já
 * conferiu (`vivas`) e só volta ao banco uma vez por minuto por sessão — e
 * essa ida é a mesma escrita que marca o último acesso. Encerrar neste
 * processo vale na hora; se a API rodar com mais de uma réplica, a outra
 * percebe em até `RECONFERIR_MS`.
 *
 * Inatividade: `expiresAt` anda junto com o uso — é o último uso mais
 * `INATIVIDADE_MS`, sem passar das 24h do token. Duas horas sem mexer na tela
 * e a sessão vence. Uso é a pessoa mexer, não a requisição: o site consulta as
 * notificações sozinho a cada minuto, então manda no cabeçalho `X-Inativo` há
 * quantos segundos ninguém toca na tela. Sem o cabeçalho (app, socket), a
 * própria requisição conta como uso.
 */

type Banco = Pick<PrismaClient, 'userSession'>;
type BancoComLog = Pick<PrismaClient, 'userSession' | 'log'>;

/** Igual ao `expiresIn` do `JwtModule`: a sessão não passa do token */
export const DURACAO_SESSAO_MS = 24 * 60 * 60 * 1000;
export const INATIVIDADE_MS = 2 * 60 * 60 * 1000;
export const RECONFERIR_MS = 60 * 1000;
const TETO_IPS = 20;
const TETO_USER_AGENTS = 10;

export type ContextoDaSessao = {
  ip?: string | null;
  userAgent?: string | null;
  /** a tela do site em que a requisição nasceu (cabeçalho `X-Pagina`) */
  pagina?: string | null;
  /** segundos desde a última vez que a pessoa mexeu na tela (`X-Inativo`) */
  inativo?: string | string[] | null;
};

/** Não é um `SessionEndReason`: a sessão vencida por inatividade não tem fim gravado */
type Motivo = SessionEndReason | 'INATIVIDADE';

type Viva = {
  userId: string;
  ips: Set<string>;
  userAgents: Set<string>;
  lastIp: string | null;
  lastUserAgent: string | null;
  lastPath: string | null;
  conferidaEm: number;
  /** login + 24h: a inatividade nunca empurra a sessão além disso */
  fimDoToken: number;
  /** quando vence, pelo uso que este processo já viu */
  expiraEm: number;
  /** o `expiresAt` que está no banco */
  expiraGravada: number;
};

const vivas = new Map<string, Viva>();
/**
 * Sessões encerradas neste processo (sid → quando). Fecha a corrida em que
 * uma requisição lê a sessão ainda aberta no banco, o encerramento acontece
 * logo depois, e a leitura antiga entrava na memória como válida — a sessão
 * encerrada seguia passando por até um minuto. Guardada pelo tempo de vida do
 * token: depois disso o JWT já não vale.
 */
const encerradasAqui = new Map<string, number>();
let ultimaVarredura = 0;

/** A sessão foi encerrada neste processo (o socket de presença confere) */
export const foiEncerrada = (sid: string) => encerradasAqui.has(sid);

/** o cabeçalho vem de fora: cortado para não virar texto sem teto no banco */
const ua = (texto?: string | null) => texto?.slice(0, 255) || null;

/** Quando a pessoa mexeu na tela pela última vez. Sem o número, agora. */
function ultimoUso(inativo: ContextoDaSessao['inativo'], agora: number) {
  const segundos = Number(Array.isArray(inativo) ? inativo[0] : inativo);
  return Number.isFinite(segundos) && segundos > 0
    ? agora - segundos * 1000
    : agora;
}

/** Só o caminho, sem query, com teto. Fora do formato, nada. */
export function paginaValida(texto?: string | string[] | null) {
  const valor = Array.isArray(texto) ? texto[0] : texto;
  if (!valor || !valor.startsWith('/')) return null;
  return valor.split(/[?#]/)[0].slice(0, 200);
}

/** Login, Google ou cadastro: abre a sessão e devolve o id que vai no token */
export async function abrirSessao(
  db: BancoComLog,
  userId: string,
  method: LoginMethod,
  contexto: ContextoDaSessao = {},
) {
  const ip = contexto.ip || null;
  const userAgent = ua(contexto.userAgent);
  const sessao = await db.userSession.create({
    data: {
      userId,
      method,
      expiresAt: new Date(Date.now() + INATIVIDADE_MS),
      ip,
      userAgent,
      lastIp: ip,
      lastUserAgent: userAgent,
      ips: ip ? [ip] : [],
      userAgents: userAgent ? [userAgent] : [],
    },
    select: { id: true },
  });
  // o painel de sessões não consulta sozinho: sessão nova chega pelo socket
  avisarMonitor();
  await assumirARequisicao(db, sessao.id, userId);
  return sessao.id;
}

/**
 * Login, Google e cadastro escrevem antes de a sessão existir (a conta criada,
 * o termo aceito, a conta Google atualizada). Aberta a sessão, essas escritas
 * passam a ser dela — foi a pessoa entrando —, e o que vier depois, na mesma
 * requisição, já nasce com ela.
 */
async function assumirARequisicao(db: BancoComLog, sid: string, userId: string) {
  const store = requestContext.getStore();
  if (!store?.requestId) return;
  store.sessionId = sid;
  store.userId = userId;
  store.origem = 'SESSION';
  await db.log.updateMany({
    where: { requestId: store.requestId, sessionId: null },
    data: { sessionId: sid, userId, origin: 'SESSION' },
  });
}

/** Por que a sessão caiu, no corpo do 401 — o front explica no login */
function sessaoEncerrada(motivo: Motivo | null) {
  if (motivo === SessionEndReason.BLOCKED) return contaBloqueadaNaSessao();
  return new UnauthorizedException({
    message: 'Sua sessão foi encerrada. Entre novamente.',
    code: 'SESSAO_ENCERRADA',
    motivo,
  });
}

/** Venceu antes das 24h: foi a inatividade. O painel tira da lista. */
function vencida(expiraEm: number, fimDoToken: number) {
  avisarMonitor();
  return sessaoEncerrada(expiraEm < fimDoToken ? 'INATIVIDADE' : null);
}

async function recusar(db: Banco, sid: string) {
  vivas.delete(sid);
  const linha = await db.userSession.findUnique({
    where: { id: sid },
    select: { endReason: true },
  });
  return sessaoEncerrada(linha?.endReason ?? null);
}

/**
 * Toda requisição autenticada passa aqui. Lança 401 se a sessão não vale;
 * senão, anota por onde ela está sendo usada (IP, navegador, tela).
 */
export async function conferirSessao(
  db: Banco,
  sid: string,
  userId: string,
  contexto: ContextoDaSessao = {},
  agora = Date.now(),
) {
  varrer(agora);
  if (encerradasAqui.has(sid)) throw await recusar(db, sid);
  let viva = vivas.get(sid);

  if (!viva) {
    const linha = await db.userSession.findUnique({
      where: { id: sid },
      select: {
        userId: true,
        createdAt: true,
        endedAt: true,
        endReason: true,
        expiresAt: true,
        ips: true,
        userAgents: true,
        lastIp: true,
        lastUserAgent: true,
        lastPath: true,
        lastSeenAt: true,
      },
    });
    if (!linha || linha.userId !== userId) throw sessaoEncerrada(null);
    const fimDoToken = linha.createdAt.getTime() + DURACAO_SESSAO_MS;
    const expiraEm = linha.expiresAt.getTime();
    if (linha.endedAt) throw sessaoEncerrada(linha.endReason);
    if (expiraEm <= agora) throw vencida(expiraEm, fimDoToken);
    // encerrada enquanto o banco respondia: a leitura já nasceu velha
    if (encerradasAqui.has(sid)) throw await recusar(db, sid);
    viva = {
      userId: linha.userId,
      ips: new Set(linha.ips),
      userAgents: new Set(linha.userAgents),
      lastIp: linha.lastIp,
      lastUserAgent: linha.lastUserAgent,
      lastPath: linha.lastPath,
      // o último acesso gravado, não a hora desta leitura: a sessão que volta
      // à memória (API reiniciada, ou 10 min parada) grava o uso já nesta
      // requisição. Com `agora`, só gravava se viesse outra 1 min depois, e
      // no app (online = requisição nos últimos 2 min) quem usava menos que
      // isso nunca aparecia online
      conferidaEm: linha.lastSeenAt.getTime(),
      fimDoToken,
      expiraEm,
      expiraGravada: expiraEm,
    };
    vivas.set(sid, viva);
  }

  if (viva.userId !== userId) throw sessaoEncerrada(null);
  if (viva.expiraEm <= agora) {
    vivas.delete(sid);
    throw vencida(viva.expiraEm, viva.fimDoToken);
  }
  // várias abas, a mesma sessão: vale o uso mais recente que qualquer uma viu
  viva.expiraEm = Math.max(
    viva.expiraEm,
    Math.min(
      viva.fimDoToken,
      ultimoUso(contexto.inativo, agora) + INATIVIDADE_MS,
    ),
  );

  const ip = contexto.ip || null;
  const userAgent = ua(contexto.userAgent);
  const data: Record<string, unknown> = {};

  if (ip && !viva.ips.has(ip) && viva.ips.size < TETO_IPS) {
    viva.ips.add(ip);
    data.ips = { push: ip };
  }
  if (
    userAgent &&
    !viva.userAgents.has(userAgent) &&
    viva.userAgents.size < TETO_USER_AGENTS
  ) {
    viva.userAgents.add(userAgent);
    data.userAgents = { push: userAgent };
  }
  if (ip !== viva.lastIp || userAgent !== viva.lastUserAgent) {
    viva.lastIp = ip;
    viva.lastUserAgent = userAgent;
    data.lastIp = ip;
    data.lastUserAgent = userAgent;
  }

  // o vencimento vai ao banco quando anda um minuto: no máximo uma escrita por
  // minuto de uso, e a sessão que sai da memória volta com o uso de verdade
  if (viva.expiraEm - viva.expiraGravada >= RECONFERIR_MS) {
    data.expiresAt = new Date(viva.expiraEm);
  }
  if (Object.keys(data).length || agora - viva.conferidaEm >= RECONFERIR_MS) {
    if (viva.expiraEm !== viva.expiraGravada)
      data.expiresAt = new Date(viva.expiraEm);
    // a escrita é também a conferência: encerrada em outro processo, não casa.
    // O vencimento é conferido acima, pela memória: o do banco pode estar até
    // um minuto atrás do uso, e conferir por ele derrubaria quem voltou a mexer
    // no fim das 2h
    const { count } = await db.userSession.updateMany({
      where: { id: sid, endedAt: null },
      data: { ...data, lastSeenAt: new Date(agora) },
    });
    if (!count) throw await recusar(db, sid);
    // parada há 2 min ou mais e voltou: no app isso a põe online, e só muda
    // com a requisição (não há socket para avisar). O painel busca de novo
    const voltou = agora - viva.conferidaEm >= ONLINE_NO_APP_MS;
    viva.conferidaEm = agora;
    if (voltou) avisarMonitor();
    viva.expiraGravada = viva.expiraEm;
  }

  const pagina = paginaValida(contexto.pagina);
  if (pagina && pagina !== viva.lastPath) {
    viva.lastPath = pagina;
    // não segura a resposta: perder uma tela não vale atrasar a requisição
    db.userSession
      .update({
        where: { id: sid },
        data: { lastPath: pagina, pages: { create: { userId, path: pagina } } },
      })
      .catch(() => undefined);
  }
}

/**
 * Encerra sessões abertas. `exceto` mantém a de quem pediu (troca de senha
 * pelo perfil: os outros aparelhos caem, este continua). `todas` é o botão de
 * pânico do painel: toda sessão em uso, de todo mundo.
 */
export async function encerrarSessoes(
  db: Banco,
  filtro: { ids?: string[]; userId?: string; exceto?: string; todas?: boolean },
  motivo: SessionEndReason,
  quemEncerrou?: string | null,
) {
  if (!filtro.ids?.length && !filtro.userId && !filtro.todas) return 0;
  const where = {
    endedAt: null,
    // as vencidas também têm `endedAt` nulo e ficam um ano na tabela: marcar
    // todas como encerradas pelo painel seria reescrever o histórico de um ano
    ...(filtro.todas ? { expiresAt: { gt: new Date() } } : {}),
    ...(filtro.ids ? { id: { in: filtro.ids } } : {}),
    ...(filtro.userId ? { userId: filtro.userId } : {}),
  };
  const alvo = await db.userSession.findMany({
    where,
    select: { id: true },
  });
  const ids = alvo.map((s) => s.id).filter((id) => id !== filtro.exceto);
  if (!ids.length) return 0;

  const { count } = await db.userSession.updateMany({
    where: { id: { in: ids }, endedAt: null },
    data: {
      endedAt: new Date(),
      endReason: motivo,
      endedById: quemEncerrou ?? null,
    },
  });
  const quando = Date.now();
  ids.forEach((id) => {
    vivas.delete(id);
    encerradasAqui.set(id, quando);
  });
  // as abas abertas dessas sessões caem agora, sem esperar a próxima ação
  derrubarAbas(ids);
  return count;
}

/** Sessão que ninguém usa há 10 min sai da memória; volta pelo banco */
function varrer(agora: number) {
  if (agora - ultimaVarredura < RECONFERIR_MS) return;
  ultimaVarredura = agora;
  for (const [sid, viva] of vivas) {
    if (agora - viva.conferidaEm > 10 * RECONFERIR_MS) vivas.delete(sid);
  }
  for (const [sid, quando] of encerradasAqui) {
    if (agora - quando > DURACAO_SESSAO_MS) encerradasAqui.delete(sid);
  }
}

/** Só para os testes: zera a memória entre um caso e outro */
export function esquecerSessoes() {
  vivas.clear();
  encerradasAqui.clear();
  ultimaVarredura = 0;
}
