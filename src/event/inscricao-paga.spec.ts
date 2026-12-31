import { MailService } from 'src/mail/mail.service';
import { BadRequestException } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { requestContext } from 'src/context/request.context';
import { EventService } from './event.service';
import { InscricaoPagaService } from './inscricao-paga.service';

const intencao = (extra: object = {}) => ({
  id: 'p1',
  userId: 'u',
  amount: 250,
  intentEventId: 'ev',
  intentRoleId: 'r1',
  intentTermsAccepted: true,
  productItems: [],
  ...extra,
});

function montar({
  pagos = [{ id: 'p1' }],
  checkoutId = 'chk',
  coube = true,
  reivindicou = 1,
}: {
  pagos?: { id: string }[];
  checkoutId?: string;
  coube?: boolean;
  reivindicou?: number;
} = {}) {
  const tx = {
    payment: {
      findMany: jest.fn().mockResolvedValue([intencao()]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    $transaction: jest.fn((fn: any) => fn(tx)),
    payment: {
      findMany: jest
        .fn()
        // as intenções pagas da referência; depois, as do e-mail de estorno
        .mockResolvedValueOnce(pagos)
        .mockResolvedValue([{ userId: 'u', amount: 250, intentEventId: 'ev' }]),
      updateMany: jest
        .fn()
        .mockResolvedValueOnce({ count: reivindicou })
        .mockResolvedValue({ count: 1 }),
    },
    paymentCheckout: {
      findFirst: jest.fn().mockResolvedValue({ checkoutId, configId: 'cfg' }),
    },
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ fullName: 'Maria', email: 'm@x.com' }),
    },
    event: { findUnique: jest.fn().mockResolvedValue({ name: 'Retiro' }) },
  };
  const eventos = {
    _registerUserInEventTx: coube
      ? jest.fn().mockResolvedValue({ user: {}, event: {}, results: [] })
      : jest
          .fn()
          .mockRejectedValue(new BadRequestException('As vagas de A acabaram')),
    vendidosPorVariante: jest.fn(),
    sendEmailConfirmation: jest.fn().mockResolvedValue(undefined),
  };
  const refund = jest.fn().mockResolvedValue(undefined);
  const registry = {
    porConfigId: jest
      .fn()
      .mockResolvedValue({ gateway: { refund }, context: 'ctx' }),
  };
  const mail = {
    sendMail: jest.fn().mockResolvedValue(undefined),
    loadTemplate: MailService.prototype.loadTemplate,
  };
  const service = new InscricaoPagaService(
    prisma as any,
    eventos as any,
    registry as any,
    mail as any,
  );
  return { service, prisma, tx, eventos, refund, mail };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('inscrição só com pagamento — confirmação', () => {
  it('sem intenção paga na referência: não abre transação', async () => {
    const { service, prisma } = montar({ pagos: [] });
    await service.concluir('ref');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('coube: inscreve com o pagamento que já existe, sem lista de espera', async () => {
    const { service, eventos, refund } = montar();
    await service.concluir('ref');
    expect(eventos._registerUserInEventTx).toHaveBeenCalledWith(
      expect.anything(),
      'u',
      'ev',
      ['r1'],
      true,
      false,
      { pagamentos: new Map([['r1', 'p1']]), semEspera: true },
    );
    expect(eventos.sendEmailConfirmation).toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
  });

  it('não coube: estorna no gateway, vira REFUNDED e avisa por e-mail', async () => {
    const { service, prisma, refund, mail } = montar({ coube: false });
    await service.concluir('ref');
    await flush();
    expect(refund).toHaveBeenCalledWith('ref', 'ctx', 'chk');
    expect(prisma.payment.updateMany).toHaveBeenLastCalledWith({
      where: { id: { in: ['p1'] } },
      data: { status: PaymentStatus.REFUNDED, reviewRequired: false },
    });
    expect(mail.sendMail.mock.calls[0][0].html).toContain('foi estornado');
  });

  it('aviso e reconciliação juntos: só quem marcou primeiro estorna', async () => {
    const { service, refund, mail } = montar({ coube: false, reivindicou: 0 });
    await service.concluir('ref');
    await flush();
    expect(refund).not.toHaveBeenCalled();
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it('Pix estático que não coube: fica pago e marcado para a tesouraria', async () => {
    const { service, prisma, refund, mail } = montar({
      coube: false,
      checkoutId: 'PIX-ESTATICO-ref',
    });
    await service.concluir('ref');
    await flush();
    expect(refund).not.toHaveBeenCalled();
    expect(prisma.payment.updateMany).toHaveBeenCalledTimes(1);
    expect(mail.sendMail.mock.calls[0][0].html).toContain(
      'A organização do evento vai devolver',
    );
  });

  it('Pix estático que coube: inscreve e fica "pago – ação necessária"', async () => {
    const { service, tx } = montar({ checkoutId: 'PIX-ESTATICO-ref' });
    await service.concluir('ref');
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['p1'] } },
      data: { reviewRequired: true },
    });
  });
});

