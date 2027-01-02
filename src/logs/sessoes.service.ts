import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  LoginFailureReason,
  LoginMethod,
  SessionEndReason,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { encerrarSessoes } from 'src/auth/sessoes';
import {
  ONLINE_NO_APP_MS,
  abasAbertas,
  versaoDaPresenca,
} from 'src/auth/presenca';
import {
  CPFS_INEXISTENTES_PARA_CAPTCHA,
  FALHAS_PARA_REDEFINIR,
  loginsBloqueados,
} from 'src/auth/protecao-de-login';
import { descreverDispositivo } from './dispositivo';
import {
  Alerta,
  alertaDeUsoSimultaneo,
  alertasDaSessao,
  ehIpNovo,
  EM_USO_MS,
  navegadorDe,
  ORDEM_DO_NIVEL,
  SessaoParaAlerta,
} from './alertas-de-sessao';
import { actionLabel, modelLabel, operationLabel } from './log-labels';

const DIA_MS = 24 * 60 * 60 * 1000;
// ponytail: o painel lê todas as sessões abertas (no máximo 24h de logins);
// paginar no banco se passar de alguns milhares
const TETO_SESSOES = 5000;

export const LIMITE_DA_FONTE = 200;
export const PERIODO_MAXIMO_MS = 31 * DIA_MS;
export const TIPOS_DA_LINHA = ['acessos', 'paginas', 'acoes'] as const;
export type TipoDaLinha = (typeof TIPOS_DA_LINHA)[number];

export type Evento = {
  /** único entre as fontes: a página seguinte repete o ms do cursor */
  id: string;
  em: string;
  tipo: 'login' | 'login_falha' | 'saida' | 'pagina' | 'acao';
  titulo: string;
  detalhe?: string | null;
  ip?: string | null;
  dispositivo?: string | null;
  /** ação: a chave do registro de atividades, para abrir o detalhe */
  logId?: string;
};

type Fonte = { eventos: Evento[]; cheia: boolean };

/**
 * Junta as fontes da linha do tempo (cada uma já em ordem decrescente). Se
 * alguma bateu no limite, o que é mais antigo que o último evento dela fica
 * para a próxima página — senão ela teria um buraco que as outras não têm.
 */
export function juntarFontes(fontes: Fonte[]) {
  const cortes = fontes
    .filter((f) => f.cheia && f.eventos.length)
    .map((f) => new Date(f.eventos[f.eventos.length - 1].em).getTime());
  const cursor = cortes.length ? Math.max(...cortes) : null;
  const eventos = fontes
    .flatMap((f) => f.eventos)
    .filter((e) => cursor === null || new Date(e.em).getTime() >= cursor)
    .sort((a, b) => b.em.localeCompare(a.em));
  return {
    eventos,
    cursor: cursor === null ? null : new Date(cursor).toISOString(),
  };
}

const TITULO_DA_SAIDA: Record<SessionEndReason, string> = {
  LOGOUT: 'Saiu',
  ADMIN: 'Sessão encerrada pelo painel',
  BLOCKED: 'Sessão encerrada: conta bloqueada',
  PASSWORD_CHANGED: 'Sessão encerrada: senha trocada',
};

const TITULO_DA_FALHA: Record<LoginFailureReason, string> = {
  WRONG_PASSWORD: 'Senha errada',
  USER_NOT_FOUND: 'Conta Google sem cadastro vinculado',
  BLOCKED: 'Tentou entrar com a conta bloqueada',
};

const pessoa = (u: {
  id: string;
  fullName: string;
  profilePhotoUrl: string | null;
}) => ({ id: u.id, name: u.fullName.trim(), photoUrl: u.profilePhotoUrl });

