import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma';
import { CHURCH_ROLES, Role } from 'src/auth/roles';
import { perfilEfetivo, SELECT_TENANT, tenantChurchIds } from 'src/auth/tenant';
import {
  ACEITA_TESOUREIRO_KEY,
  tesoureiroDoEvento,
} from 'src/auth/tesoureiro-do-evento';
import {
  ACEITA_ADMIN_DO_EVENTO_KEY,
  adminDoEvento,
} from 'src/auth/admin-do-evento';
import { ROLES_KEY } from './roles.decorator';

/**
 * Fecha as rotas penduradas em um evento (`/events/:idEvent/...`, pagamentos,
 * check-in, quartos, equipes) para quem não administra a igreja daquele evento.
 *
 * É aqui que a permissão por igreja é cobrada de verdade. O `RolesGuard` só
 * responde "esta pessoa pode chegar nesta rota em alguma igreja?"; quem é admin
 * numa e tesouraria noutra passaria por ele com o perfil mais alto. Este guard
 * pergunta o resto: o perfil que a rota exige, ela tem **nesta** igreja?
 *
 * Como o `RolesGuard`, o vínculo é lido do banco e não do JWT — o token dura
 * 24h e guardaria a permissão antiga depois de uma mudança.
 *
 * Em rota com `@AceitaTesoureiroDoEvento()`, quem é tesoureiro(a) **deste**
 * evento também entra, mesmo sem vínculo com a igreja dele. Em rota com
 * `@AceitaAdminDoEvento()` que aceita admin, entra o admin **deste** evento.
 */
