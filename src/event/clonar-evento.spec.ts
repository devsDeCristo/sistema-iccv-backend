import { EventStatus, EventType } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import { EventService } from './event.service';

/**
 * Clonar: o `create` recebe as configurações do original (com as janelas dos
 * grupos andando junto com o início) e a estrutura de quartos, equipes e
 * transportes vem vazia. Inscrição e pagamento nem são lidos.
 */
function montar(origem: object | null) {
  const prisma = {
    event: {
      findUnique: jest.fn(async () => origem),
      update: jest.fn(async ({ data }: any) => ({ id: 'novo', ...data })),
    },
    bedrooms: { createMany: jest.fn(async () => ({ count: 1 })) },
    transport: { createMany: jest.fn(async () => ({ count: 0 })) },
    team: { createMany: jest.fn(async () => ({ count: 1 })) },
    $transaction: jest.fn((operacoes: Promise<unknown>[]) =>
      Promise.all(operacoes),
    ),
  };
  const servico = new EventService(prisma as any, {} as any, {} as any);
  const create = jest
    .spyOn(servico, 'create')
    .mockResolvedValue({ id: 'novo', data: { city: 'Natal' } } as any);
  return { servico, prisma, create };
}

const ORIGEM = {
  id: 'velho',
  name: 'Retiro 2026',
  type: EventType.RETIRO,
  status: EventStatus.ACTIVE,
  churchId: 'c1',
  groupLink: 'https://chat.whatsapp.com/x',
  startDate: new Date('2026-03-10T03:00:00.000Z'),
  endDate: new Date('2026-03-12T03:00:00.000Z'),
  data: { city: 'Natal', coverUrl: null, minorTermUrl: 'data:termo' },
  groupRoles: [
    {
      name: 'Primeiro lote',
      capacity: 50,
      link: null,
      active: true,
      opensAt: new Date('2026-02-01T03:00:00.000Z'),
      closesAt: null,
      roles: [{ id: 'r1', groupId: 'g1', price: 100, description: 'Geral' }],
    },
  ],
  products: [
    {
      name: 'Camisa',
      description: null,
      price: 60,
      images: [],
      variants: [{ id: 'v1', name: 'M', stock: 10 }],
    },
  ],
  certConfig: { enabled: true, workload: '20 horas', signers: [] },
  admins: [{ userId: 'u-admin' }],
  treasurers: [{ userId: 'u-tes', kind: 'COMPLETO' }],
  bedrooms: [
    {
      id: 'q1',
      name: 'Quarto 1',
      capacity: 4,
      note: null,
      tag: ['M'],
      groupTags: [],
    },
  ],
  Team: [{ id: 't1', name: 'Cozinha', capacity: 8, note: null }],
  transports: [],
};

describe('EventService.clonar', () => {
  it('cria pelo create, inativo, com as configurações do original', async () => {
    const { servico, create } = montar(ORIGEM);

    await servico.clonar(
      'velho',
      {
        name: 'Retiro 2027',
        startDate: '2027-03-10T03:00:00.000Z',
        endDate: '2027-03-12T03:00:00.000Z',
      },
      'eu',
    );

    const [dto, quem] = create.mock.calls[0] as any[];
    expect(quem).toBe('eu');
    expect(dto).toMatchObject({
      name: 'Retiro 2027',
      type: EventType.RETIRO,
      status: EventStatus.INACTIVE,
      churchId: 'c1',
      data: { city: 'Natal' },
      certificate: { enabled: true, workload: '20 horas' },
    });
    // sem equipe: entrar nela dispara e-mail de acesso
    expect(dto).not.toHaveProperty('adminIds');
    expect(dto).not.toHaveProperty('tesoureiros');
    // imagem e termo não passam pelo create: entram depois, já copiados
    expect(dto.data).not.toHaveProperty('minorTermUrl');
    // o lote abria 37 dias antes do início, e continua abrindo
    expect(dto.groupRoles[0].opensAt).toBe('2027-02-01T03:00:00.000Z');
    expect(dto.groupRoles[0].closesAt).toBeNull();
    // ids do original não vão: seriam lidos como "editar este"
    expect(dto.groupRoles[0].roles[0]).toEqual({
      price: 100,
      description: 'Geral',
    });
    expect(dto.products[0].variants[0]).toEqual({ name: 'M', stock: 10 });
  });

  it('copia quartos e equipes vazios para o evento novo e mantém o termo', async () => {
    const { servico, prisma } = montar(ORIGEM);

    const novo = await servico.clonar(
      'velho',
      {
        name: 'Retiro 2027',
        startDate: '2027-03-10T03:00:00.000Z',
        endDate: '2027-03-12T03:00:00.000Z',
      },
      'eu',
    );

    expect(prisma.bedrooms.createMany).toHaveBeenCalledWith({
      data: [
        {
          eventId: 'novo',
          name: 'Quarto 1',
          capacity: 4,
          note: null,
          tag: ['M'],
          groupTags: [],
        },
      ],
    });
    expect(prisma.team.createMany).toHaveBeenCalledWith({
      data: [{ eventId: 'novo', name: 'Cozinha', capacity: 8, note: null }],
    });
    expect((novo as any).data).toMatchObject({
      city: 'Natal',
      coverUrl: null,
      minorTermUrl: 'data:termo',
    });
  });

  it('evento que não existe é 404, sem criar nada', async () => {
    const { servico, create } = montar(null);

    await expect(
      servico.clonar(
        'sumiu',
        { name: 'X', startDate: '2027-01-01', endDate: '2027-01-02' },
        'eu',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(create).not.toHaveBeenCalled();
  });
});