@Injectable()
export class SessoesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * O painel: sessões abertas agrupadas por pessoa, quem está online e os
   * alertas (das sessões e das tentativas de login das últimas 24h).
   */
  /**
   * O painel é o mesmo para todas as telas abertas: calculado no máximo uma
   * vez a cada 2 s, não importa quantos avisos de tempo real cheguem nem
   * quantos devs estejam olhando. Só "esta é a sua sessão" muda por pedido.
   * Encerrar sessões limpa o cache, para o painel mostrar na hora.
   */
  private emCache: {
    ate: number;
    versao: number;
    dados: ReturnType<SessoesService['calcularPainel']>;
  } | null = null;
  // os alertas de login varrem 24h de tentativas: mudam devagar, 30 s basta
  private loginsEmCache: { ate: number; dados: Promise<Alerta[]> } | null = null;

  async painel(minhaSessao?: string) {
    const agora = Date.now();
    // aba abriu, fechou ou trocou de tela depois do cálculo: calcula de novo
    const versao = versaoDaPresenca();
    if (!this.emCache || this.emCache.ate < agora || this.emCache.versao !== versao) {
      const dados = this.calcularPainel();
      this.emCache = { ate: agora + 2000, versao, dados };
      // falhou: a próxima tela calcula de novo
      dados.catch(() => {
        if (this.emCache?.dados === dados) this.emCache = null;
      });
    }
    const painel = await this.emCache.dados;
    return {
      ...painel,
      usuarios: painel.usuarios.map((u) => ({
        ...u,
        sessoes: u.sessoes.map((s) => ({ ...s, minha: s.id === minhaSessao })),
      })),
    };
  }

  private alertasDeLoginEmCache(desde: Date, agora: number) {
    if (!this.loginsEmCache || this.loginsEmCache.ate < agora) {
      const dados = this.alertasDeLogin(desde, agora);
      this.loginsEmCache = { ate: agora + 30_000, dados };
      dados.catch(() => {
        if (this.loginsEmCache?.dados === dados) this.loginsEmCache = null;
      });
    }
    return this.loginsEmCache.dados;
  }

  private async calcularPainel() {
    const agora = Date.now();
    const desde24h = new Date(agora - DIA_MS);

    const abertas = await this.prisma.userSession.findMany({
      where: { endedAt: null, expiresAt: { gt: new Date(agora) } },
      orderBy: { lastSeenAt: 'desc' },
      take: TETO_SESSOES,
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            profilePhotoUrl: true,
            role: true,
            block: { select: { userId: true } },
          },
        },
      },
    });
    const userIds = [...new Set(abertas.map((s) => s.userId))];

    const [primeirosLogins, alertasDeLogin, abas] = await Promise.all([
      // primeiro login com sucesso de cada IP, por pessoa (90 dias): IP novo
      userIds.length
        ? this.prisma.loginAttempt.groupBy({
            by: ['userId', 'ip'],
            where: {
              success: true,
              userId: { in: userIds },
              createdAt: { gte: new Date(agora - 90 * DIA_MS) },
            },
            _min: { createdAt: true },
          })
        : [],
      this.alertasDeLoginEmCache(desde24h, agora),
      abasAbertas(),
    ]);
    const abasPorSessao = new Map<string, typeof abas>();
    for (const aba of abas) {
      abasPorSessao.set(aba.sid, [...(abasPorSessao.get(aba.sid) ?? []), aba]);
    }

    const loginsPorPessoa = new Map<
      string,
      { ip: string | null; em: number }[]
    >();
    for (const r of primeirosLogins) {
      const lista = loginsPorPessoa.get(r.userId!) ?? [];
      lista.push({ ip: r.ip, em: r._min.createdAt?.getTime() ?? 0 });
      loginsPorPessoa.set(r.userId!, lista);
    }

    const alertas: Alerta[] = [...alertasDeLogin];
    const porPessoa = new Map<string, SessaoParaAlerta[]>();
    const sessoes = abertas.map((s) => {
      const dispositivo = descreverDispositivo(s.lastUserAgent ?? s.userAgent);
      const abasDela = (abasPorSessao.get(s.id) ?? []).sort(
        (a, b) => b.paginaDesde - a.paginaDesde,
      );
      // sem navegador identificado é o app, que não abre socket
      const online =
        abasDela.length > 0 ||
        (!dispositivo.navegador &&
          agora - s.lastSeenAt.getTime() < ONLINE_NO_APP_MS);
      const paraAlerta: SessaoParaAlerta = {
        id: s.id,
        userId: s.userId,
        ip: s.ip,
        ips: s.ips,
        userAgents: s.userAgents,
        lastIp: s.lastIp,
        lastSeenAt: online ? agora : s.lastSeenAt.getTime(),
        ipsDasAbas: abasDela.map((a) => a.ip).filter(Boolean) as string[],
        ipNovo: ehIpNovo(
          { ip: s.ip, createdAt: s.createdAt.getTime() },
          loginsPorPessoa.get(s.userId) ?? [],
        ),
      };
      porPessoa.set(s.userId, [...(porPessoa.get(s.userId) ?? []), paraAlerta]);
      const daSessao = alertasDaSessao(paraAlerta);
      alertas.push(...daSessao);
      return {
        id: s.id,
        userId: s.userId,
        method: s.method,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        lastSeenAt: s.lastSeenAt,
        online,
        emUso: online || agora - s.lastSeenAt.getTime() < EM_USO_MS,
        /** as abas abertas agora, a mais recente primeiro */
        abas: abasDela.map((a) => ({
          id: a.id,
          pagina: a.pagina,
          paginaDesde: new Date(a.paginaDesde),
          conectadoEm: new Date(a.conectadoEm),
          ip: a.ip,
        })),
        ip: s.ip,
        lastIp: s.lastIp,
        ips: s.ips,
        lastPath: s.lastPath,
        dispositivo,
        userAgent: s.lastUserAgent ?? s.userAgent,
        navegadores: [...new Set(s.userAgents.map(navegadorDe))],
        ipNovo: paraAlerta.ipNovo,
        alertas: daSessao.map((a) => a.tipo),
        minha: false,
      };
    });

    for (const [userId, lista] of porPessoa) {
      const alerta = alertaDeUsoSimultaneo(userId, lista, agora);
      if (alerta) alertas.push(alerta);
    }
    alertas.sort((x, y) => ORDEM_DO_NIVEL[x.nivel] - ORDEM_DO_NIVEL[y.nivel]);

    // quem aparece só nos alertas (senha errada sem sessão aberta)
    const conhecidos = new Map(abertas.map((s) => [s.userId, s.user]));
    const faltam = [
      ...new Set(
        alertas.map((a) => a.userId).filter((id) => id && !conhecidos.has(id)),
      ),
    ] as string[];
    if (faltam.length) {
      const extras = await this.prisma.user.findMany({
        where: { id: { in: faltam } },
        select: {
          id: true,
          fullName: true,
          profilePhotoUrl: true,
          role: true,
          block: { select: { userId: true } },
        },
      });
      extras.forEach((u) => conhecidos.set(u.id, u));
    }

    const usuarios = userIds.map((id) => {
      const u = conhecidos.get(id)!;
      const minhas = sessoes.filter((s) => s.userId === id);
      return {
        ...pessoa(u),
        role: u.role,
        bloqueada: !!u.block,
        online: minhas.some((s) => s.online),
        ultimoAcesso: minhas[0]?.lastSeenAt ?? null,
        sessoes: minhas,
        alertas: alertas
          .filter((a) => a.userId === id)
          .map(({ nivel, tipo, titulo }) => ({ nivel, tipo, titulo })),
      };
    });

    const contar = (n: Alerta['nivel']) =>
      alertas.filter((a) => a.nivel === n).length;

    return {
      geradoEm: new Date(agora),
      resumo: {
        online: usuarios.filter((u) => u.online).length,
        sessoesAbertas: sessoes.length,
        usuariosComSessao: usuarios.length,
        alertas: {
          alta: contar('alta'),
          media: contar('media'),
          baixa: contar('baixa'),
        },
      },
      usuarios,
      alertas: alertas.map((a) => {
        const u = a.userId ? conhecidos.get(a.userId) : null;
        return { ...a, user: u ? { ...pessoa(u), role: u.role } : null };
      }),
    };
  }

  /** Alertas das tentativas de login: senha errada, varredura, bloqueio */
  private async alertasDeLogin(desde: Date, agora: number): Promise<Alerta[]> {
    const [falhas, ipsVariosUsuarios, varreduras, travados, bloqueadas, foraDeSessao] =
      await Promise.all([
        this.prisma.loginAttempt.groupBy({
          by: ['userId'],
          where: {
            reason: LoginFailureReason.WRONG_PASSWORD,
            userId: { not: null },
            createdAt: { gte: desde },
          },
          _count: { _all: true },
        }),
        // um IP errando a senha de várias contas: tentativa em massa (ou o
        // Wi-Fi da igreja num dia de evento — por isso o nível sobe com o número)
        this.prisma.$queryRaw<{ ip: string; contas: number; falhas: number }[]>`
          SELECT "ip", COUNT(DISTINCT "userId")::int AS contas, COUNT(*)::int AS falhas
            FROM "login_attempts"
           WHERE "reason" = 'WRONG_PASSWORD' AND "createdAt" >= ${desde} AND "ip" IS NOT NULL
           GROUP BY "ip"
          HAVING COUNT(DISTINCT "userId") >= 3`,
        this.prisma.loginAttempt.groupBy({
          by: ['ip'],
          where: {
            reason: LoginFailureReason.USER_NOT_FOUND,
            method: LoginMethod.PASSWORD,
            ip: { not: null },
            createdAt: { gte: desde },
          },
          _count: { _all: true },
          having: { ip: { _count: { gte: CPFS_INEXISTENTES_PARA_CAPTCHA } } },
        }),
        // a mesma conta da tela de Usuários: bloqueio por tempo ou trava da 9ª
        loginsBloqueados(this.prisma),
        this.prisma.loginAttempt.groupBy({
          by: ['userId'],
          where: {
            reason: LoginFailureReason.BLOCKED,
            userId: { not: null },
            createdAt: { gte: desde },
          },
          _count: { _all: true },
        }),
        // escrita sem sessão numa rota que não é fluxo público
        this.prisma.log.groupBy({
          by: ['operation'],
          where: { origin: 'UNEXPECTED', createdAt: { gte: desde } },
          _count: { _all: true },
        }),
      ]);

    const alertas: Alerta[] = [];
    for (const f of falhas) {
      const n = f._count._all;
      if (n < 3) continue;
      alertas.push({
        nivel: n >= 10 ? 'alta' : 'media',
        tipo: 'senha_errada',
        titulo: 'Senha errada repetidas vezes',
        detalhe: `${n} tentativas com senha errada em 24h.`,
        userId: f.userId!,
      });
    }
    for (const v of ipsVariosUsuarios) {
      alertas.push({
        nivel: v.contas >= 10 ? 'alta' : 'media',
        tipo: 'ip_varias_contas',
        titulo: 'Um IP errando a senha de várias contas',
        detalhe: `${v.ip} errou a senha de ${v.contas} contas (${v.falhas} tentativas) em 24h.`,
        alvo: v.ip,
      });
    }
    for (const v of varreduras) {
      alertas.push({
        nivel: 'alta',
        tipo: 'varredura_cpf',
        titulo: 'Varredura de CPF',
        detalhe: `${v.ip} tentou ${v._count._all} documentos sem cadastro em 24h.`,
        alvo: v.ip!,
      });
    }
    for (const [userId, { ate, exigeRedefinicao }] of travados) {
      alertas.push(
        exigeRedefinicao
          ? {
              nivel: 'alta',
              tipo: 'login_travado',
              titulo: 'Login travado até redefinir a senha',
              detalhe: `${FALHAS_PARA_REDEFINIR} senhas erradas seguidas: só entra redefinindo a senha ou com a liberação na tela de Usuários.`,
              userId,
            }
          : {
              nivel: 'media',
              tipo: 'login_travado',
              titulo: 'Login bloqueado por senha errada agora',
              detalhe: `Bloqueado por mais ${Math.ceil(
                (ate!.getTime() - agora) / 60000,
              )} min.`,
              userId,
            },
      );
    }
    for (const f of foraDeSessao) {
      alertas.push({
        nivel: 'alta',
        tipo: 'escrita_fora_de_sessao',
        titulo: 'Alteração no sistema fora de sessão',
        detalhe: `${f._count._all} escrita(s) em 24h por ${
          f.operation ?? 'rota desconhecida'
        } sem ninguém logado. Rota sem proteção sendo usada de fora, ou erro: veja em Atividades.`,
        alvo: f.operation ?? undefined,
      });
    }
    for (const b of bloqueadas) {
      alertas.push({
        nivel: 'media',
        tipo: 'bloqueada_tentou',
        titulo: 'Conta bloqueada tentando entrar',
        detalhe: `${b._count._all} tentativa(s) com a senha certa em 24h.`,
        userId: b.userId!,
      });
    }
    if (
      process.env.NODE_ENV === 'production' &&
      !process.env.TURNSTILE_SECRET_KEY
    ) {
      alertas.push({
        nivel: 'alta',
        tipo: 'captcha_desligado',
        titulo: 'Captcha desligado no servidor',
        detalhe:
          'Sem TURNSTILE_SECRET_KEY: o freio de senha errada só bloqueia, nunca pede o captcha.',
      });
    }
    return alertas;
  }

  /**
   * Encerra sessões escolhidas no painel. A de quem pede nunca entra: para
   * ela existe o Sair.
   */
  async encerrar(ids: string[], quemPede: { userId: string; sid: string }) {
    const alvo = ids.filter((id) => id !== quemPede.sid);
    if (!alvo.length) {
      throw new BadRequestException(
        'Para sair da sua própria sessão, use Sair.',
      );
    }
    const encerradas = await encerrarSessoes(
      this.prisma,
      { ids: alvo },
      SessionEndReason.ADMIN,
      quemPede.userId,
    );
    this.emCache = null;
    return { encerradas };
  }

  /** Pânico: toda sessão em uso no sistema, menos a de quem pede */
  async encerrarTodas(quemPede: { userId: string; sid: string }) {
    const encerradas = await encerrarSessoes(
      this.prisma,
      { todas: true, exceto: quemPede.sid },
      SessionEndReason.ADMIN,
      quemPede.userId,
    );
    this.emCache = null;
    return { encerradas };
  }

  /** Todas as sessões de uma pessoa; para quem pede, as outras dele */
  async encerrarDaPessoa(
    userId: string,
    quemPede: { userId: string; sid: string },
  ) {
    const encerradas = await encerrarSessoes(
      this.prisma,
      { userId, exceto: quemPede.sid },
      SessionEndReason.ADMIN,
      quemPede.userId,
    );
    this.emCache = null;
    return { encerradas };
  }

  /**
   * O histórico de uma sessão só (aba Logins → sessão que já acabou): o
   * aparelho, como entrou e como terminou, as telas abertas nela e o que a
   * pessoa fez nela (pelo `sessionId` de cada escrita).
   */
  async historicoDaSessao(id: string) {
    const s = await this.prisma.userSession.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, fullName: true, profilePhotoUrl: true } },
        endedBy: { select: { fullName: true } },
      },
    });
    if (!s) throw new NotFoundException('Sessão não encontrada');
    const fim = s.endedAt ?? (s.expiresAt.getTime() < Date.now() ? s.expiresAt : new Date());
    const [telas, acoes] = await Promise.all([
      this.prisma.sessionPageView.findMany({
        where: { sessionId: id },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }),
      this.prisma.log.findMany({
        // o que foi feito nesta sessão; o histórico anterior à coluna não tem
        // sessão gravada e entra pela pessoa e pelo horário
        where: {
          OR: [
            { sessionId: id },
            { sessionId: null, origin: null, userId: s.userId, createdAt: { gte: s.createdAt, lte: fim } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: { id: true, createdAt: true, requestId: true, operation: true, model: true, action: true },
      }),
    ]);

    const eventos: Evento[] = [];
    if (s.endedAt) {
      eventos.push({
        id: `s:${s.id}`,
        em: s.endedAt.toISOString(),
        tipo: 'saida',
        titulo: TITULO_DA_SAIDA[s.endReason!] ?? 'Sessão encerrada',
        detalhe: s.endReason === SessionEndReason.ADMIN && s.endedBy ? `por ${s.endedBy.fullName.trim()}` : null,
        ip: s.lastIp,
      });
    }
    const grupos = new Map<string, Evento & { escritas: number }>();
    for (const r of acoes) {
      const chave = r.requestId ?? r.id;
      const g = grupos.get(chave);
      if (g) {
        g.escritas += 1;
        continue;
      }
      grupos.set(chave, {
        id: `a:${chave}`,
        em: r.createdAt.toISOString(),
        tipo: 'acao',
        titulo: operationLabel(r.operation) ?? `${actionLabel(r.action)} · ${modelLabel(r.model)}`,
        logId: chave,
        escritas: 1,
      });
    }
    eventos.push(
      ...[...grupos.values()].map(({ escritas, ...e }) => ({
        ...e,
        detalhe: escritas > 1 ? `${escritas} alterações` : null,
      })),
      ...telas.map((t) => ({
        id: `p:${t.id}`,
        em: t.createdAt.toISOString(),
        tipo: 'pagina' as const,
        titulo: t.path,
      })),
      {
        id: `l:${s.id}`,
        em: s.createdAt.toISOString(),
        tipo: 'login',
        titulo:
          s.method === LoginMethod.GOOGLE
            ? 'Entrou pelo Google'
            : s.method === LoginMethod.SIGNUP
              ? 'Criou a conta e entrou'
              : 'Entrou',
        ip: s.ip,
        dispositivo: descreverDispositivo(s.userAgent).resumo,
      },
    );
    eventos.sort((a, b) => b.em.localeCompare(a.em));

    return {
      id: s.id,
      user: pessoa(s.user),
      method: s.method,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      lastSeenAt: s.lastSeenAt,
      endedAt: s.endedAt,
      endReason: s.endReason,
      endedBy: s.endedBy ? s.endedBy.fullName.trim() : null,
      estado: s.endedAt ? 'encerrada' : s.expiresAt.getTime() <= Date.now() ? 'expirada' : 'ativa',
      ip: s.ip,
      lastIp: s.lastIp,
      ips: s.ips,
      dispositivo: descreverDispositivo(s.lastUserAgent ?? s.userAgent),
      userAgent: s.lastUserAgent ?? s.userAgent,
      navegadores: [...new Set(s.userAgents.map(navegadorDe))],
      eventos,
    };
  }

  /**
   * A linha do tempo de uma pessoa: entradas, saídas, telas e ações, num
   * período. Cada fonte traz no máximo `LIMITE_DA_FONTE`; a próxima página
   * pede `ate = cursor` e o front descarta os repetidos pelo id.
   */
  async linhaDoTempo(
    userId: string,
    de: Date,
    ate: Date,
    tipos: Set<TipoDaLinha>,
  ) {
    if (
      Number.isNaN(de.getTime()) ||
      Number.isNaN(ate.getTime()) ||
      de >= ate
    ) {
      throw new BadRequestException('Período inválido.');
    }
    if (ate.getTime() - de.getTime() > PERIODO_MAXIMO_MS) {
      throw new BadRequestException('Período máximo: 31 dias.');
    }
    const periodo = { gte: de, lte: ate };
    const cheia = (n: number) => n >= LIMITE_DA_FONTE;
    const consultas: Promise<Fonte>[] = [];

    if (tipos.has('acessos')) {
      consultas.push(
        this.prisma.loginAttempt
          .findMany({
            where: { userId, createdAt: periodo },
            orderBy: { createdAt: 'desc' },
            take: LIMITE_DA_FONTE,
          })
          .then((rows) => ({
            cheia: cheia(rows.length),
            eventos: rows.map((r) => ({
              id: `l:${r.id}`,
              em: r.createdAt.toISOString(),
              tipo: r.success ? ('login' as const) : ('login_falha' as const),
              titulo: r.success
                ? r.method === LoginMethod.GOOGLE
                  ? 'Entrou pelo Google'
                  : r.method === LoginMethod.SIGNUP
                    ? 'Criou a conta e entrou'
                    : 'Entrou'
                : TITULO_DA_FALHA[r.reason!] ?? 'Falha no login',
              ip: r.ip,
              dispositivo: descreverDispositivo(r.userAgent).resumo,
            })),
          })),
        this.prisma.userSession
          .findMany({
            where: { userId, endedAt: periodo },
            orderBy: { endedAt: 'desc' },
            take: LIMITE_DA_FONTE,
            include: { endedBy: { select: { fullName: true } } },
          })
          .then((rows) => ({
            cheia: cheia(rows.length),
            eventos: rows.map((r) => ({
              id: `s:${r.id}`,
              em: r.endedAt!.toISOString(),
              tipo: 'saida' as const,
              titulo: TITULO_DA_SAIDA[r.endReason!] ?? 'Sessão encerrada',
              detalhe:
                r.endReason === SessionEndReason.ADMIN && r.endedBy
                  ? `por ${r.endedBy.fullName.trim()}`
                  : null,
              ip: r.lastIp,
              dispositivo: descreverDispositivo(r.lastUserAgent).resumo,
            })),
          })),
      );
    }

    if (tipos.has('paginas')) {
      consultas.push(
        this.prisma.sessionPageView
          .findMany({
            where: { userId, createdAt: periodo },
            orderBy: { createdAt: 'desc' },
            take: LIMITE_DA_FONTE,
          })
          .then((rows) => ({
            cheia: cheia(rows.length),
            eventos: rows.map((r) => ({
              id: `p:${r.id}`,
              em: r.createdAt.toISOString(),
              tipo: 'pagina' as const,
              titulo: r.path,
            })),
          })),
      );
    }

    if (tipos.has('acoes')) {
      consultas.push(
        this.prisma.log
          .findMany({
            where: { userId, createdAt: periodo },
            orderBy: { createdAt: 'desc' },
            take: LIMITE_DA_FONTE,
            select: {
              id: true,
              createdAt: true,
              requestId: true,
              operation: true,
              model: true,
              action: true,
            },
          })
          .then((rows) => {
            // as escritas de uma mesma requisição viram uma ação só
            const grupos = new Map<string, Evento & { escritas: number }>();
            for (const r of rows) {
              const chave = r.requestId ?? r.id;
              const g = grupos.get(chave);
              if (g) {
                g.escritas += 1;
                continue;
              }
              grupos.set(chave, {
                id: `a:${chave}`,
                em: r.createdAt.toISOString(),
                tipo: 'acao',
                titulo:
                  operationLabel(r.operation) ??
                  `${actionLabel(r.action)} · ${modelLabel(r.model)}`,
                logId: chave,
                escritas: 1,
              });
            }
            return {
              cheia: cheia(rows.length),
              eventos: [...grupos.values()].map(({ escritas, ...e }) => ({
                ...e,
                detalhe: escritas > 1 ? `${escritas} alterações` : null,
              })),
            };
          }),
      );
    }

    return juntarFontes(await Promise.all(consultas));
  }
}
