import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ChurchStatus, LoginFailureReason, LoginMethod } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from 'src/prisma/prisma.service';
import { UserService } from 'src/user/user.service';
import { ADMIN_AREA_ROLES, isAdminRole, Role, ROLE_LABELS } from './roles';
import { perfilEfetivo } from './tenant';
import { eventosDoTesoureiro } from './tesoureiro-do-evento';
import { eventosDoAdmin } from './admin-do-evento';
import {
  captchaValido,
  CPFS_INEXISTENTES_PARA_CAPTCHA,
  JANELA_MS,
  situacaoDoDocumento,
  situacaoDoLogin,
  umaTentativaPorVez,
} from './protecao-de-login';
import { modulosDa } from 'src/planos/modulos';
import { contaBloqueadaNaSessao, contaBloqueadaNoLogin } from './bloqueio';
import { abrirSessao } from './sessoes';
import { avisarMonitor } from './presenca';
import { avisarDiscord, limpo } from 'src/common/discord';
import { navegadorDe } from 'src/logs/alertas-de-sessao';

/** De onde veio a tentativa. O controller extrai da requisição. */
export type ContextoDeLogin = {
  ip?: string | null;
  userAgent?: string | null;
  /** token do captcha (Cloudflare Turnstile), quando a tela precisou mostrar o desafio */
  captchaToken?: string;
  /** o widget do captcha não carregou no aparelho (ver `validateUser`) */
  captchaFalhou?: boolean;
};

/** "30 segundos", "5 minutos" — o tempo que falta, arredondado para cima. */
function tempoAte(data: Date): string {
  const segundos = Math.max(1, Math.ceil((data.getTime() - Date.now()) / 1000));
  if (segundos < 60)
    return `${segundos} ${segundos === 1 ? 'segundo' : 'segundos'}`;
  const minutos = Math.ceil(segundos / 60);
  return `${minutos} ${minutos === 1 ? 'minuto' : 'minutos'}`;
}

/** IP e navegador, na linha de baixo dos avisos do Discord */
const deOnde = (contexto?: ContextoDeLogin) =>
  `IP \`${contexto?.ip ?? '?'}\`, ${navegadorDe(contexto?.userAgent)}`;

