import { ConflictException, Logger } from '@nestjs/common';
import { LoginFailureReason, PrismaClient } from '@prisma/client';

const logger = new Logger('ProtecaoDeLogin');

/**
 * Freio contra senha errada repetida, por conta, em degraus:
 *
 * - 3ª falha: bloqueia 30 s, e dali em diante o login sempre pede captcha;
 * - 6ª falha: bloqueia 5 min;
 * - 9ª falha: trava até redefinir a senha (ou o super admin liberar).
 *
 * Conta só senha errada (`WRONG_PASSWORD`) das últimas 24 h, desde o último
 * acerto, a última troca de senha (`User.passwordChangedAt`) ou a liberação
 * pelo super admin (`User.loginUnlockedAt`). Documento inexistente fica de
 * fora: leva a pessoa para o cadastro, e quem digitou o CPF errado não está
 * adivinhando senha de ninguém.
 */
export const FALHAS_PARA_CAPTCHA = 3;
export const BLOQUEIOS = [
  { falhas: 3, ms: 30 * 1000 },
  { falhas: 6, ms: 5 * 60 * 1000 },
];
export const FALHAS_PARA_REDEFINIR = 9;
/** Até onde as falhas se somam (desde o último acerto, troca ou liberação) */
export const JANELA_DAS_FALHAS_MS = 24 * 60 * 60 * 1000;
/** O bloqueio mais longo: as contas que podem estar travadas por tempo agora */
const MAIOR_BLOQUEIO_MS = Math.max(...BLOQUEIOS.map((b) => b.ms));
/**
 * Documentos sem cadastro, do mesmo IP, na janela, a partir dos quais o login
 * pede captcha. Alto o bastante para um Wi-Fi de igreja em dia de inscrição;
 * baixo para quem varre CPFs.
 */
export const CPFS_INEXISTENTES_PARA_CAPTCHA = 10;
/** Janela da varredura de CPF por IP e dos alertas do painel */
export const JANELA_MS = 15 * 60 * 1000;

export type SituacaoDoLogin = {
  bloqueadoAte: Date | null;
  exigeCaptcha: boolean;
  exigeRedefinicao: boolean;
};

/**
 * @param falhas datas das senhas erradas que contam (ver acima), da mais nova
 * para a mais antiga.
 *
 * O bloqueio vem da falha que fechou o degrau (a 3ª, a 6ª) e é medido a partir
 * dela: durante o bloqueio nenhuma tentativa é gravada, então a última falha é
 * a que bloqueou. A 4ª e a 5ª não bloqueiam, só pedem captcha.
 */
export function situacaoDoLogin(
  falhas: Date[],
  agora = new Date(),
): SituacaoDoLogin {
  const n = falhas.length;
  const degrau = BLOQUEIOS.find((b) => b.falhas === n);
  const fim = degrau ? new Date(falhas[0].getTime() + degrau.ms) : null;

  return {
    bloqueadoAte: fim && agora < fim ? fim : null,
    exigeCaptcha: n >= FALHAS_PARA_CAPTCHA,
    exigeRedefinicao: n >= FALHAS_PARA_REDEFINIR,
  };
}

type MarcosDaConta = {
  passwordChangedAt: Date | null;
  loginUnlockedAt: Date | null;
  passwordResetRequiredAt: Date | null;
};

/**
 * A trava da 9ª falha vale até a senha ser trocada ou o super admin liberar
 * — o que vier depois dela.
 */
export const travadaAteRedefinir = (u: MarcosDaConta) =>
  !!u.passwordResetRequiredAt &&
  u.passwordResetRequiredAt.getTime() >
    Math.max(
      u.passwordChangedAt?.getTime() ?? 0,
      u.loginUnlockedAt?.getTime() ?? 0,
    );

/**
 * A situação do login deste documento. `falhas` volta junto para quem vai
 * somar a tentativa de agora (`situacaoDoLogin([agora, ...falhas])`).
 *
 * A troca de senha zera porque a tela do bloqueio manda usar "Esqueci minha
 * senha": sem isso, quem redefinia continuava bloqueado com a senha nova.
 */
