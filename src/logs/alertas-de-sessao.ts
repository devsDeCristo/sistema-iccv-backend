import { descreverDispositivo } from './dispositivo';

/**
 * Regras de alerta do painel de sessões, puras (sem banco) para o teste.
 * Vieram do monitor de sessões do sistema MW, com os níveis ajustados para
 * quem usa o sistema aqui: muita gente no celular, trocando de Wi-Fi para 4G
 * no meio da sessão. Por isso IP que muda é aviso baixo, e só o navegador que
 * muda (token copiado para outro lugar) é alto.
 */

export type Nivel = 'alta' | 'media' | 'baixa';

export type Alerta = {
  nivel: Nivel;
  tipo: string;
  titulo: string;
  detalhe: string;
  userId?: string;
  sessionId?: string;
  /** IP ou rota, no alerta que não é de uma pessoa: diz se é o mesmo de antes */
  alvo?: string;
};

export const ORDEM_DO_NIVEL: Record<Nivel, number> = {
  alta: 0,
  media: 1,
  baixa: 2,
};

/** Sessão "em uso agora": requisição nos últimos 15 minutos */
export const EM_USO_MS = 15 * 60 * 1000;

/**
 * Rede do IP, para comparar: IPv4 inteiro (sem o prefixo ::ffff:) e IPv6
 * pelo /64. O IPv6 troca o final sozinho (endereço temporário) na mesma
 * conexão; comparar o endereço inteiro daria "IP mudou" falso.
 */
export function redeDoIp(ip: string | null | undefined): string {
  const v = String(ip ?? '')
    .trim()
    .toLowerCase()
    .split('%')[0];
  const v4 = v.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  if (!v.includes(':')) return v;
  const [cabeca, cauda = ''] = v.split('::');
  const a = cabeca ? cabeca.split(':') : [];
  const b = v.includes('::') && cauda ? cauda.split(':') : [];
  const meio = v.includes('::')
    ? Array(Math.max(0, 8 - a.length - b.length)).fill('0')
    : [];
  const grupos = [...a, ...meio, ...b].map((g) =>
    (parseInt(g, 16) || 0).toString(16),
  );
  return `${grupos.slice(0, 4).join(':')}::/64`;
}

export const redes = (ips: (string | null | undefined)[]) =>
  new Set(ips.filter(Boolean).map(redeDoIp));

/**
 * Navegador e sistema, sem versão: o Chrome que se atualiza no meio da
 * sessão continua sendo o mesmo navegador.
 */
export function navegadorDe(userAgent: string | null | undefined) {
  const d = descreverDispositivo(userAgent);
  return `${d.navegador ?? '?'} / ${d.sistema ?? '?'}`;
}

export type SessaoParaAlerta = {
  id: string;
  userId: string;
  ip: string | null;
  ips: string[];
  userAgents: string[];
  lastIp: string | null;
  lastSeenAt: number;
  /** IPs das abas abertas agora (socket de presença) */
  ipsDasAbas?: string[];
  /** o login desta sessão é o primeiro de uma rede nunca usada pela pessoa */
  ipNovo: boolean;
};

/** O que dá para dizer olhando só a sessão */
export function alertasDaSessao(s: SessaoParaAlerta): Alerta[] {
  const a: Alerta[] = [];
  const base = { userId: s.userId, sessionId: s.id };
  const navegadores = [...new Set(s.userAgents.map(navegadorDe))];

  if (navegadores.length > 1) {
    a.push({
      ...base,
      nivel: 'alta',
      tipo: 'navegador_mudou',
      titulo: 'Mesma sessão em navegadores diferentes',
      detalhe: `Indício de token copiado para outro lugar: ${navegadores.join(
        ', ',
      )}.`,
    });
  }
  if (s.ipNovo) {
    a.push({
      ...base,
      nivel: 'media',
      tipo: 'ip_novo',
      titulo: 'Entrou de uma rede nunca usada',
      detalhe: `${s.ip} não aparece em nenhum login da pessoa nos últimos 90 dias.`,
    });
  }
  const daSessao = redes(s.ips);
  const deFora = (s.ipsDasAbas ?? []).filter(
    (ip) => s.ips.length && !daSessao.has(redeDoIp(ip)),
  );
  if (deFora.length) {
    a.push({
      ...base,
      nivel: 'media',
      tipo: 'aba_outra_rede',
      titulo: 'Aba aberta de outra rede',
      detalhe: `Aba conectada de ${deFora.join(', ')}; a sessão só fez requisições de ${s.ips.join(', ')}.`,
    });
  }
  if (redes(s.ips).size > 1) {
    a.push({
      ...base,
      nivel: 'baixa',
      tipo: 'ip_mudou',
      titulo: 'IP mudou durante a sessão',
      detalhe: `IPs usados: ${s.ips.join(
        ', ',
      )}. Comum no celular (Wi-Fi ↔ 4G).`,
    });
  }
  return a;
}

/**
 * Duas sessões da mesma pessoa em uso agora, de redes diferentes: pode ser
 * alguém usando a conta junto com o dono — ou o dono no celular (4G) e no
 * computador (Wi-Fi) ao mesmo tempo. Por isso é médio, e não alto.
 */
export function alertaDeUsoSimultaneo(
  userId: string,
  sessoes: SessaoParaAlerta[],
  agora: number,
): Alerta | null {
  const emUso = sessoes.filter((s) => agora - s.lastSeenAt < EM_USO_MS);
  const ips = redes(emUso.map((s) => s.lastIp));
  if (ips.size < 2) return null;
  return {
    userId,
    nivel: 'media',
    tipo: 'uso_simultaneo',
    titulo: 'Conta em uso ao mesmo tempo em redes diferentes',
    detalhe: `${emUso.length} sessões ativas nos últimos 15 min: ${emUso
      .map((s) => s.lastIp)
      .join(', ')}.`,
  };
}

/**
 * O login desta sessão é o primeiro da rede dela? Só conta quem já tinha
 * login antes (5 min de folga para o próprio login): o primeiro acesso da
 * vida de alguém não é suspeito.
 */
export function ehIpNovo(
  sessao: { ip: string | null; createdAt: number },
  loginsDaPessoa: { ip: string | null; em: number }[],
): boolean {
  if (!sessao.ip) return false;
  const limite = sessao.createdAt - 5 * 60 * 1000;
  const anteriores = loginsDaPessoa.filter((l) => l.em < limite);
  if (!anteriores.length) return false;
  const rede = redeDoIp(sessao.ip);
  return !anteriores.some((l) => redeDoIp(l.ip) === rede);
}
