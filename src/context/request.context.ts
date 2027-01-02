import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';

/** De onde partiu a escrita. Espelha `PaymentLogSource` no schema. */
export type OrigemDaEscrita = 'PANEL' | 'WEBHOOK' | 'CRON' | 'SYSTEM';

/** De onde partiu a escrita no registro de atividades. Espelha `LogOrigin`. */
export type OrigemDoLog =
  | 'SESSION'
  | 'PUBLIC'
  | 'WEBHOOK'
  | 'CRON'
  | 'INTERNAL'
  | 'UNEXPECTED';

/**
 * As únicas rotas que escrevem sem sessão por desenho: quem ainda não entrou
 * (cadastro, login, Google) ou não consegue entrar (esqueci a senha). Escrita
 * sem sessão em qualquer outra rota é `UNEXPECTED`: rota sem proteção sendo
 * usada de fora, ou erro. Rota pública nova que escreve entra aqui, de
 * propósito — senão ela aparece como alerta.
 */
export const ESCRITAS_PUBLICAS = new Set([
  'POST /users',
  'POST /auth/login',
  'POST /auth/google',
  'POST /auth/password/forgot',
  'POST /auth/password/verify-code',
  'POST /auth/password/reset',
]);

/** A origem de uma requisição HTTP, pelo que ela traz */
export function origemDaRequisicao(
  operation: string | undefined,
  sessionId: string | undefined,
): OrigemDoLog {
  if (sessionId) return 'SESSION';
  if (operation?.includes(' /webhooks/')) return 'WEBHOOK';
  if (operation && ESCRITAS_PUBLICAS.has(operation)) return 'PUBLIC';
  return 'UNEXPECTED';
}

export interface RequestContext {
  userId?: string | null;
  /** a sessão do token (`sid`); nula fora de sessão */
  sessionId?: string | null;
  /** IP de quem pediu; nulo fora de HTTP */
  ip?: string;
  /** de onde partiu a escrita, no registro de atividades */
  origem?: OrigemDoLog;
  /**
   * Identificador da requisição. Uma ação do painel costuma escrever em várias
   * tabelas (inscrever alguém mexe em inscrição, pagamento e vínculo), e é isto
   * que amarra essas linhas como um evento só na tela de atividades.
   */
  requestId?: string;
  /**
   * O que foi pedido, no molde da rota: `POST /events/:idEvent/users/:idUser`.
   * O `requestId` diz que as escritas são da mesma ação; isto diz qual ação.
   */
  operation?: string;
  /**
   * Quem está por trás da escrita: uma pessoa, o gateway, uma rotina, ou
   * ninguém. É a primeira pergunta do log tesouraria — dinheiro que muda de
   * status sozinho e dinheiro que alguém mudou não são o mesmo evento.
   */
  source?: OrigemDaEscrita;
  /**
   * Escritas que vão ser desfeitas (a simulação de `conferirAntesDeCobrar`):
   * o log de auditoria é gravado fora da transação e sobreviveria ao
   * rollback, contando uma inscrição que nunca existiu.
   */
  semAuditoria?: boolean;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext {
  return requestContext.getStore() || {};
}

export function getCurrentUserId(): string | undefined {
  return getRequestContext().userId ?? undefined;
}

export function getCurrentRequestId(): string | undefined {
  return getRequestContext().requestId;
}

export function getCurrentOperation(): string | undefined {
  return getRequestContext().operation;
}

/**
 * Roda uma rotina automática dentro de um contexto próprio.
 *
 * Sem isto o cron escreve sem id de requisição, sem nome e sem origem: cada
 * linha vira um evento solto no log, e a reconciliação — que muda status de
 * dinheiro sem ninguém pedir — fica indistinguível de uma ação humana.
 */
export function runAsJob<T>(nome: string, executar: () => Promise<T>) {
  return requestContext.run(
    {
      requestId: randomUUID(),
      operation: `CRON ${nome}`,
      source: 'CRON',
      origem: 'CRON',
    },
    executar,
  );
}
