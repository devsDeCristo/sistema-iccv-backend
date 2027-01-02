import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ChurchStatus, LoginMethod, SessionEndReason } from '@prisma/client';
import { abrirSessao, encerrarSessoes } from 'src/auth/sessoes';
import { PrismaService } from '../prisma';
import { UserDTO } from './dto/user.dto';
import {
  ADMIN_AREA_ROLES,
  ADMIN_ROLES,
  CHURCH_ROLES,
  Role,
  SUPER_ADMIN_ROLES,
  isAdminRole,
  isDevRole,
  ROLE_LABELS,
} from 'src/auth/roles';
import { avisarDiscord, limpo } from 'src/common/discord';
import { JwtService } from '@nestjs/jwt';
import {
  perfilEfetivo,
  SELECT_TENANT,
  VINCULO_VALE,
  TenantRequester,
  VinculoDeIgreja,
  churchIdsComPerfil,
  isSuperAdmin,
  tenantChurchIds,
  userChurchScope,
  pessoasDasIgrejas,
} from 'src/auth/tenant';
import { alcanceDoAdminDeEvento } from 'src/auth/admin-do-evento';

import {
  aplicarConsentimento,
  paraLista,
  separarSensiveis,
} from './dados-sensiveis';
import { ContextoDoAceite, registrarAceite } from 'src/terms/terms.service';
import { conferirSenhaAtual, hashDaSenha } from 'src/auth/senha';
import { UpdateMeDto } from './dto/update-me.dto';
import { MailService } from 'src/mail/mail.service';
import { LOGO_DO_EMAIL } from 'src/mail/logo';
import { escapeHtml } from 'src/quadrante/quadrante-pdf';
import { EMAIL_EM_USO, mascararEmail, mudaAcesso } from './acesso';
import { SELECT_MODULOS } from 'src/planos/modulos';
import { podeBloquear } from 'src/auth/bloqueio';
import { historicoDaConta } from './exclusao';
import { notificarPedidoDeMembro } from 'src/notificacoes/notificar';
import { caminhosDosCurriculos } from 'src/oportunidades/formulario';
import { apagarDoBucket } from 'src/oportunidades/bucket';
import { loginsBloqueados } from 'src/auth/protecao-de-login';
import { nascimentoNoFuturo } from 'src/utils/age';

const NASCIMENTO_NO_FUTURO =
  'A data de nascimento não pode ser hoje nem no futuro.';

/** A senha de quem é cadastrado pelo painel, até a pessoa redefinir */
const SENHA_PADRAO =
  '$2b$10$QGF/lucztAy.bqQFEQcSOOjP3fGMZfSsCIl4t.dfFo15Hh0v/C8xW';

@Injectable()
export class UserService {
  private readonly logger = new Logger(UserService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private mailService: MailService,
  ) {}

  /**
   * `peloPainel`: o super admin cadastrando outra pessoa. A conta nasce sem
   * sessão e a resposta não leva token — a pessoa não entrou no sistema, e o
   * token da conta dela não pode parar no navegador de quem cadastrou.
   */
  async create(
    data: UserDTO,
    contexto: ContextoDoAceite = {},
    { peloPainel = false }: { peloPainel?: boolean } = {},
  ) {
    const userCpfExists = await this.prisma.user.findFirst({
      where: {
        cpf: data.cpf,
      },
    });

    if (userCpfExists) {
      throw new ConflictException('Já existe um usuario com este cpf!');
    }

    // o DTO deixa o e-mail opcional por causa da edição; no cadastro ele é
    // obrigatório — é por ele que chegam a redefinição de senha e os avisos
    if (!data.email) {
      throw new BadRequestException('Informe o e-mail.');
    }
    if (await this.emailEmUso(data.email)) {
      throw new ConflictException(EMAIL_EM_USO);
    }
    // `new Date(null)` é 01/01/1970: a pessoa passava por adulta e o termo do
    // responsável do menor nunca era pedido (ver docs/inscricoes.md)
    if (!data.birthday || isNaN(new Date(data.birthday).getTime())) {
      throw new BadRequestException('Informe a data de nascimento.');
    }
    if (nascimentoNoFuturo(data.birthday)) {
      throw new BadRequestException(NASCIMENTO_NO_FUTURO);
    }

    // fora do try: igreja inválida é 400, e não o 500 genérico lá de baixo
    const igrejaPedida = await this.igrejaDaInscricao(data.requestedChurchId);

    try {
      data.birthday = new Date(data.birthday);
      // const eventId = data.eventId;
      // delete data.eventId;

      // nem igreja nem permissão vêm do corpo: o cadastro é público, e quem se
      // cadastra não escolhe o tenant nem o próprio perfil
      const {
        churchId: _lente,
        churchRoles: _vinculos,
        acceptedTerms,
        sensitiveDataConsent,
        requestedChurchId: _pedida,
        otherChurchName,
        ...corpo
      } = data;
      const [sensiveis, cadastro] = separarSensiveis(corpo);

      const user = await this.prisma.user.create({
        data: {
          ...cadastro,
          ...aplicarConsentimento(sensiveis, sensitiveDataConsent, null),
          // o cadastro é público: a permissão nunca vem do corpo da requisição.
          // Promoção de perfil só acontece pelo painel (PUT /users/:id por admin).
          role: Role.USER,
          // a senha que a pessoa escolheu no cadastro; o do painel não manda
          // e fica com a padrão, como sempre
          password: cadastro.password
            ? await hashDaSenha(cadastro.password)
            : SENHA_PADRAO,
          // a igreja escolhida é um pedido, não um vínculo: o admin aceita
          // em Membros. "Outra" fica só como o nome que a pessoa escreveu.
          requestedChurchId: igrejaPedida,
          otherChurchName: igrejaPedida
            ? null
            : otherChurchName?.trim() || null,
        },
      });

      if (igrejaPedida) {
        await notificarPedidoDeMembro(this.prisma, user.id, igrejaPedida);
      }

      // o aceite marcado na tela de cadastro, com de onde ele veio
      if (acceptedTerms === true) {
        await registrarAceite(this.prisma, user.id, contexto);
      }

      // o hash não sai daqui: a tela guarda este objeto no navegador, e com o
      // hash em mãos dá para tentar adivinhar a senha fora do sistema
      const { password: _hash, ...semSenha } = user;
      if (peloPainel) return { user: semSenha };

      // o cadastro já devolve a pessoa logada: é uma entrada, com sessão
      // própria e registro em `LoginAttempt` como qualquer login
      const sid = await abrirSessao(
        this.prisma,
        user.id,
        LoginMethod.SIGNUP,
        contexto,
      );
      await this.registrarEntradaDoCadastro(user, sid, contexto);
      // o nome, como no login: com o CPF aqui, ele saía em todo log de
      // requisição (o rótulo do log é o `username` do token)
      const payload = { username: user.fullName, sub: user.id, sid };
      return {
        access_token: this.jwtService.sign(payload),
        user: semSenha,
      };
    } catch (error) {
      throw new InternalServerErrorException();
    }
  }

