import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ChurchModule,
  ChurchStatus,
  EventStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * A página do evento para quem ainda não tem conta: o link divulgado abre
 * sem login, e só a inscrição pede login ou cadastro.
 *
 * Rota sem autenticação, então ela não reaproveita o `findOne` da área
 * logada, que devolve o evento inteiro e confia em quem pede. Aqui tudo é
 * lista fechada:
 *
 * - só evento ativo, de igreja ativa com o módulo Eventos no plano. Ensaio,
 *   evento desligado, igreja em implantação ou fora do plano respondem o
 *   mesmo 404 de um id que não existe, para não revelar o que há por trás;
 * - do `data`, que é JSON livre gravado pelo painel, saem só as chaves que a
 *   página mostra (ver `CHAVES_PUBLICAS`);
 * - o link do grupo de WhatsApp nunca sai: ele é de quem se inscreveu;
 * - grupo desligado não sai, e com "ocultar vagas" a contagem e a
 *   capacidade também não;
 * - sem equipe, preços, produtos, termos ou dados de cobrança.
 *
 * É só leitura: inscrever-se, pagar e comprar seguem nas rotas autenticadas.
 */
const SELECT_PUBLICO = {
  id: true,
  name: true,
  type: true,
  status: true,
  startDate: true,
  endDate: true,
  data: true,
  groupRoles: {
    where: { active: true },
    orderBy: [{ position: 'asc' }, { name: 'asc' }],
    select: {
      id: true,
      name: true,
      capacity: true,
      active: true,
      opensAt: true,
      closesAt: true,
      roles: {
        select: { id: true, _count: { select: { EventOnUsers: true } } },
      },
    },
  },
} satisfies Prisma.EventSelect;

type EventoDoBanco = Prisma.EventGetPayload<{ select: typeof SELECT_PUBLICO }>;

/** Texto que a página mostra como está */
const CHAVES_DE_TEXTO = [
  'description',
  'shortDescription',
  'localName',
  'address',
  'neighborhood',
  'city',
  'state',
  'zipCode',
  // endereço ou link do Maps: o componente do mapa só embute link do Google
  'linkMaps',
] as const;

/** Vão para `src` de imagem: só http(s), nunca `javascript:` ou `data:` */
const CHAVES_DE_IMAGEM = ['logoUrl', 'coverUrl'] as const;

const CORES = ['primary', 'secondary', 'tertiary'] as const;
const COR_HEX = /^#[0-9a-f]{6}$/i;

const texto = (valor: unknown) => (typeof valor === 'string' ? valor : null);

function urlHttp(valor: unknown) {
  if (typeof valor !== 'string') return null;
  try {
    const { protocol } = new URL(valor);
    return protocol === 'https:' || protocol === 'http:' ? valor : null;
  } catch {
    return null;
  }
}

/** O evento do banco no formato da página, só com o que pode ser público */
export function paraOPublico(evento: EventoDoBanco) {
  const origem = (evento.data ?? {}) as Record<string, unknown>;
  const ocultarVagas = origem.hideVacancies === true;

  const data: Record<string, unknown> = { hideVacancies: ocultarVagas };
  for (const chave of CHAVES_DE_TEXTO) data[chave] = texto(origem[chave]);
  for (const chave of CHAVES_DE_IMAGEM) data[chave] = urlHttp(origem[chave]);

  const cores = (origem.colors ?? {}) as Record<string, unknown>;
  data.colors = Object.fromEntries(
    CORES.map((cor) => [
      cor,
      typeof cores[cor] === 'string' && COR_HEX.test(cores[cor] as string)
        ? cores[cor]
        : null,
    ]),
  );

  return {
    id: evento.id,
    name: evento.name,
    type: evento.type,
    status: evento.status,
    startDate: evento.startDate,
    endDate: evento.endDate,
    data,
    // campo a campo, sem espalhar: se a consulta um dia trouxer mais (o link
    // do WhatsApp, por exemplo), a resposta pública não leva junto
    groupRoles: evento.groupRoles.map((grupo) => ({
      id: grupo.id,
      name: grupo.name,
      active: grupo.active,
      opensAt: grupo.opensAt,
      closesAt: grupo.closesAt,
      capacity: ocultarVagas ? null : grupo.capacity,
      roles: ocultarVagas
        ? []
        : grupo.roles.map((role) => ({
            id: role.id,
            registered: role._count.EventOnUsers,
          })),
    })),
  };
}

@ApiTags('events')
@Controller('public/events')
export class EventoPublicoController {
  constructor(private readonly prisma: PrismaService) {}

  @ApiOperation({ summary: 'Página pública do evento, sem login' })
  @Get(':id')
  async buscar(@Param('id', ParseUUIDPipe) id: string) {
    const evento = await this.prisma.event.findFirst({
      where: {
        id,
        status: EventStatus.ACTIVE,
        church: {
          status: ChurchStatus.ACTIVE,
          plan: { modules: { has: ChurchModule.EVENTS } },
        },
      },
      select: SELECT_PUBLICO,
    });

    if (!evento) throw new NotFoundException('Evento não encontrado');

    return paraOPublico(evento);
  }
}