@Injectable()
export class EventTenantGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const userId = request.user?.userId;

    if (!userId) {
      throw new UnauthorizedException('Usuário não autenticado');
    }

    const requester = await this.prisma.user.findUnique({
      where: { id: userId },
      select: SELECT_TENANT,
    });

    if (!requester) {
      throw new UnauthorizedException('Usuário não encontrado');
    }

    const exigidos = this.perfisExigidos(context);

    /**
     * Rota sobre o próprio cadastro (inscrever-se, pagar a própria inscrição) é
     * área do usuário: ali quem administra é um inscrito como outro qualquer e
     * pode entrar em evento de qualquer igreja. O recorte vale quando ele mexe
     * na inscrição de outra pessoa, que é trabalho de painel.
     *
     * A ausência de `@Roles` é o que separa uma coisa da outra. Sem essa
     * condição o atalho valia também nas rotas de painel que carregam
     * `:idUser`, e o admin de uma igreja alcançava, sobre a própria inscrição,
     * endpoints de painel de outra: apagá-la junto com os pagamentos, ou trocar
     * de grupo — coisas que nem os inscritos de lá conseguem fazer.
     */
    if (!exigidos.length && request.params?.idUser === userId) return true;

    const aceitaTesoureiro = this.reflector.getAllAndOverride<boolean>(
      ACEITA_TESOUREIRO_KEY,
      [context.getHandler(), context.getClass()],
    );
    // rota que aceita admin, ou rota sem `@Roles` (inscrever alguém, ver os
    // pagamentos de um inscrito), que o usuário comum já alcança
    const aceitaAdminDoEvento =
      (!exigidos.length || exigidos.includes(Role.ADMIN)) &&
      this.reflector.getAllAndOverride<boolean>(ACEITA_ADMIN_DO_EVENTO_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
    // tesoureiro(a) ou admin deste evento, na rota que aceita cada um
    const temVinculoDaqui = async () => {
      if (!aceitaTesoureiro && !aceitaAdminDoEvento) return false;
      const eventId = await this.resolveEventId(request);
      if (!eventId) return false;
      return (
        (aceitaTesoureiro &&
          !!(await tesoureiroDoEvento(this.prisma, userId, eventId))) ||
        (aceitaAdminDoEvento &&
          (await adminDoEvento(this.prisma, userId, eventId)))
      );
    };

    /**
     * Sem o perfil da rota, a pessoa só passou pelo `RolesGuard` por ser
     * tesoureira de algum evento: aqui vale só o evento dela. Sem esta saída o
     * usuário comum caía no "não é recortado" lá embaixo e alcançava o evento
     * de qualquer igreja.
     */
    if (exigidos.length && !exigidos.includes(perfilEfetivo(requester))) {
      if (!(await temVinculoDaqui())) {
        throw new ForbiddenException(
          'Você não é tesoureiro(a) nem admin deste evento',
        );
      }
      request.user.role = requester.role;
      request.user.churchRoles = requester.churchRoles;
      return true;
    }

    const churchIds = tenantChurchIds(requester, this.perfisDaRota(exigidos));

    // super admin e usuário comum não são recortados
    if (churchIds === null) return true;

    const eventId = await this.resolveEventId(request);
    if (!eventId) return true;

    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { churchId: true },
    });

    if (!event) {
      throw new NotFoundException('Event does not exist');
    }

    // admin ou tesouraria de outra igreja que é tesoureiro(a) ou admin deste
    // evento
    if (!churchIds.includes(event.churchId) && !(await temVinculoDaqui())) {
      throw new ForbiddenException(
        'Você não tem esta permissão na igreja deste evento',
      );
    }

    // evita a segunda consulta nos services que também precisam do vínculo
    request.user.role = requester.role;
    request.user.churchRoles = requester.churchRoles;

    return true;
  }

  /**
   * Perfis declarados no `@Roles` da rota. Lista vazia significa rota sem
   * `@Roles` — aberta a qualquer autenticado, e portanto área do usuário.
   */
  private perfisExigidos(context: ExecutionContext): Role[] {
    return (
      this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? []
    );
  }

  /**
   * Perfis de igreja que a rota exige. `@Roles(...ADMIN_ROLES)` vira "admin
   * naquela igreja"; `@Roles(...ADMIN_AREA_ROLES)` aceita a tesouraria também.
   * Rota sem `@Roles` (a inscrição, por exemplo) aceita qualquer vínculo.
   */
  private perfisDaRota(exigidos: Role[]): number[] {
    const deIgreja = exigidos.filter((perfil) =>
      CHURCH_ROLES.includes(perfil as Role),
    );

    return deIgreja.length ? deIgreja : CHURCH_ROLES;
  }

  /**
   * O evento aparece na URL como `:idEvent` ou `:eventId`. As rotas de
   * pagamento identificam o recurso só pelo `:paymentId`, então ali o evento
   * sai do próprio pagamento.
   *
   * `null` aqui significa **"esta rota não tem nada de igreja para recortar"**
   * — o extrato do próprio usuário, a lista de descontos. Não significa "não
   * consegui descobrir": esse caso levanta exceção, e é de propósito.
   *
   * `Payment.eventId` é opcional no banco. Devolver `null` para um pagamento
   * sem evento fazia o guard liberar, e um admin de qualquer igreja dava baixa
   * nele — provado contra o servidor de verdade: admin da igreja B marcou como
   * pago um pagamento órfão. Nenhuma linha assim existe hoje, mas nada no
   * schema impede que exista, e o modo de falhar era o aberto.
   */
  private async resolveEventId(request: any): Promise<string | null> {
    const fromParams = request.params?.idEvent ?? request.params?.eventId;
    if (fromParams) return fromParams;

    const paymentId = request.params?.paymentId;
    if (paymentId) {
      const payment = await this.prisma.payment.findUnique({
        where: { id: paymentId },
        select: { eventId: true, intentEventId: true },
      });

      if (!payment) {
        throw new NotFoundException('Pagamento não encontrado');
      }

      // a intenção (inscrição só com pagamento) guarda o evento à parte, até
      // virar inscrição; o servidor é quem grava, a partir do evento da rota
      const eventId = payment.eventId ?? payment.intentEventId;
      if (!eventId) {
        throw new ForbiddenException(
          'Este pagamento não está ligado a nenhum evento, e não há como saber de qual igreja ele é',
        );
      }

      return eventId;
    }

    return null;
  }
}