  /**
   * A entrada do cadastro no registro de entradas: todo início de sessão fica
   * lá, seja login por senha, pelo Google ou conta nova. Falhar aqui não
   * desfaz o cadastro (como no login, a auditoria não barra a porta).
   */
  private async registrarEntradaDoCadastro(
    user: { id: string; cpf: string },
    sessionId: string,
    contexto: ContextoDoAceite,
  ) {
    await this.prisma.loginAttempt
      .create({
        data: {
          document: user.cpf,
          userId: user.id,
          success: true,
          method: LoginMethod.SIGNUP,
          sessionId,
          ip: contexto.ip ?? null,
          userAgent: contexto.userAgent?.slice(0, 255) ?? null,
        },
      })
      .catch((erro) =>
        this.logger.warn(`Entrada do cadastro não registrada: ${erro?.message}`),
      );
  }

  /**
   * A igreja escolhida na inscrição, conferida: precisa existir e estar
   * ativa (são as que a tela oferece). Vazia, a pessoa não escolheu.
   */
  private async igrejaDaInscricao(churchId?: string) {
    if (!churchId) return null;
    const igreja = await this.prisma.church.findFirst({
      where: { id: churchId, status: ChurchStatus.ACTIVE },
      select: { id: true },
    });
    if (!igreja) {
      throw new BadRequestException('Escolha uma igreja da lista');
    }
    return igreja.id;
  }

  /**
   * A conta dev só é alterada por outro dev. Rebaixar, trocar dados pessoais ou
   * mexer na foto são todos caminhos para tomar a conta ou para se passar por
   * ela, então a checagem é do alvo, não do campo.
   *
   * É uma trava separada do recorte por igreja: o dev não pertence a igreja
   * nenhuma, então `assertCanReachUser` sozinho não o protege de um super
   * admin, que atravessa todas.
   *
   * A conta do super admin segue a mesma hierarquia: só um dev, ou ele
   * mesmo, a altera. Sem isso um super admin rebaixava outro, e um admin
   * trocava a foto do super admin inscrito num evento da igreja dele.
   */
  private assertDevAccountIsUntouchable(
    targetRole?: number | null,
    requesterRole?: number | null,
    propriaConta = false,
  ) {
    if (propriaConta || isDevRole(requesterRole)) return;

    if (isDevRole(targetRole) || targetRole === Role.SUPER_ADMIN) {
      // a mensagem não conta o perfil de quem está do outro lado
      throw new ForbiddenException(
        'Você não tem permissão para alterar o cadastro desta pessoa',
      );
    }
  }