/** O bloqueio por tempo. Depois dele, toda tentativa pede captcha */
function loginBloqueado(ate: Date, mensagem: string) {
  return new HttpException(
    {
      message: mensagem,
      bloqueadoAte: ate.toISOString(),
      captchaRequired: true,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** 9ª senha errada: só entra de novo redefinindo a senha */
const CODIGO_REDEFINIR_SENHA = 'REDEFINIR_SENHA';
const exigeRedefinirSenha = () =>
  new HttpException(
    {
      message:
        'Por segurança, depois de tantas tentativas com senha errada, é preciso redefinir a senha para entrar.',
      code: CODIGO_REDEFINIR_SENHA,
    },
    HttpStatus.FORBIDDEN,
  );

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private usersService: UserService,
    private jwtService: JwtService,
    private prisma: PrismaService,
  ) {}

  async validateUserGuardRouter(user: any, test: string): Promise<any> {
    const userConsult = await this.usersService.findOne(
      user.userId,
      undefined,
      { comBloqueio: true },
    );
    if (!userConsult) {
      throw new NotFoundException('Usuário não encontrado');
    }
    // o front confere a sessão por aqui a cada troca de tela: é onde a área do
    // participante derruba quem foi bloqueado, sem consulta a mais
    if ((userConsult as { block?: unknown }).block) {
      throw contaBloqueadaNaSessao();
    }
    // o painel usa os vínculos para saber em quais igrejas a pessoa trabalha;
    // igreja inativa não dá painel (ver `VINCULO_VALE`)
    const churchRoles = userConsult.churchRoles
      .filter((vinculo) => vinculo.church.status !== ChurchStatus.INACTIVE)
      // os módulos do plano de cada igreja: o painel esconde o que está fora
      .map(({ church: { plan, ...church }, ...vinculo }) => ({
        ...vinculo,
        church: { ...church, modulos: modulosDa({ plan }) },
      }));
    // o perfil sai dos vínculos que valem, e não do gravado, que pode estar
    // atrasado (igreja desativada antes do recálculo existir)
    const role = perfilEfetivo({ role: userConsult.role, churchRoles });
    /**
     * Os eventos em que a pessoa é tesoureira (`EventTreasurer`). Não mudam o
     * perfil, mas abrem o painel: o tesoureiro(a) de evento entra só nos
     * eventos dele, e o front monta o menu com esta lista.
     */
    const eventTreasurers = await this.eventosComoTesoureiro(userConsult.id);
    /** E os de que é admin (`EventAdmin`): também abrem o painel */
    const eventAdmins = await this.eventosComoAdmin(userConsult.id);
    // a tesouraria também entra no painel, mas com abas restritas no front
    if (
      test === 'admin' &&
      !ADMIN_AREA_ROLES.includes(role) &&
      !eventTreasurers.length &&
      !eventAdmins.length
    ) {
      throw new UnauthorizedException('Usuário não é administrador');
    }
    // a igreja de que é membro (inativa não conta), para a área do participante
    const igrejaDoMembro =
      userConsult.memberChurch &&
      userConsult.memberChurch.status !== ChurchStatus.INACTIVE
        ? {
            id: userConsult.memberChurch.id,
            name: userConsult.memberChurch.name,
            modulos: modulosDa(userConsult.memberChurch),
          }
        : null;
    return {
      id: userConsult.id,
      role,
      churchRoles,
      memberChurch: igrejaDoMembro,
      eventTreasurers,
      eventAdmins,
      fullName: userConsult.fullName,
      email: userConsult.email,
      cpf: userConsult.cpf,
      badgeName: userConsult.badgeName,
      profilePhotoUrl: userConsult.profilePhotoUrl,
    };
  }

  /**
   * Quantos documentos sem cadastro este IP tentou na janela. O freio por
   * documento não pega a varredura: cada CPF é tentado uma vez só, e o "não
   * encontrado" diz quais existem. O IP pede captcha, e não bloqueia: muita
   * gente entra pelo mesmo Wi-Fi da igreja.
   */
  private async cpfsInexistentesDoIp(ip?: string | null) {
    if (!ip) return 0;
    return this.prisma.loginAttempt.count({
      where: {
        ip,
        reason: LoginFailureReason.USER_NOT_FOUND,
        createdAt: { gt: new Date(Date.now() - JANELA_MS) },
      },
    });
  }

  async validateUser(
    document: string,
    password: string,
    contexto?: ContextoDeLogin,
  ): Promise<any> {
    return umaTentativaPorVez(document, () =>
      this.conferirLogin(document, password, contexto),
    );
  }

  private async conferirLogin(
    document: string,
    password: string,
    contexto?: ContextoDeLogin,
  ): Promise<any> {
    // a checagem vem antes de tudo: bloqueado nem chega a conferir a senha
    const situacao = await this.situacao(document);

    if (situacao.exigeRedefinicao) {
      if (situacao.gravarTrava) await this.travarAteRedefinir(situacao.userId!);
      throw exigeRedefinirSenha();
    }

    if (situacao.bloqueadoAte) {
      throw loginBloqueado(
        situacao.bloqueadoAte,
        `Muitas tentativas de login com senha errada. Tente novamente em ${tempoAte(
          situacao.bloqueadoAte,
        )}.`,
      );
    }

    // varredura de CPF: muitos documentos inexistentes do mesmo IP pedem o
    // captcha também (ver `cpfsInexistentesDoIp`)
    const varredura =
      (await this.cpfsInexistentesDoIp(contexto?.ip)) >=
      CPFS_INEXISTENTES_PARA_CAPTCHA;

    // o widget não carregou no aparelho: no freio de senha errada passa, que
    // os degraus do bloqueio seguram (e a 9ª falha trava). Na varredura não há
    // bloqueio atrás — um script só diria que falhou —, então o token é exigido
    const dispensado = !!contexto?.captchaFalhou && !varredura;

    if (
      (situacao.exigeCaptcha || varredura) &&
      !dispensado &&
      !(await captchaValido(contexto?.captchaToken, contexto?.ip))
    ) {
      throw new UnauthorizedException({
        message: 'Confirme que você não é um robô para continuar.',
        captchaRequired: true,
      });
    }

    const user = await this.usersService.findByDocument(document);

    if (!user) {
      await this.registrarTentativa({
        document,
        success: false,
        reason: LoginFailureReason.USER_NOT_FOUND,
        contexto,
      });

      throw new NotFoundException('Usuário não encontrado');
    }

    if (await bcrypt.compare(password, user.password)) {
      // depois da senha, e não antes: conferir o bloqueio primeiro contaria a
      // qualquer um, com uma senha qualquer, que este CPF está bloqueado
      if (user.block) {
        await this.registrarTentativa({
          document,
          userId: user.id,
          success: false,
          reason: LoginFailureReason.BLOCKED,
          contexto,
        });
        throw contaBloqueadaNoLogin();
      }

      // o id volta para o login ligar a tentativa à sessão que ela abrir
      const tentativaId = await this.registrarTentativa({
        document,
        userId: user.id,
        success: true,
        contexto,
      });

      // Remove a senha antes de retornar. O perfil é o efetivo, e não o
      // gravado: é por ele que o front decide abrir o painel, e o gravado pode
      // estar atrasado em relação aos vínculos (igreja desativada)
      const { password: _, block: _bloqueio, ...userWithoutPassword } = user;
      return { ...userWithoutPassword, role: perfilEfetivo(user), tentativaId };
    }

    await this.registrarTentativa({
      document,
      userId: user.id,
      success: false,
      reason: LoginFailureReason.WRONG_PASSWORD,
      contexto,
    });

    // a falha de agora conta: é ela que pode pedir o captcha, bloquear ou travar
    const falhas = [new Date(), ...situacao.falhas];
    const depois = situacaoDoLogin(falhas);

    if (depois.exigeRedefinicao) {
      await this.travarAteRedefinir(user.id);
      this.avisarBloqueio(user, 'até redefinir a senha', falhas, contexto);
      throw exigeRedefinirSenha();
    }

    if (depois.bloqueadoAte) {
      this.avisarBloqueio(
        user,
        `por ${tempoAte(depois.bloqueadoAte)}`,
        falhas,
        contexto,
      );
      throw loginBloqueado(
        depois.bloqueadoAte,
        `Você errou a senha ${
          falhas.length
        } vezes. Por segurança, o login foi bloqueado por ${tempoAte(
          depois.bloqueadoAte,
        )}.`,
      );
    }

    throw new UnauthorizedException({
      message: 'Credenciais inválidas',
      captchaRequired: depois.exigeCaptcha,
    });
  }

  /** Sem `await` em quem chama: a resposta do login não espera o Discord */
  private avisarBloqueio(
    user: Parameters<typeof perfilEfetivo>[0] & { fullName: string },
    prazo: string,
    falhas: Date[],
    contexto?: ContextoDeLogin,
  ) {
    void avisarDiscord(
      `🔒 Login bloqueado ${prazo}: **${limpo(user.fullName)}** (${
        ROLE_LABELS[perfilEfetivo(user)]
      }) errou a senha ${falhas.length} vezes\n${deOnde(contexto)}`,
    );
  }

  /** Dev, super admin e admin de igreja entrando: aviso no Discord */
  private avisarEntradaDeAdmin(
    user: any,
    method: LoginMethod,
    contexto?: ContextoDeLogin,
  ) {
    if (!isAdminRole(user.role)) return;
    const igrejas =
      user.role === Role.ADMIN
        ? user.churchRoles
            .filter((v) => v.role === Role.ADMIN)
            .map((v) => limpo(v.church.name))
            .join(', ')
        : '';
    void avisarDiscord(
      `🔑 **${ROLE_LABELS[user.role]}** entrou no sistema: **${limpo(
        user.fullName,
      )}**${igrejas && ` — ${igrejas}`}\n${
        method === LoginMethod.GOOGLE ? 'Pelo Google' : 'Com senha'
      }, ${deOnde(contexto)}`,
    );
  }

  /** 9ª senha errada: só sai com a senha redefinida ou a liberação */
  private travarAteRedefinir(userId: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { passwordResetRequiredAt: new Date() },
    });
  }

  /** A situação do login deste documento — ver `protecao-de-login.ts` */
  private situacao(document: string) {
    return situacaoDoDocumento(this.prisma, document);
  }

  /**
   * Grava a tentativa de entrada, dando certo ou não.
   *
   * Nunca derruba o login: se a escrita falhar — tabela fora do ar, disco
   * cheio —, quem digitou a senha certa entra do mesmo jeito e o problema vira
   * um aviso no log da aplicação. Auditoria que barra a porta que deveria
   * observar troca um incômodo por uma interrupção.
   *
   * A senha não passa por aqui em nenhuma hipótese, nem em claro nem em hash.
   *
   * Pública porque o login com Google (`GoogleService`) grava na mesma tabela.
   */
  async registrarTentativa(dados: {
    document: string;
    userId?: string;
    success: boolean;
    reason?: LoginFailureReason;
    method?: LoginMethod;
    contexto?: ContextoDeLogin;
  }) {
    try {
      const tentativa = await this.prisma.loginAttempt.create({
        data: {
          document: dados.document,
          userId: dados.userId ?? null,
          success: dados.success,
          reason: dados.reason ?? null,
          method: dados.method ?? LoginMethod.PASSWORD,
          ip: dados.contexto?.ip ?? null,
          // o cabeçalho é longo e vem de fora: cortado para não virar um campo
          // de texto sem teto no banco
          userAgent: dados.contexto?.userAgent?.slice(0, 255) ?? null,
        },
        select: { id: true },
      });
      // senha errada mexe nos alertas do painel, que só atualiza pelo socket
      avisarMonitor();
      return tentativa?.id ?? null;
    } catch (erro) {
      this.logger.warn(
        `Não foi possível registrar a tentativa de login: ${erro?.message}`,
      );
      return null;
    }
  }

  /**
   * Emite o token, sempre de uma sessão nova (`UserSession`): o `sid` é o que
   * permite encerrar este aparelho sem esperar as 24h do token.
   */
  async login(
    { tentativaId, ...user }: any,
    contexto?: ContextoDeLogin,
    method: LoginMethod = LoginMethod.PASSWORD,
  ) {
    const sid = await abrirSessao(this.prisma, user.id, method, contexto);
    // a tentativa aponta para a sessão que abriu (aba Logins → Sessão); falhar
    // aqui não derruba o login, como no registro da tentativa
    if (tentativaId) {
      await this.prisma.loginAttempt
        // `updateMany`: a chave é composta com a data (hypertable), e o id
        // sozinho já identifica a tentativa
        .updateMany({ where: { id: tentativaId }, data: { sessionId: sid } })
        .catch((erro) =>
          this.logger.warn(`Tentativa sem sessão ligada: ${erro?.message}`),
        );
    }
    this.avisarEntradaDeAdmin(user, method, contexto);
    const payload = {
      sub: user.id,
      username: user.fullName,
      role: user.role,
      sid,
    };
    return {
      access_token: this.jwtService.sign(payload),
      // o front decide pelo perfil e por esta lista se a pessoa abre o painel
      user: {
        ...user,
        eventTreasurers: await this.eventosComoTesoureiro(user.id),
        eventAdmins: await this.eventosComoAdmin(user.id),
      },
    };
  }

  /** Os eventos em que a pessoa é tesoureira, no formato que o front guarda */
  private async eventosComoTesoureiro(userId: string) {
    return (await eventosDoTesoureiro(this.prisma, userId)).map(
      ({ kind, event }) => ({
        eventId: event.id,
        eventName: event.name,
        churchId: event.churchId,
        // o seletor de igreja das telas que ele só consulta (Membros)
        churchName: event.church.name,
        // o menu do tesoureiro(a) segue o plano da igreja do evento
        modulos: modulosDa(event.church),
        kind,
      }),
    );
  }

  /** Os eventos de que a pessoa é admin, no formato que o front guarda */
  private async eventosComoAdmin(userId: string) {
    return (await eventosDoAdmin(this.prisma, userId)).map(({ event }) => ({
      eventId: event.id,
      eventName: event.name,
      churchId: event.churchId,
      churchName: event.church.name,
      modulos: modulosDa(event.church),
    }));
  }
}
