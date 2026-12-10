import { NotFoundException } from '@nestjs/common';
import {
  ChurchModule,
  ChurchStatus,
  EventStatus,
  EventType,
} from '@prisma/client';
import {
  EventoPublicoController,
  dentroDoLimite,
  paraOPublico,
} from './evento-publico.controller';

const ID = '7f1c2a3e-1111-4c2d-9e3f-000000000001';

const eventoDoBanco = (data: Record<string, unknown>): any => ({
  id: ID,
  name: 'Retiro',
  type: EventType.CURSILHO,
  status: EventStatus.ACTIVE,
  startDate: new Date('2027-01-10'),
  endDate: new Date('2027-01-12'),
  data,
  groupRoles: [
    {
      id: 'g1',
      name: 'Participante',
      capacity: 50,
      active: true,
      opensAt: null,
      closesAt: null,
      roles: [{ id: 'r1', _count: { EventOnUsers: 12 } }],
    },
  ],
});

describe('paraOPublico', () => {
  it('do data livre, só sai o que a página mostra', () => {
    const publico = paraOPublico(
      eventoDoBanco({
        description: '<p>Sobre</p>',
        city: 'Natal',
        minorTermUrl: 'data:application/pdf;base64,AAAA',
        registrationTerm: 'termo interno',
        modules: { teams: true },
        logoUrl: 'javascript:alert(1)',
        coverUrl: 'https://firebasestorage.googleapis.com/capa.webp',
        colors: { primary: '#112233', secondary: 'red;x', extra: '#000000' },
        qualquerCoisa: 'segredo',
      }),
    );

    expect(publico.data).toEqual({
      hideVacancies: false,
      description: '<p>Sobre</p>',
      shortDescription: null,
      localName: null,
      address: null,
      neighborhood: null,
      city: 'Natal',
      state: null,
      zipCode: null,
      linkMaps: null,
      logoUrl: null,
      coverUrl: 'https://firebasestorage.googleapis.com/capa.webp',
      colors: { primary: '#112233', secondary: null, tertiary: null },
    });
  });

  it('nunca devolve o link do grupo nem o que não está na lista', () => {
    const doBanco = eventoDoBanco({});
    // mesmo que a consulta mude e traga a mais, a saída não repassa
    (doBanco.groupRoles[0] as any).link = 'https://chat.whatsapp.com/x';
    (doBanco as any).churchId = 'igreja';

    const publico = paraOPublico(doBanco);

    expect(publico.groupRoles[0]).not.toHaveProperty('link');
    expect(publico).not.toHaveProperty('churchId');
    expect(publico.groupRoles[0].roles).toEqual([{ id: 'r1', registered: 12 }]);
  });

  it('com vagas ocultas, não sai contagem nem capacidade', () => {
    const publico = paraOPublico(eventoDoBanco({ hideVacancies: true }));

    expect(publico.groupRoles[0].capacity).toBeNull();
    expect(publico.groupRoles[0].roles).toEqual([]);
  });
});

describe('EventoPublicoController', () => {
  const montar = (resposta: unknown) => {
    const findFirst = jest.fn().mockResolvedValue(resposta);
    const controller = new EventoPublicoController({
      event: { findFirst },
    } as any);
    return { controller, findFirst };
  };

  it('só procura evento ativo de igreja ativa com Eventos no plano', async () => {
    const { controller, findFirst } = montar(eventoDoBanco({}));

    await controller.buscar(ID, { ip: '10.0.0.1' } as any);

    const { where, select } = findFirst.mock.calls[0][0];
    expect(where).toEqual({
      id: ID,
      status: EventStatus.ACTIVE,
      church: {
        status: ChurchStatus.ACTIVE,
        plan: { modules: { has: ChurchModule.EVENTS } },
      },
    });
    // o grupo desligado e o link nem saem do banco
    expect(select.groupRoles.where).toEqual({ active: true });
    expect(select.groupRoles.select).not.toHaveProperty('link');
  });

  it('o que não pode ser visto responde 404, igual a inexistente', async () => {
    const { controller } = montar(null);

    await expect(
      controller.buscar(ID, { ip: '10.0.0.2' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('urls de imagem', () => {
  it('recusa o que fecharia o url(...) do CSS', () => {
    const publico = paraOPublico(
      eventoDoBanco({
        coverUrl: 'https://x.com/a.png);background:url(https://espiao.com/p',
        logoUrl: "https://x.com/a.png' onerror='x",
      }),
    );

    expect(publico.data.coverUrl).toBeNull();
    expect(publico.data.logoUrl).toBeNull();
  });
});

describe('dentroDoLimite', () => {
  it('segura o mesmo IP passado do teto e libera na janela seguinte', () => {
    const ip = '203.0.113.9';
    const agora = 1_000_000;

    for (let i = 0; i < 600; i++) expect(dentroDoLimite(ip, agora)).toBe(true);
    expect(dentroDoLimite(ip, agora)).toBe(false);
    // outro IP não paga pelo primeiro
    expect(dentroDoLimite('203.0.113.10', agora)).toBe(true);
    // passou um minuto: janela nova
    expect(dentroDoLimite(ip, agora + 60_000)).toBe(true);
  });

  it('o mapa não passa de 10 mil IPs, mesmo com todos dentro da janela', () => {
    const agora = 5_000_000;
    const ip = '192.0.2.1';
    for (let i = 0; i < 601; i++) dentroDoLimite(ip, agora);
    expect(dentroDoLimite(ip, agora)).toBe(false);
    // 10 mil IPs novos no mesmo minuto: o mapa zera em vez de crescer
    for (let i = 0; i < 10_000; i++) dentroDoLimite(`2001:db8::${i}`, agora);
    expect(dentroDoLimite(ip, agora)).toBe(true);
  });

  it('o controller responde 429 passado o teto', async () => {
    const controller = new EventoPublicoController({
      event: { findFirst: jest.fn().mockResolvedValue(null) },
    } as any);
    const req = { ip: '198.51.100.7' } as any;
    for (let i = 0; i < 600; i++) dentroDoLimite(req.ip);

    await expect(controller.buscar(ID, req)).rejects.toMatchObject({
      status: 429,
    });
  });
});
