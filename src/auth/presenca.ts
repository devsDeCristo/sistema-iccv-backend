import type { Namespace } from 'socket.io';

/**
 * Presença em tempo real: cada aba logada do site mantém um socket no
 * namespace `/presenca` (`PresencaGateway`). Aba aberta = online; fechou, o
 * socket cai e a pessoa sai do "online" na hora. As telas do painel de
 * sessões ficam na sala do monitor e recebem um aviso a cada mudança (sem
 * dados: elas buscam de novo pela rota REST, que é onde mora a autorização).
 *
 * Mesmo desenho do monitor de sessões do sistema MW. Fica num arquivo à parte
 * para `sessoes.ts` derrubar as abas de uma sessão encerrada sem depender do
 * gateway.
 */

export const SALA_DO_MONITOR = 'monitor';

/**
 * "Online" no site é ter aba aberta agora (socket). O app não abre socket: lá
 * online é ter feito requisição nos últimos 2 minutos.
 */
export const ONLINE_NO_APP_MS = 2 * 60 * 1000;
export const salaDaSessao = (sid: string) => `sessao:${sid}`;

export type Aba = {
  id: string;
  sid: string;
  userId: string;
  ip: string | null;
  userAgent: string | null;
  conectadoEm: number;
  pagina: string | null;
  paginaDesde: number;
};

let ns: Namespace | null = null;
let agendado: NodeJS.Timeout | null = null;
let versao = 0;

/**
 * Anda a cada mudança avisada: o painel em cache calculado antes dela já não
 * vale. Sem isso, o painel lido no recarregar da tela (antes da aba nova se
 * identificar) ficava 2 s em cache e a própria aba aparecia offline.
 */
export const versaoDaPresenca = () => versao;

export function definirPresenca(namespace: Namespace) {
  ns = namespace;
}

/**
 * Avisa as telas do painel. Junta as rajadas (várias abas abrindo e trocando
 * de tela juntas) num aviso a cada 2 s; ninguém no monitor, o aviso não vai a
 * lugar nenhum e não custa nada.
 */
export function avisarMonitor() {
  versao++;
  if (!ns || agendado) return;
  agendado = setTimeout(() => {
    agendado = null;
    ns?.to(SALA_DO_MONITOR).emit('sessoes:mudou');
  }, 2000);
  agendado.unref?.();
}

/** Sessões encerradas: as abas abertas delas caem na hora */
export function derrubarAbas(sids: string[]) {
  if (!ns || !sids.length) return;
  ns.in(sids.map(salaDaSessao)).disconnectSockets(true);
  avisarMonitor();
}

/** As abas abertas agora, em todos os aparelhos */
export async function abasAbertas(): Promise<Aba[]> {
  if (!ns) return [];
  const sockets = await ns.fetchSockets();
  return sockets
    .filter((s) => s.data?.sid)
    .map((s) => ({ id: s.id, ...(s.data as Omit<Aba, 'id'>) }));
}