export async function situacaoDoDocumento(
  prisma: Pick<PrismaClient, 'loginAttempt' | 'user'>,
  document: string,
) {
  const usuario = document
    ? await prisma.user.findUnique({
        where: { cpf: document },
        select: {
          id: true,
          passwordChangedAt: true,
          loginUnlockedAt: true,
          passwordResetRequiredAt: true,
        },
      })
    : null;
  // sem conta não há senha errada (é `USER_NOT_FOUND`)
  if (!usuario) {
    return {
      ...situacaoDoLogin([]),
      gravarTrava: false,
      userId: null,
      falhas: [] as Date[],
    };
  }

  const desde = new Date(Date.now() - JANELA_DAS_FALHAS_MS);
  // por conta, e não por documento: é o índice que a tabela tem
  const ultimoAcerto = await prisma.loginAttempt.findFirst({
    where: { userId: usuario.id, success: true, createdAt: { gte: desde } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  const marco = new Date(
    Math.max(
      desde.getTime(),
      ultimoAcerto?.createdAt.getTime() ?? 0,
      usuario.passwordChangedAt?.getTime() ?? 0,
      usuario.loginUnlockedAt?.getTime() ?? 0,
    ),
  );

  const linhas = await prisma.loginAttempt.findMany({
    where: {
      userId: usuario.id,
      reason: LoginFailureReason.WRONG_PASSWORD,
      createdAt: { gt: marco },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const falhas = linhas.map((l) => l.createdAt);
  const situacao = situacaoDoLogin(falhas);

  const gravada = travadaAteRedefinir(usuario);

  return {
    ...situacao,
    exigeRedefinicao: situacao.exigeRedefinicao || gravada,
    // a contagem chegou a 9 sem a trava gravada (tentativas em paralelo): quem
    // chama grava, senão ela some quando as falhas saem das 24 h
    gravarTrava: situacao.exigeRedefinicao && !gravada,
    userId: usuario.id,
    falhas,
  };
}

// ponytail: trava em memória, por processo — vale enquanto a API roda numa
// instância só (como a de `conferirSenhaAtual`). Com réplicas, vira advisory
// lock no banco ou Redis.
const emAndamento = new Set<string>();

/**
 * Uma tentativa de login por vez para cada documento. Sem isso, tentativas em
 * paralelo liam a mesma contagem de falhas: cada uma conferia a senha (N
 * chutes de uma vez) e a contagem pulava os degraus (de 2 para 4, sem os 30 s).
 * A de agora é recusada na hora, sem esperar a outra.
 */
export async function umaTentativaPorVez<T>(
  document: string,
  tentativa: () => Promise<T>,
): Promise<T> {
  if (emAndamento.has(document)) {
    throw new ConflictException(
      'Já há uma tentativa de login em andamento para esta conta. Aguarde um instante.',
    );
  }
  emAndamento.add(document);
  try {
    return await tentativa();
  } finally {
    emAndamento.delete(document);
  }
}

/**
 * As contas com o login travado agora, por id: até quando (bloqueio por
 * tempo) ou se só redefinindo a senha. Para a tela de Usuários do super admin.
 *
 * Por tempo, só quem errou dentro do maior bloqueio pode estar travado — em
 * dia comum, ninguém passa pela conta completa.
 */
export async function loginsBloqueados(
  prisma: Pick<PrismaClient, 'loginAttempt' | 'user'>,
) {
  const [recentes, travadas] = await Promise.all([
    prisma.loginAttempt.groupBy({
      by: ['userId', 'document'],
      where: {
        reason: LoginFailureReason.WRONG_PASSWORD,
        userId: { not: null },
        createdAt: { gte: new Date(Date.now() - MAIOR_BLOQUEIO_MS) },
      },
    }),
    prisma.user.findMany({
      where: { passwordResetRequiredAt: { not: null } },
      select: {
        id: true,
        passwordChangedAt: true,
        loginUnlockedAt: true,
        passwordResetRequiredAt: true,
      },
    }),
  ]);

  const bloqueados = new Map<
    string,
    { ate: Date | null; exigeRedefinicao: boolean }
  >();
  for (const u of travadas) {
    if (travadaAteRedefinir(u)) {
      bloqueados.set(u.id, { ate: null, exigeRedefinicao: true });
    }
  }
  for (const { userId, document } of recentes) {
    if (bloqueados.has(userId!)) continue;
    const { bloqueadoAte } = await situacaoDoDocumento(prisma, document);
    if (bloqueadoAte) {
      bloqueados.set(userId!, { ate: bloqueadoAte, exigeRedefinicao: false });
    }
  }
  return bloqueados;
}

/**
 * Códigos do Turnstile que dizem que o token é que não presta (robô, token
 * vencido ou repetido). Os outros são problema do servidor — chave errada,
 * erro interno da Cloudflare — e não podem trancar a porta de todo mundo.
 */
const TOKEN_RECUSADO = [
  'missing-input-response',
  'invalid-input-response',
  'timeout-or-duplicate',
];

/**
 * Confere o token do Cloudflare Turnstile.
 *
 * Turnstile e não reCAPTCHA: o gratuito do Google caiu para 10 mil
 * verificações por mês em 2026; o Turnstile não tem esse teto.
 *
 * Sem `TURNSTILE_SECRET_KEY` o captcha fica desligado (ambiente local sem
 * chave): o bloqueio por tentativas continua valendo.
 *
 * Só recusa quando a Cloudflare diz que o token é ruim. Cloudflare fora do ar
 * ou chave errada no servidor deixam passar: já aconteceu de ninguém
 * conseguir entrar por isso, e o bloqueio por tentativas segue valendo.
 */
export async function captchaValido(
  token: string | undefined,
  ip?: string | null,
): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (!token) return false;

  try {
    const resposta = await fetch(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'POST',
        body: new URLSearchParams({
          secret,
          response: token,
          ...(ip ? { remoteip: ip } : {}),
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    const corpo = (await resposta.json()) as {
      success?: boolean;
      'error-codes'?: string[];
    };
    if (corpo.success === true) return true;

    const codigos = corpo['error-codes'] ?? [];
    const recusado = codigos.some((c) => TOKEN_RECUSADO.includes(c));
    logger.warn(
      recusado
        ? `Turnstile recusou o token: ${codigos.join(', ')}`
        : // `invalid-input-secret` é a chave errada no servidor
          `Turnstile com erro, captcha dispensado: ${
            codigos.join(', ') || resposta.status
          }`,
    );
    return !recusado;
  } catch (erro) {
    logger.warn(`Turnstile sem resposta, captcha dispensado: ${erro}`);
    return true;
  }
}