  /** Mesma trava, quando só os ids estão em mãos */
  private async assertDevAccountIsUntouchableById(
    requesterId: string | undefined,
    targetId: string,
  ) {
    if (!requesterId) return;

    const [target, requester] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: targetId },
        select: { role: true },
      }),
      this.prisma.user.findUnique({
        where: { id: requesterId },
        select: { role: true },
      }),
    ]);

    this.assertDevAccountIsUntouchable(
      target?.role,
      requester?.role,
      requesterId === targetId,
    );
  }

  async setProfilePhoto(
    id: string,
    photoUrl: string,
    requesterId?: string,
  ): Promise<UserDTO> {
    // as duas travas: a igreja diz quem o admin alcança, e a do dev protege
    // uma conta que não pertence a igreja nenhuma
    // trocar a foto é alterar o cadastro: só admin, não tesouraria
    await this.assertCanReachUser(requesterId, id, [Role.ADMIN]);
    await this.assertDevAccountIsUntouchableById(requesterId, id);

    return this.prisma.user.update({
      where: { id },
      data: { profilePhotoUrl: photoUrl },
    });
  }

  /**
   * @param requesterId admin que pediu a lista. Sem ele nenhum recorte é
   * aplicado (chamada interna).
   */
  async findAll(filters?: Partial<UserDTO>, requesterId?: string) {
    const requester = requesterId ? await this.getRequester(requesterId) : null;

    /**
     * Lente de igreja: a lista responde como se quem pediu fosse admin só
     * daquela igreja. Serve ao super admin, que enxerga todas, e a quem
     * administra mais de uma e quer olhar uma de cada vez.
     *
     * Igreja que a pessoa não alcança é ignorada — a lente estreita o recorte,
     * nunca amplia.
     */
    // gerenciar pessoas é trabalho de admin: as igrejas onde ela é só
    // tesouraria não entram na lista
    const alcance = churchIdsComPerfil(requester, [Role.ADMIN]);
    const podeUsarLente =
      !!filters?.churchId &&
      (isSuperAdmin(requester) || alcance.includes(filters.churchId));

    const lente = podeUsarLente
      ? userChurchScope({
          role: Role.ADMIN,
          churchRoles: [
            { churchId: filters!.churchId as string, role: Role.ADMIN },
          ],
        })
      : {};

    /**
     * O admin de evento (a lista é a do "adicionar inscrito") alcança as
     * pessoas da igreja dos eventos dele, somadas às da igreja que administra,
     * se administrar alguma. Sem perfil de admin, o `userChurchScope` vem
     * vazio — "sem recorte" —, então ele só entra quando há igreja de admin.
     */
    const igrejasDoEvento =
      requesterId && !isSuperAdmin(requester)
        ? (await alcanceDoAdminDeEvento(this.prisma, requesterId)).churchIds
        : [];
    const doPerfil =
      isSuperAdmin(requester) || alcance.length
        ? userChurchScope(requester, [Role.ADMIN])
        : null;
    // nem admin de igreja nem de evento: ninguém (e não todo mundo)
    if (!doPerfil && !igrejasDoEvento.length) return [];
    const base = igrejasDoEvento.length
      ? {
          OR: [
            ...(doPerfil ? [doPerfil] : []),
            pessoasDasIgrejas(igrejasDoEvento),
          ],
        }
      : doPerfil ?? {};

    const recortes = [base, lente].filter(
      (recorte) => Object.keys(recorte).length > 0,
    );

    // as igrejas que mandam nos eventos mostrados em cada linha: as do admin
    // (e as dos eventos de que é admin) ou, para o super admin, a que ele
    // escolheu na lente
    const churchIds = podeUsarLente
      ? [filters!.churchId as string]
      : igrejasDoEvento.length
      ? [...alcance, ...igrejasDoEvento]
      : tenantChurchIds(requester, [Role.ADMIN]);

    const users = await this.prisma.user.findMany({
      where: {
        fullName: { contains: filters?.fullName || undefined },
        email: { contains: filters?.email || undefined },
        // `AND` e não espalhar os dois: ambos usam a chave `OR` e um
        // sobrescreveria o outro no objeto
        ...(recortes.length ? { AND: recortes } : {}),
      },
      orderBy: {
        role: 'asc',
      },
      include: {
        // o bloqueio, com motivo e autor, é só do super admin: o admin da
        // igreja não bloqueia nem lê o motivo
        block: isSuperAdmin(requester)
          ? {
              select: {
                reason: true,
                blockedAt: true,
                blockedBy: { select: { id: true, fullName: true } },
              },
            }
          : false,
        // os vínculos de painel: é o que diferencia um admin do outro na lista
        // do super admin, que enxerga os de todas as igrejas
        churchRoles: {
          select: {
            role: true,
            church: { select: { id: true, name: true } },
          },
        },
        events: {
          // quem participa de evento de outra igreja entra na lista pelo
          // vínculo local, mas o evento de lá não aparece junto
          where: churchIds
            ? { event: { churchId: { in: churchIds } } }
            : undefined,
          include: {
            event: {
              select: {
                id: true,
                name: true,
                status: true,
                // a coluna Eventos mostra só os que ainda não terminaram
                endDate: true,
              },
            },
          },
        },
      },
    });

    // Os campos da conta (hash da senha, dízimo, datas de controle) não saem
    // para ninguém. O super admin, soberano, vê o cadastro — a tela de
    // Usuários é dele. Os outros perfis só usam esta lista para escolher
    // alguém ("adicionar inscrito", quartos): recebem só a identificação.
    // Até 30/11/2026 o admin de evento recebia CPF, saúde e dízimo de toda a
    // igreja por aqui.
    if (isSuperAdmin(requester)) {
      const travados = await loginsBloqueados(this.prisma);
      return users.map((user) => ({
        ...paraLista(user, true),
        // o `block` sai de toda lista, menos desta: o include acima só o
        // traz para o super admin
        block: user.block,
        loginBloqueadoAte: travados.get(user.id)?.ate ?? null,
        loginExigeRedefinicao: !!travados.get(user.id)?.exigeRedefinicao,
      }));
    }
    return users.map((user) => ({
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      profilePhotoUrl: user.profilePhotoUrl,
      role: user.role,
      churchRoles: user.churchRoles,
      events: user.events,
    }));
  }

  /**
   * Algum outro cadastro já usa este e-mail. É a única trava contra repetido:
   * o banco não tem índice único (há repetidos antigos).
   *
   * ponytail: checagem antes de gravar, sem trava — dois cadastros com o mesmo
   * e-mail no mesmo instante passam. Vira índice único quando os repetidos
   * antigos forem resolvidos.
   */
  private async emailEmUso(email: string, excetoId?: string) {
    return !!(await this.prisma.user.findFirst({
      where: { email, ...(excetoId ? { id: { not: excetoId } } : {}) },
      select: { id: true },
    }));
  }

  async findByDocument(document: string) {
    if (!document) return null;

    // os vínculos vão junto: é com eles que o painel monta o que a pessoa
    // administra em cada igreja logo depois do login — só os que valem
    return this.prisma.user.findUnique({
      where: { cpf: document },
      include: {
        churchRoles: {
          where: VINCULO_VALE,
          select: { role: true, church: { select: { id: true, name: true } } },
        },
        // na mesma busca, e não numa a mais: o login confere o bloqueio por
        // aqui (só os dois logins usam este método)
        block: { select: { userId: true } },
      },
    });
  }

  /**
   * @param requesterId quem pediu o cadastro. Usuário comum só lê o próprio;
   * o painel lê quem estiver na sua igreja.
   */
  async findOne(
    id: string,
    requesterId?: string,
    /**
     * Traz `block` junto, na mesma busca: é por onde o `/auth/validate`
     * confere o bloqueio sem consulta a mais. Fora dele não vem — o cadastro
     * que o painel lê não conta que a pessoa está bloqueada.
     */
    { comBloqueio = false } = {},
  ) {
    await this.assertCanReachUser(requesterId, id);

    const user = await this.prisma.user.findFirst({
      where: { id },
      include: {
        ...(comBloqueio ? { block: { select: { userId: true } } } : {}),
        // o painel precisa saber em quais igrejas a pessoa trabalha. A
        // situação vai junto: a sessão (`/auth/validate`) descarta as
        // inativas, e a tela de permissões mostra todas. Os módulos do plano
        // de cada uma dizem o que o painel mostra nela
        churchRoles: {
          select: {
            role: true,
            church: {
              select: { id: true, name: true, status: true, ...SELECT_MODULOS },
            },
          },
        },
        // a igreja de que é membro, com os módulos dela: a área do
        // participante mostra Solicitações só a quem é membro de uma igreja
        // que usa o módulo
        memberChurch: {
          select: { id: true, name: true, status: true, ...SELECT_MODULOS },
        },
      },
    });
    if (!user) return null;

    // A pessoa pode ser de outra igreja (basta se inscrever num evento desta):
    // os campos da conta, com o dízimo, não saem para ninguém por aqui. A ficha
    // (saúde, religião, emergência) só para quem administra a pessoa (LGPD, art. 11)
    const comFicha = await this.podeVerSensiveis(requesterId, id);

    return {
      ...paraLista(user, comFicha),
      // o formulário de edição marca o consentimento por esta data
      ...(comFicha ? { sensitiveConsentAt: user.sensitiveConsentAt } : {}),
      ...(comBloqueio ? { block: (user as { block?: unknown }).block } : {}),
    };
  }

  /**
   * Os dados sensíveis saem para o próprio titular, chamada interna, super
   * admin/dev e quem é **admin** de uma igreja que alcança a pessoa.
   */
  private async podeVerSensiveis(
    requesterId: string | undefined,
    targetId: string,
  ) {
    if (!requesterId || requesterId === targetId) return true;

    const requester = await this.getRequester(requesterId);
    // o admin de evento administra as pessoas que alcança, como o da igreja
    if (await this.alcancaComoAdminDeEvento(requesterId, targetId)) {
      return true;
    }
    if (!ADMIN_AREA_ROLES.includes(requester?.role as Role)) return false;
    const scope = userChurchScope(requester, [Role.ADMIN]);
    if (!Object.keys(scope).length) return true; // super admin/dev

    const alcancavel = await this.prisma.user.findFirst({
      where: { id: targetId, ...scope },
      select: { id: true },
    });
    return !!alcancavel;
  }

  /**
   * Monta a lista de vínculos que vai substituir a atual.
   *
   * O super admin define a lista inteira. O admin só mexe nas igrejas que ele
   * administra: os vínculos da pessoa nas outras são preservados como estão —
   * sem isso, um admin de uma igreja apagaria, sem querer ou de propósito, a
   * permissão que a pessoa tem na igreja vizinha.
   */
  private async resolveVinculos(
    requester: TenantRequester | null,
    targetId: string,
    pedidos: VinculoDeIgreja[],
  ): Promise<VinculoDeIgreja[]> {
    const limpos = (pedidos ?? []).map((vinculo) => ({
      churchId: vinculo.churchId,
      role: Number(vinculo.role),
    }));

    if (limpos.some((vinculo) => !CHURCH_ROLES.includes(vinculo.role))) {
      throw new BadRequestException(
        'Só admin e tesouraria são perfis de igreja',
      );
    }

    const igrejas = limpos.map((vinculo) => vinculo.churchId);
    if (new Set(igrejas).size !== igrejas.length) {
      throw new BadRequestException(
        'Cada igreja aceita um perfil só por pessoa',
      );
    }

    if (igrejas.length) {
      const existentes = await this.prisma.church.count({
        where: { id: { in: igrejas } },
      });

      if (existentes !== new Set(igrejas).size) {
        throw new BadRequestException('Igreja não encontrada');
      }
    }

    const atuais = await this.prisma.userChurchRole.findMany({
      where: { userId: targetId },
      select: { churchId: true, role: true },
    });

    if (isSuperAdmin(requester)) {
      await this.assertLiderSegueAdmin(targetId, atuais, limpos);
      return limpos;
    }

    const minhas = churchIdsComPerfil(requester, [Role.ADMIN]);

    if (!minhas.length) {
      throw new ForbiddenException(
        'Você não administra nenhuma igreja para dar permissões',
      );
    }

    const forasteira = igrejas.find((churchId) => !minhas.includes(churchId));
    if (forasteira) {
      throw new ForbiddenException(
        'Você só dá permissão nas igrejas que administra',
      );
    }

    const preservados = atuais.filter(
      (vinculo) => !minhas.includes(vinculo.churchId),
    );

    const final = [...preservados, ...limpos];
    await this.assertLiderSegueAdmin(targetId, atuais, final);
    return final;
  }

  /**
   * O líder espiritual de uma igreja (o pastor, `Church.spiritualLeaderId`) é
   * admin dela: o vínculo nasce com o cadastro do líder, e é por ele que o
   * pastor entra no painel e dá a sua confirmação nas Solicitações. Sem ele,
   * as solicitações da igreja ficam presas em "aguardando pastor".
   *
   * Por isso tirar o admin do líder — ou trocar por tesouraria — pede trocar
   * o líder em Igrejas antes. Só barra a **perda**: o líder que já está sem o
   * vínculo (dado antigo) não trava outras edições do cadastro dele.
   */
  private async assertLiderSegueAdmin(
    targetId: string,
    atuais: VinculoDeIgreja[],
    final: VinculoDeIgreja[],
  ) {
    const eraAdmin = atuais
      .filter((vinculo) => vinculo.role === Role.ADMIN)
      .map((vinculo) => vinculo.churchId);
    const segueAdmin = final
      .filter((vinculo) => vinculo.role === Role.ADMIN)
      .map((vinculo) => vinculo.churchId);
    const perdidas = eraAdmin.filter(
      (churchId) => !segueAdmin.includes(churchId),
    );
    if (!perdidas.length) return;

    const liderada = await this.prisma.church.findFirst({
      where: { id: { in: perdidas }, spiritualLeaderId: targetId },
      select: { name: true },
    });
    if (liderada) {
      throw new ConflictException(
        `É o líder espiritual de ${liderada.name}: troque o líder em Igrejas antes de tirar o admin dele nessa igreja`,
      );
    }
  }

  private async assertChurchExists(churchId: string) {
    const church = await this.prisma.church.findUnique({
      where: { id: churchId },
      select: { id: true },
    });

    if (!church) {
      throw new BadRequestException('Igreja não encontrada');
    }
  }

  /**
   * Dado de pessoa só sai para ela mesma ou para o painel da igreja dela.
   * Sem `requesterId` (chamada interna) nada é checado.
   */
  private async assertCanReachUser(
    requesterId: string | undefined,
    targetId: string,
    roles: number[] = ADMIN_AREA_ROLES,
  ) {
    if (!requesterId || requesterId === targetId) return;

    const requester = await this.getRequester(requesterId);

    // o admin de evento alcança as pessoas da igreja dos eventos dele, tenha
    // ou não perfil em outra igreja
    if (await this.alcancaComoAdminDeEvento(requesterId, targetId)) return;

    if (!ADMIN_AREA_ROLES.includes(requester?.role as Role)) {
      throw new ForbiddenException('Você só pode ver o seu cadastro');
    }

    await this.assertUserInScope(requester, targetId, roles);
  }

  /** Uma igreja que ele administra alcança a pessoa? */
  private async alcancaComoAdminDaIgreja(
    requester: TenantRequester | null,
    targetId: string,
  ) {
    const scope = userChurchScope(requester, [Role.ADMIN]);
    if (!Object.keys(scope).length) return true; // super admin/dev
    const alcancavel = await this.prisma.user.findFirst({
      where: { id: targetId, ...scope },
      select: { id: true },
    });
    return !!alcancavel;
  }

  /**
   * O admin de evento alcança as pessoas da igreja dos eventos dele (é o que
   * a tela de Membros mostra a ele), e não as de outras igrejas.
   */
  private async alcancaComoAdminDeEvento(
    requesterId: string,
    targetId: string,
  ) {
    const { churchIds } = await alcanceDoAdminDeEvento(
      this.prisma,
      requesterId,
    );
    if (!churchIds.length) return false;
    const alcancavel = await this.prisma.user.findFirst({
      where: { id: targetId, ...pessoasDasIgrejas(churchIds) },
      select: { id: true },
    });
    return !!alcancavel;
  }

  private async getRequester(requesterId: string) {
    return this.prisma.user.findUnique({
      where: { id: requesterId },
      select: SELECT_TENANT,
    });
  }

  /** Barra o admin que tenta alcançar alguém de outra igreja. */
  private async assertUserInScope(
    requester: { role?: number | null; churchId?: string | null } | null,
    targetId: string,
    // quem alcança: admin e tesouraria para ler; só admin para alterar
    roles: number[] = ADMIN_AREA_ROLES,
  ) {
    const scope = userChurchScope(requester, roles);
    if (!Object.keys(scope).length) return;

    const alcancavel = await this.prisma.user.findFirst({
      where: { id: targetId, ...scope },
      select: { id: true },
    });

    if (!alcancavel) {
      throw new ForbiddenException('Este usuário é de outra igreja');
    }
  }

  /**
   * @param requesterId usuário autenticado que disparou a edição. Quando ausente
   * (chamada interna), nenhuma restrição de permissão é aplicada.
   */
  /**
   * O próprio cadastro, pela tela de perfil — o id é sempre o do token.
   *
   * Aqui a pessoa muda os dados dela e nada além: perfil de acesso, vínculos e
   * senha não passam (a senha tem rota própria, que confere a atual). O CPF é a
   * identidade de login e não muda por aqui. O e-mail é por onde chega a
   * redefinição de senha: trocá-lo pede a senha atual, senão quem pegasse um
   * navegador aberto trocaria o e-mail e, em seguida, a senha.
   */
  async updateMe(userId: string, dto: UpdateMeDto) {
    const atual = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { cpf: true, email: true, password: true, fullName: true },
    });

    if (!atual) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const {
      currentPassword,
      cpf,
      role: _perfil,
      churchRoles: _vinculos,
      churchId: _lente,
      password: _senha,
      acceptedTerms: _aceite,
      ...dados
    } = dto;

    if (cpf !== undefined && cpf !== atual.cpf) {
      throw new ForbiddenException(
        'O CPF é a sua identificação de acesso e não pode ser alterado por aqui. Fale com a organização.',
      );
    }

    const email = dados.email?.trim();
    if (email && email.toLowerCase() !== atual.email.trim().toLowerCase()) {
      // sem a senha não é tentativa errada: não conta para a trava
      if (!currentPassword) {
        throw new BadRequestException(
          'Para trocar o e-mail, confirme a sua senha atual',
        );
      }
      await conferirSenhaAtual(userId, currentPassword, atual);
    }

    return this.update(userId, dados as UserDTO, userId, { peloPerfil: true });
  }

  /**
   * Quem pode trocar a foto deste cadastro. Separado de `setProfilePhoto` para
   * o controller perguntar antes do upload: conferir depois deixava qualquer
   * autenticado subir arquivo para o storage em nome de outra pessoa.
   */
  async assertPodeTrocarFoto(requesterId: string | undefined, id: string) {
    // trocar a foto é alterar o cadastro: só admin, não tesouraria
    await this.assertCanReachUser(requesterId, id, [Role.ADMIN]);
    await this.assertDevAccountIsUntouchableById(requesterId, id);
  }

  /**
   * @param opcoes.peloPerfil a chamada vem de `updateMe`, que já aplicou as
   * regras do próprio cadastro (CPF fixo, e-mail com senha atual)
   */
  async update(
    id: string,
    data: UserDTO,
    requesterId?: string,
    opcoes: { peloPerfil?: boolean } = {},
  ) {
    const userExists = await this.prisma.user.findUnique({
      where: {
        id,
      },
    });

    if (!userExists) {
      throw new NotFoundException('User does not exists!');
    }

    // a igreja de membro não se troca pelo cadastro: só na inscrição, e
    // depois só o admin ou a tesouraria da igreja, em Membros
    delete data.requestedChurchId;
    delete data.otherChurchName;

    if (data.birthday && nascimentoNoFuturo(data.birthday)) {
      throw new BadRequestException(NASCIMENTO_NO_FUTURO);
    }

    /** vínculos a gravar; `undefined` significa "não mexi neles" */
    let vinculosParaSalvar: VinculoDeIgreja[] | undefined;

    if (requesterId) {
      const requester = await this.getRequester(requesterId);

      const requesterIsAdmin = isAdminRole(requester?.role);
      const requesterIsDev = isDevRole(requester?.role);
      // o dev entra aqui junto com o super admin: ele tem o mesmo poder, e sem
      // isso não editaria quem administra o sistema nem concederia vínculos
      const requesterIsSuperAdmin = SUPER_ADMIN_ROLES.includes(
        requester?.role as Role,
      );

      /**
       * O admin de evento edita o perfil das pessoas que alcança (as da
       * igreja dos eventos dele), e só o perfil: nem permissão, nem e-mail ou
       * CPF — com o e-mail trocado, o "esqueci a senha" daria a conta a ele —,
       * nem quem tem perfil de painel, que é assunto do admin da igreja.
       */
      // (quem é admin de uma igreja e admin de evento em outra, sobre as
      // pessoas desta, também entra aqui)
      const comoAdminDeEvento =
        requesterId !== id &&
        !requesterIsSuperAdmin &&
        !(
          requesterIsAdmin &&
          (await this.alcancaComoAdminDaIgreja(requester, id))
        ) &&
        (await this.alcancaComoAdminDeEvento(requesterId, id));
      if (comoAdminDeEvento) {
        const deIgreja = await this.prisma.userChurchRole.count({
          where: { userId: id },
        });
        if (deIgreja || SUPER_ADMIN_ROLES.includes(userExists.role as Role)) {
          throw new ForbiddenException(
            'Você não tem permissão para alterar o cadastro desta pessoa',
          );
        }
        if (mudaAcesso(data, userExists)) {
          throw new ForbiddenException(
            'O e-mail e o CPF só são trocados pelo admin da igreja',
          );
        }
      }

      // usuário comum só edita o próprio cadastro
      if (!requesterIsAdmin && requesterId !== id && !comoAdminDeEvento) {
        throw new ForbiddenException('Você só pode editar o seu cadastro');
      }

      // e só pelo perfil (`PUT /users/me`): por esta rota ele trocaria o CPF de
      // acesso ou o e-mail de recuperação sem confirmar a senha atual
      if (!requesterIsAdmin && !opcoes.peloPerfil && !comoAdminDeEvento) {
        throw new ForbiddenException(
          'Para editar o seu cadastro, use a tela de perfil',
        );
      }

      // Nenhum campo da conta dev, e não só o `role`: com o e-mail trocado, um
      // super admin pediria a redefinição de senha pelo CPF do dev
      // (POST /auth/password/request, que envia o código para o e-mail
      // gravado) e assumiria a conta sem nunca tocar na permissão.
      this.assertDevAccountIsUntouchable(
        userExists.role,
        requester?.role,
        requesterId === id,
      );

      // só admin altera permissão — para os demais o campo é ignorado,
      // já que o formulário de perfil devolve o usuário inteiro no payload
      if (!requesterIsAdmin || comoAdminDeEvento) {
        delete data.role;
        delete data.churchRoles;
      } else {
        if (!requesterIsSuperAdmin) {
          // o super admin não é editável por quem está abaixo dele: sem esta
          // linha um admin rebaixaria o dono do sistema
          if (userExists.role === Role.SUPER_ADMIN) {
            throw new ForbiddenException(
              'Você não tem permissão para alterar o cadastro desta pessoa',
            );
          }

          // só as igrejas onde ele é admin: quem é admin em A e tesouraria
          // em B não edita o cadastro de quem só tem relação com B
          await this.assertUserInScope(requester, id, [Role.ADMIN]);

          // Tomada de conta: com o e-mail trocado, o "esqueci a senha" manda
          // o código para o endereço novo e a conta passa a ser de quem
          // trocou. Estar no escopo do admin não protege ninguém — basta ter
          // se inscrito num evento da igreja, ou ter sido posto como membro
          // dela pela busca, que alcança o sistema todo. Até 30/11/2026 o
          // admin trocava o e-mail de quem não tinha painel; agora o acesso
          // de outra pessoa só o super admin troca. A própria pessoa troca
          // pelo perfil, confirmando a senha.
          if (requesterId !== id && mudaAcesso(data, userExists)) {
            throw new ForbiddenException(
              'O e-mail e o CPF de outra pessoa só são trocados pelo super ' +
                'admin. A própria pessoa troca pelo perfil.',
            );
          }
        }

        // o perfil global só tem três valores: dev, super admin e usuário
        // comum. Admin e tesouraria moram nos vínculos, um por igreja.
        if (data.role !== undefined) {
          if (![Role.DEV, Role.SUPER_ADMIN, Role.USER].includes(data.role)) {
            throw new BadRequestException(
              'Admin e tesouraria são definidos por igreja, em churchRoles',
            );
          }

          // o perfil de super admin não se concede a si mesmo: sem esta trava
          // qualquer admin virava super admin com um PUT no próprio id
          if (data.role === Role.SUPER_ADMIN && !requesterIsSuperAdmin) {
            throw new ForbiddenException(
              'Somente o super admin concede o perfil de super admin',
            );
          }

          // conceder dev é privilégio de dev, e não de super admin: senão
          // qualquer super admin criaria um dev e entraria pela porta que a
          // trava de conta dev acabou de fechar
          if (data.role === Role.DEV && !requesterIsDev) {
            throw new ForbiddenException(
              'Apenas o perfil Dev pode conceder o acesso Dev',
            );
          }
        }

        if (data.churchRoles !== undefined) {
          vinculosParaSalvar = await this.resolveVinculos(
            requester,
            id,
            data.churchRoles,
          );
        }
      }
    }

    /**
     * Sai tudo o que não é coluna de `users`:
     *
     * - `churchRoles` virou tabela própria e é gravado logo abaixo;
     * - `churchId` hoje é só a lente da listagem;
     * - a senha nunca passa por aqui — iria em texto puro e nenhum login
     *   voltaria a funcionar. Quem troca senha é `POST /auth/password/*`, que
     *   grava o hash bcrypt.
     */
    const {
      churchRoles: _vinculosDoCorpo,
      churchId: _lenteDoCorpo,
      password: _senha,
      // o aceite dos termos é gravado por `POST /terms/accept`, pelo titular
      acceptedTerms: _aceite,
      sensitiveDataConsent,
      ...corpo
    } = data;
    // saúde e religião só entram com consentimento — ver `dados-sensiveis.ts`
    const [sensiveis, resto] = separarSensiveis(corpo);
    const campos = {
      ...resto,
      ...aplicarConsentimento(
        sensiveis,
        sensitiveDataConsent,
        userExists.sensitiveConsentAt,
      ),
    };

    // só na troca: quem já divide o e-mail com outro cadastro (repetido
    // antigo) continua salvando o resto dos dados
    if (
      data.email !== undefined &&
      data.email !== userExists.email &&
      (await this.emailEmUso(data.email, id))
    ) {
      throw new ConflictException(EMAIL_EM_USO);
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.user.update({ data: campos, where: { id } });

        if (vinculosParaSalvar !== undefined) {
          await tx.userChurchRole.deleteMany({ where: { userId: id } });

          if (vinculosParaSalvar.length) {
            await tx.userChurchRole.createMany({
              data: vinculosParaSalvar.map((vinculo) => ({
                userId: id,
                churchId: vinculo.churchId,
                role: vinculo.role,
              })),
            });
          }
        }

        // `role` é derivado: fica sempre igual ao mais alto dos vínculos, na
        // mesma transação que os escreve. É ele que os guards de rota leem, e
        // duas fontes divergindo é como uma permissão sobra ou some sem
        // ninguém pedir.
        const atual = await tx.user.findUnique({
          where: { id },
          select: SELECT_TENANT,
        });

        const efetivo = perfilEfetivo(atual);

        if (atual && atual.role !== efetivo) {
          await tx.user.update({ where: { id }, data: { role: efetivo } });
        }
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // só a mensagem: o erro do Prisma traz os argumentos, com o cadastro
      this.logger.error(
        `Falha ao atualizar o cadastro: ${(error as Error)?.message}`,
      );
      throw new InternalServerErrorException();
    }

    // Troca de e-mail feita por outra pessoa: o endereço antigo é avisado. Se
    // a troca foi indevida, é o único jeito de o dono saber — o "esqueci a
    // senha" já vai para o endereço novo.
    if (
      requesterId &&
      requesterId !== id &&
      data.email !== undefined &&
      data.email !== userExists.email &&
      userExists.email
    ) {
      await this.avisaTrocaDeEmail(userExists, data.email, requesterId);
    }
  }

  /**
   * Bloqueia a conta: ela não entra mais no sistema, e as sessões abertas são
   * encerradas — caem na próxima requisição (`JwtStrategy`). Bloquear de novo só troca o motivo.
   * A recusa não diz por quê — o motivo contaria o perfil da pessoa.
   */
  async bloquear(alvoId: string, reason: string, requesterId: string) {
    const { quemPede, alvo } = await this.assertPodeBloquear(
      alvoId,
      requesterId,
    );

    await this.prisma.userBlock.upsert({
      where: { userId: alvoId },
      create: { userId: alvoId, reason, blockedById: requesterId },
      update: { reason, blockedById: requesterId, blockedAt: new Date() },
    });

    // os aparelhos abertos caem na próxima requisição, em qualquer rota
    await encerrarSessoes(
      this.prisma,
      { userId: alvoId },
      SessionEndReason.BLOCKED,
      requesterId,
    );

    // sem o motivo: ele é interno, só o super admin vê
    avisarDiscord(
      `⛔ Conta bloqueada: **${limpo(alvo.fullName)}** (${
        ROLE_LABELS[alvo.role] ?? 'Usuário'
      }), por ${limpo(quemPede.fullName)}`,
    );

    return { message: 'Conta bloqueada' };
  }

  /** Desbloqueia: a pessoa volta a entrar. O histórico fica na auditoria. */
  async desbloquear(alvoId: string, requesterId: string) {
    await this.assertPodeBloquear(alvoId, requesterId);

    await this.prisma.userBlock.deleteMany({ where: { userId: alvoId } });

    return { message: 'Conta desbloqueada' };
  }

  /**
   * Solta o login travado por senha errada — o bloqueio por tempo e a trava da
   * 9ª falha: as falhas de antes de agora deixam de contar (ver
   * `situacaoDoDocumento`).
   */
  async liberarLogin(alvoId: string) {
    // sem a trava do bloqueio de conta: liberar só deixa tentar de novo, e um
    // super admin travado precisa que outro o solte
    const { count } = await this.prisma.user.updateMany({
      where: { id: alvoId },
      data: { loginUnlockedAt: new Date() },
    });
    if (!count) throw new NotFoundException('Usuário não encontrado');

    return { message: 'Login liberado' };
  }

  /**
   * Exclui a conta de vez — só o dev, e nunca a própria. Só conta sem
   * histórico: inscrição, pagamento, check-in e afins são registro dos eventos
   * e da tesouraria, e apagá-los junto sumiria com dinheiro e presença. Com
   * histórico a recusa diz o que a conta tem.
   *
   * O resto vai junto pelo próprio banco: vínculos de igreja e de evento,
   * contas Google, códigos, aceites de termo e bloqueio (`Cascade`); onde a
   * pessoa só aparece como autora ou líder fica a referência vazia
   * (`SetNull`). A auditoria registra a exclusão com o cadastro de antes.
   */
  async excluir(alvoId: string, requesterId: string) {
    if (alvoId === requesterId) {
      throw new ForbiddenException('Você não pode excluir a própria conta');
    }

    const alvo = await this.prisma.user.findUnique({
      where: { id: alvoId },
      select: {
        id: true,
        _count: {
          select: {
            events: true,
            waitlists: true,
            checkins: true,
            bedrooms: true,
            transports: true,
            TeamOnUsers: true,
            news: true,
          },
        },
      },
    });
    if (!alvo) throw new NotFoundException('Usuário não encontrado');

    // `Payment.userId` não tem relação no schema: conta à parte
    const pagamentos = await this.prisma.payment.count({
      where: { userId: alvoId },
    });

    const historico = historicoDaConta({ ...alvo._count, pagamentos });
    if (historico.length) {
      throw new ConflictException(
        `Esta conta tem histórico e não pode ser excluída: ${historico.join(
          ', ',
        )}.`,
      );
    }

    // o cascade leva as candidaturas, mas não os currículos guardados no bucket
    const candidaturas = await this.prisma.opportunityInterest.findMany({
      where: { userId: alvoId },
      select: { answers: true },
    });
    await this.prisma.user.delete({ where: { id: alvoId } });
    await apagarDoBucket(caminhosDosCurriculos(candidaturas)).catch((erro) =>
      this.logger.error(
        `Currículos de ${alvoId} não apagados: ${erro?.message}`,
      ),
    );

    return { message: 'Conta excluída' };
  }

  private async assertPodeBloquear(alvoId: string, requesterId: string) {
    const [quemPede, alvo] = await Promise.all(
      [requesterId, alvoId].map((id) =>
        this.prisma.user.findUnique({
          where: { id },
          select: { id: true, role: true, fullName: true },
        }),
      ),
    );

    if (!alvo) throw new NotFoundException('Usuário não encontrado');
    if (!quemPede || !podeBloquear(quemPede, alvo)) {
      throw new ForbiddenException('Não é possível bloquear esta pessoa');
    }
    return { quemPede, alvo };
  }

  /**
   * O mesmo perfil, numa igreja, para várias pessoas — a edição em massa da
   * tela de usuários.
   *
   * Cada pessoa passa pelo mesmo `update` da edição individual, com a lista
   * de vínculos que resulta da troca: todas as travas valem igual (conta dev,
   * super admin, escopo do admin, igreja que ele administra, perfil efetivo
   * recalculado). Uma pessoa recusada não derruba as outras: ela volta em
   * `falhas`, com o motivo.
   */
  async atualizarPermissoesEmMassa(
    requesterId: string,
    dto: { userIds: string[]; churchId: string; role: number | null },
  ) {
    const requester = await this.getRequester(requesterId);

    // o `update` descarta vínculos de quem não é admin sem dar erro: aqui
    // isso viraria "atualizado" sem nada mudar
    if (!isAdminRole(perfilEfetivo(requester))) {
      throw new ForbiddenException('Só admin altera permissões');
    }

    await this.assertChurchExists(dto.churchId);

    const minhas = churchIdsComPerfil(requester, [Role.ADMIN]);
    const todas = isSuperAdmin(requester);
    if (!todas && !minhas.includes(dto.churchId)) {
      throw new ForbiddenException(
        'Você só dá permissão nas igrejas que administra',
      );
    }

    const ids = [...new Set(dto.userIds)];
    const pessoas = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        fullName: true,
        role: true,
        churchRoles: { select: { churchId: true, role: true } },
      },
    });
    const porId = new Map(pessoas.map((pessoa) => [pessoa.id, pessoa]));

    let atualizados = 0;
    const falhas: { userId: string; nome: string | null; motivo: string }[] =
      [];

    for (const id of ids) {
      const pessoa = porId.get(id);
      const falhou = (motivo: string) =>
        falhas.push({ userId: id, nome: pessoa?.fullName ?? null, motivo });

      if (!pessoa) {
        falhou('Usuário não encontrado');
        continue;
      }
      // a própria permissão não muda em lote: um clique a mais tirava o
      // admin do próprio painel
      if (id === requesterId) {
        falhou('A sua própria permissão não muda pela edição em massa');
        continue;
      }
      // super admin e dev não são de igreja: vínculo não muda o acesso deles
      if (pessoa.role === Role.SUPER_ADMIN || pessoa.role === Role.DEV) {
        // sem dizer por quê: o motivo contaria o perfil da pessoa
        falhou('Não é possível mudar a permissão desta pessoa');
        continue;
      }

      // o admin só manda nas igrejas dele: as outras ficam com o `update`,
      // que as preserva
      const gerenciaveis = pessoa.churchRoles.filter(
        (vinculo) => todas || minhas.includes(vinculo.churchId),
      );
      const vinculos = [
        ...gerenciaveis.filter((vinculo) => vinculo.churchId !== dto.churchId),
        ...(dto.role ? [{ churchId: dto.churchId, role: dto.role }] : []),
      ];

      try {
        await this.update(
          id,
          { churchRoles: vinculos } as unknown as UserDTO,
          requesterId,
        );
        atualizados++;
      } catch (erro) {
        falhou((erro as Error).message);
      }
    }

    return { atualizados, falhas };
  }

  /** Falha de e-mail não desfaz a troca: fica no log. */
  private async avisaTrocaDeEmail(
    pessoa: { email: string | null; fullName: string },
    novoEmail: string,
    requesterId: string,
  ) {
    try {
      const quem = await this.prisma.user.findUnique({
        where: { id: requesterId },
        select: { fullName: true },
      });

      const html = this.mailService.loadTemplate('email-changed', {
        userName: escapeHtml(pessoa.fullName),
        novoEmail: escapeHtml(mascararEmail(novoEmail)),
        quem: escapeHtml(quem?.fullName ?? 'a administração'),
      });

      await this.mailService.sendMail({
        to: pessoa.email as string,
        subject: 'O e-mail da sua conta foi alterado',
        html,
        attachments: LOGO_DO_EMAIL,
      });
    } catch (erro) {
      this.logger.error(
        `Aviso de troca de e-mail não saiu: ${(erro as Error).message}`,
      );
    }
  }
  async findInsightsEvents(requesterId?: string) {
    const requester = requesterId ? await this.getRequester(requesterId) : null;
    // os números da tela de usuários seguem o mesmo recorte da lista
    const scope = userChurchScope(requester, [Role.ADMIN]);

    // verifica quais usuarios tem recorrencia em eventos em um ano
    const currentYear = new Date().getFullYear() - 1;
    const usersWithEvents = await this.prisma.user.count({
      where: {
        ...scope,
        events: {
          some: {
            event: {
              startDate: {
                gte: new Date(`${currentYear}-01-01`),
                lt: new Date(`${currentYear + 1}-01-01`),
              },
            },
          },
        },
      },
    });
    const users = await this.prisma.user.findMany({
      where: scope,
      select: {
        id: true,
        role: true,
      },
    });

    return {
      totalUsers: users.length,
      totalUsersAdmin: users.filter((user) => ADMIN_ROLES.includes(user.role))
        .length,
      usersWithEvents,
    };
  }
  /**
   * Grupos de inscrição em que a pessoa está — confirmada ou na lista de
   * espera.
   *
   * Para o painel, só os de eventos das igrejas de quem pede: a pessoa pode
   * estar em evento de outra igreja, e aquilo (inclusive o link do grupo de
   * WhatsApp) não é da conta dele. O link também não sai nos grupos da lista
   * de espera: quem espera ainda não entrou.
   */
  async findUserGroups(userId: string, requesterId?: string) {
    await this.assertCanReachUser(requesterId, userId);

    const requester =
      requesterId && requesterId !== userId
        ? await this.getRequester(requesterId)
        : null;
    // as igrejas do perfil e as dos eventos de que é admin
    const churchIds =
      requester && !isSuperAdmin(requester)
        ? [
            ...(tenantChurchIds(requester) ?? []),
            ...(
              await alcanceDoAdminDeEvento(this.prisma, requesterId as string)
            ).churchIds,
          ]
        : null;
    const daIgreja = churchIds
      ? { event: { churchId: { in: churchIds } } }
      : {};

    const [presentGroups, waitlistGroups] = await Promise.all([
      this.prisma.groupRoles.findMany({
        where: {
          ...daIgreja,
          roles: { some: { EventOnUsers: { some: { userId } } } },
        },
      }),
      this.prisma.groupRoles.findMany({
        where: {
          ...daIgreja,
          roles: { some: { Waitlist: { some: { userId } } } },
        },
      }),
    ]);

    // sem a capacidade: o evento pode ocultar as vagas, e nenhuma tela a lê daqui
    return {
      present: presentGroups.map(({ capacity: _capacity, ...grupo }) => grupo),
      waitlist: waitlistGroups.map(
        ({ link: _link, capacity: _capacity, ...grupo }) => grupo,
      ),
    };
  }
}
