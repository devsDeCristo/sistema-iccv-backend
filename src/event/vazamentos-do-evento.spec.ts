import { ConflictException, NotFoundException } from '@nestjs/common';
import { Role } from 'src/auth/roles';
import { EventService } from './event.service';

const inscrito = { role: Role.USER, churchRoles: [] };
const superAdmin = { role: Role.SUPER_ADMIN, churchRoles: [] };
const adminDaA = {
  role: Role.ADMIN,
  churchRoles: [{ churchId: 'A', role: Role.ADMIN }],
};

const grupo = (id: string, capacity: number | null, inscritos: number) => ({
  id,
  name: id,
  capacity,
  link: 'https://chat.whatsapp.com/x',
  roles: [
    {
      id: `r-${id}`,
      price: 10,
      _count: { EventOnUsers: inscritos, Waitlist: 2 },
    },
  ],
});

function montar(
  quem: object,
  { data = {}, igreja = 'ACTIVE', alocacoes = 0 } = {},
) {
  const evento = {
    id: 'ev',
    churchId: 'A',
    name: 'Encontro',
    status: 'ACTIVE',
    data,
    church: { name: 'Igreja A', status: igreja, plan: null },
    groupRoles: [grupo('livre', 10, 3), grupo('cheio', 5, 5)],
    products: [],
  };
  const treasury = { updateMany: jest.fn(async () => ({ count: 1 })) };
  const atualizar = jest.fn(async () => evento);
  const prisma: any = {
    user: { findUnique: async () => quem },
    event: {
      findUnique: async () => evento,
      findFirst: async () => null,
      findMany: async () => [
        {
          ...evento,
          groupRoles: [{ capacity: 10 }],
          _count: {
            users: 3,
            waitlist: 2,
            bedrooms: 0,
            Team: 0,
            transports: 0,
          },
        },
      ],
      update: atualizar,
    },
    church: { findUnique: async () => ({ id: 'B' }) },
    treasury,
    treasuryAllocation: { count: async () => alocacoes },
    eventAdmin: {
      findFirst: async () => null,
      findMany: async () => [],
    },
    eventTreasurer: {
      findFirst: async () => null,
      findMany: async () => [],
    },
    paymentProductItem: { groupBy: async () => [] },
    $transaction: async (ops: any) =>
      typeof ops === 'function' ? ops(prisma) : Promise.all(ops),
  };
  const registry = {
    igrejaCobraOnline: async () => false,
    taxasDeServicoDaIgreja: async () => null,
    igrejaExigePagamentoNaHora: async () => false,
  };
  return {
    service: new EventService(prisma, {} as any, registry as any),
    treasury,
    atualizar,
  };
}

describe('Ocultar vagas para quem está logado', () => {
  const data = { hideVacancies: true };

  it('o inscrito não recebe os números, só que o grupo lotou', async () => {
    const { service } = montar(inscrito, { data });
    const { groupRoles }: any = await service.findOne('ev', 'u');

    expect(groupRoles.map((g: any) => g.capacity)).toEqual([null, 0]);
    for (const { roles } of groupRoles) {
      expect(roles[0]).toMatchObject({ registered: null, waitlisted: null });
      expect(roles[0]).toMatchObject({ price: 10 });
    }
  });

  it('nem na lista, nem pedindo `painel` sem ter painel', async () => {
    const { service } = montar(inscrito, { data });
    const [naLista]: any = await service.findAll({}, 'u');
    expect(naLista).toMatchObject({
      users: null,
      waitlist: null,
      capacity: null,
    });

    const evento: any = await service.findOne('ev', 'u', { emPainel: true });
    expect(evento.groupRoles[0].capacity).toBeNull();
  });

  it('o painel continua com os números: salvar não apaga a capacidade', async () => {
    const { service } = montar(adminDaA, { data });
    const evento: any = await service.findOne('ev', 'u', { emPainel: true });
    expect(evento.groupRoles[0].capacity).toBe(10);
    expect(evento.groupRoles[0].roles[0].registered).toBe(3);

    const [naLista]: any = await service.findAll({}, 'u', true);
    expect(naLista).toMatchObject({ users: 3, capacity: 10 });
  });

  it('com a opção desligada, os números saem', async () => {
    const { service } = montar(inscrito);
    const evento: any = await service.findOne('ev', 'u');
    expect(evento.groupRoles[0].capacity).toBe(10);
  });
});

describe('Evento de igreja em implantação', () => {
  it('não abre pelo id para quem não administra a igreja', async () => {
    const { service } = montar(inscrito, { igreja: 'TEST' });
    await expect(service.findOne('ev', 'u')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('abre para o admin dela', async () => {
    const { service } = montar(adminDaA, { igreja: 'TEST' });
    expect((await service.findOne('ev', 'u')).id).toBe('ev');
  });
});

describe('Evento que muda de igreja', () => {
  const mover = {
    name: 'Encontro',
    startDate: '2027-01-08',
    endDate: '2027-01-10',
    status: 'ACTIVE',
    churchId: 'B',
  } as any;

  it('leva a tesouraria junto', async () => {
    const { service, treasury } = montar(superAdmin);
    await service.update('ev', mover, 'u');
    expect(treasury.updateMany).toHaveBeenCalledWith({
      where: { eventId: 'ev' },
      data: { churchId: 'B' },
    });
  });

  it('com movimento do banco na tesouraria, recusa sem gravar nada', async () => {
    const { service, treasury, atualizar } = montar(superAdmin, {
      alocacoes: 1,
    });
    await expect(service.update('ev', mover, 'u')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(treasury.updateMany).not.toHaveBeenCalled();
    expect(atualizar).not.toHaveBeenCalled();
  });

  it('sem mudar de igreja, não mexe na tesouraria', async () => {
    const { service, treasury } = montar(superAdmin, { alocacoes: 1 });
    await service.update('ev', { ...mover, churchId: 'A' }, 'u');
    expect(treasury.updateMany).not.toHaveBeenCalled();
  });
});