describe('inscrição só com pagamento — nada a cobrar', () => {
  it('o voucher zerou: paga a intenção que espera, confirma a vaga e manda o e-mail', async () => {
    const { service, tx, eventos } = montar();
    await service.confirmarSemCobranca(['p1']);
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['p1'] },
        intentEventId: { not: null },
        status: PaymentStatus.WAITING,
      },
      data: { status: PaymentStatus.PAID, method: 'CASH' },
    });
    expect(eventos._registerUserInEventTx).toHaveBeenCalled();
    expect(eventos.sendEmailConfirmation).toHaveBeenCalled();
  });

  it('sem vaga: a recusa sobe e não há e-mail', async () => {
    const { service, eventos } = montar({ coube: false });
    await expect(service.confirmarSemCobranca(['p1'])).rejects.toThrow(
      'As vagas de A acabaram',
    );
    expect(eventos.sendEmailConfirmation).not.toHaveBeenCalled();
  });
});

describe('inscrição só com pagamento — antes de cobrar', () => {
  it('a simulação roda sem log de auditoria (o rollback não o desfaria)', async () => {
    const { service, prisma } = montar();
    let semAuditoria: boolean | undefined;
    prisma.$transaction.mockImplementationOnce((fn: any) => {
      semAuditoria = requestContext.getStore()?.semAuditoria;
      return fn({
        payment: { findMany: jest.fn().mockResolvedValue([]) },
      });
    });
    await service.conferirAntesDeCobrar(['p1']);
    expect(semAuditoria).toBe(true);
  });

  it('cabe: a simulação é desfeita e nada é cancelado', async () => {
    const { service, prisma } = montar();
    await expect(
      service.conferirAntesDeCobrar(['p1']),
    ).resolves.toBeUndefined();
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
  });

  it('não cabe: cancela a tentativa e recusa sem cobrar', async () => {
    const { service, prisma } = montar({ coube: false });
    await expect(service.conferirAntesDeCobrar(['p1'])).rejects.toThrow(
      'As vagas de A acabaram. A inscrição não foi feita e nada foi cobrado.',
    );
    expect(prisma.payment.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['p1'] }, status: PaymentStatus.WAITING },
      data: { status: PaymentStatus.CANCELED },
    });
  });
});

describe('inscrição só com pagamento — chave desligada', () => {
  const inscrever = async (exige: boolean, requesterId: string) => {
    const registry = {
      igrejaExigePagamentoNaHoraDoEvento: jest.fn().mockResolvedValue(exige),
    };
    const prisma = { $transaction: jest.fn((fn: any) => fn('tx')) };
    const service = new EventService(
      prisma as any,
      {} as any,
      registry as any,
    ) as any;
    service.assertEventIsVisible = jest.fn();
    service.assertPodeInscrever = jest.fn();
    service.assertTermoAceito = jest.fn().mockResolvedValue(false);
    service._registerUserInEventTx = jest.fn().mockResolvedValue({
      user: {},
      event: {},
      results: [],
    });
    await service.registerUserInEvent('u', 'ev', ['r1'], {
      requesterId,
      semEmail: true,
    });
    return {
      opcoes: service._registerUserInEventTx.mock.calls[0][6],
      registry,
    };
  };

  it('desligada: a inscrição é a de sempre', async () => {
    expect((await inscrever(false, 'u')).opcoes).toEqual({ intencao: false });
  });

  it('ligada, mas pelo painel (outra pessoa): a de sempre, sem nem consultar', async () => {
    const { opcoes, registry } = await inscrever(true, 'admin');
    expect(opcoes).toEqual({ intencao: false });
    expect(registry.igrejaExigePagamentoNaHoraDoEvento).not.toHaveBeenCalled();
  });

  it('ligada, a própria pessoa: vira intenção', async () => {
    expect((await inscrever(true, 'u')).opcoes).toEqual({ intencao: true });
  });
});

