import { ChurchStatus, EventStatus } from '@prisma/client';
import { Role } from 'src/auth/roles';
import {
  TenantRequester,
  churchIdsComPerfil,
  isSuperAdmin,
  perfilNaIgreja,
} from 'src/auth/tenant';

/**
 * Quem enxerga evento em teste.
 *
 * Evento em teste é ensaio de configuração: só faz sentido para quem
 * **administra** aquela igreja. A pergunta é por igreja e não pelo perfil
 * efetivo — quem é admin numa igreja e tesouraria em outra tem perfil efetivo
 * de admin, e decidir por ele mostrava a ela os ensaios da igreja onde ela só
 * cuida da tesouraria.
 *
 * Vale igual no painel e no catálogo: no painel a lista já vem recortada pelas
 * igrejas da pessoa, e aqui os ensaios das que ela não administra saem fora.
 *
 * Igreja em teste (implantação, `ChurchStatus.TEST`) é ensaio do mesmo jeito:
 * ainda não recebe público, então nenhum evento dela aparece para quem não a
 * administra — nem os ativos. Antes só o filtro de igrejas da home a escondia,
 * e os eventos dela seguiam no catálogo em "Todas".
 */
/** Nem o evento nem a igreja dele estão em teste: o que o público vê */
const FORA_DE_ENSAIO = {
  status: { not: EventStatus.TEST },
  church: { status: { not: ChurchStatus.TEST } },
};

export function filtroDeEventoEmTeste(requester?: TenantRequester | null) {
  // o super admin atravessa todas as igrejas, ensaios inclusive
  if (isSuperAdmin(requester)) return {};

  const igrejasQueAdministra = churchIdsComPerfil(requester, [Role.ADMIN]);

  // inscrito e tesouraria puro não administram nada: nenhum ensaio para eles
  if (igrejasQueAdministra.length === 0) {
    return FORA_DE_ENSAIO;
  }

  return {
    OR: [FORA_DE_ENSAIO, { churchId: { in: igrejasQueAdministra } }],
  };
}

/**
 * Se esta pessoa enxerga o ensaio de uma igreja em particular.
 *
 * A versão pontual de `filtroDeEventoEmTeste`, para quando já se sabe de qual
 * evento se trata. Mesma regra: administrar aquela igreja, e não ter perfil
 * efetivo de admin por causa de outra.
 */
export function podeVerEventoEmTeste(
  requester: TenantRequester | null | undefined,
  churchId: string,
): boolean {
  if (isSuperAdmin(requester)) return true;

  return perfilNaIgreja(requester, churchId) === Role.ADMIN;
}

/**
 * O evento do catálogo com "ocultar vagas" ligado: sem a capacidade nem as
 * contagens. O grupo lotado sai com capacidade 0, e não nula, porque a tela da
 * inscrição avisa que ali só há lista de espera.
 */
export function semVagas<
  G extends {
    capacity: number | null;
    roles: { registered: number; waitlisted: number }[];
  },
  E extends { groupRoles: G[] },
>(evento: E) {
  return {
    ...evento,
    groupRoles: evento.groupRoles.map((grupo) => {
      const inscritos = grupo.roles.reduce((n, r) => n + r.registered, 0);
      const lotado = grupo.capacity !== null && inscritos >= grupo.capacity;
      return {
        ...grupo,
        capacity: lotado ? 0 : null,
        roles: grupo.roles.map((role) => ({
          ...role,
          registered: null,
          waitlisted: null,
        })),
      };
    }),
  };
}