describe('inscrição só com pagamento — a intenção não ocupa vaga', () => {
  const montarTx = (lotado = false, comVoucher: object[] = []) => ({
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'u',
        birthday: new Date('1990-01-01'),
        block: null,
      }),
    },
    event: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'ev',
        startDate: new Date('2027-01-01'),
        endDate: new Date('2027-01-02'),
        data: {},
        status: 'ACTIVE',
      }),
    },
    rolesRegistration: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'r1',
          groupId: 'g',
          price: 250,
          group: { name: 'A', capacity: lotado ? 0 : 10 },
        },
      ]),
    },
    eventOnUsersRolesRegistration: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      update: jest.fn(),
    },
    waitlist: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() },
    eventOnUsers: { upsert: jest.fn() },
    paymentCheckout: { updateMany: jest.fn() },
    payment: {
      // as tentativas anteriores com voucher
      findMany: jest.fn().mockResolvedValue(comVoucher),
      findUnique: jest.fn().mockResolvedValue({ intentDiscountPercent: 20 }),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'p1' }),
    },
  });
  const service = new EventService({} as any, {} as any, {} as any);

  it('cria só a cobrança, fora do evento, e derruba a tentativa anterior', async () => {
    const tx = montarTx();
    const { results } = await service._registerUserInEventTx(
      tx as any,
      'u',
      'ev',
      ['r1'],
      true,
      false,
      { intencao: true },
    );
    expect(results).toEqual([
      { roleId: 'r1', type: 'PENDING_PAYMENT', data: { paymentId: 'p1' } },
    ]);
    expect(tx.payment.create.mock.calls[0][0].data).toMatchObject({
      intentEventId: 'ev',
      intentRoleId: 'r1',
      intentTermsAccepted: true,
      amount: 250,
    });
    expect(tx.payment.create.mock.calls[0][0].data.eventId).toBeUndefined();
    expect(tx.payment.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u',
        intentEventId: 'ev',
        intentRoleId: { not: null },
        status: 'WAITING',
      },
      data: { status: 'CANCELED' },
    });
    expect(tx.eventOnUsers.upsert).not.toHaveBeenCalled();
    expect(tx.eventOnUsersRolesRegistration.create).not.toHaveBeenCalled();
  });

  it('refazer a inscrição leva o voucher já gasto para a tentativa nova', async () => {
    const tx = montarTx(false, [
      { intentRoleId: 'r1', intentDiscountPercent: 20 },
      { intentRoleId: 'r1', intentDiscountPercent: 10 },
    ]);
    await service._registerUserInEventTx(
      tx as any,
      'u',
      'ev',
      ['r1'],
      true,
      false,
      { intencao: true },
    );
    // o maior desconto, e o valor de R$ 250 com 20%
    expect(tx.payment.create.mock.calls[0][0].data).toMatchObject({
      intentDiscountPercent: 20,
      amount: 200,
    });
  });

  it('na confirmação, o desconto da intenção passa para a inscrição', async () => {
    const tx = montarTx();
    await service._registerUserInEventTx(
      tx as any,
      'u',
      'ev',
      ['r1'],
      false,
      false,
      { pagamentos: new Map([['r1', 'p1']]), semEspera: true },
    );
    expect(tx.payment.update.mock.calls[0][0].data).toMatchObject({
      eventId: 'ev',
      intentDiscountPercent: null,
    });
    expect(tx.eventOnUsersRolesRegistration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { discountPercent: 20 } }),
    );
  });

  it('sem opções, a inscrição é a de sempre (vaga e cobrança no evento)', async () => {
    const tx = montarTx();
    await service._registerUserInEventTx(tx as any, 'u', 'ev', ['r1']);
    expect(tx.eventOnUsersRolesRegistration.create).toHaveBeenCalled();
    expect(tx.payment.create.mock.calls[0][0].data).toMatchObject({
      eventId: 'ev',
      roleRegistrationId: 'r1',
    });
    expect(tx.payment.updateMany).not.toHaveBeenCalled();
  });

  it('na confirmação, grupo cheio recusa em vez de pôr na espera', async () => {
    const tx = montarTx(true);
    await expect(
      service._registerUserInEventTx(
        tx as any,
        'u',
        'ev',
        ['r1'],
        false,
        false,
        {
          pagamentos: new Map([['r1', 'p1']]),
          semEspera: true,
        },
      ),
    ).rejects.toThrow('As vagas de A acabaram');
    expect(tx.waitlist.create).not.toHaveBeenCalled();
  });
});
