import { CheckoutStatus, PaymentMethod, PaymentStatus } from '@prisma/client';
import { centavosACobrar } from './payment.service';
import { Role } from 'src/auth/roles';
import {
  ERROS_POR_IP,
  ERROS_POR_PESSOA,
  FreioDeVoucher,
  JANELA_DOS_ERROS_MS,
  novoCodigo,
  normalizarCodigo,
  VoucherService,
} from './voucher.service';

const quem = { requesterId: 'u-1', ip: '1.2.3.4' };

describe('Voucher de desconto', () => {
  function montar(
    voucher: any,
    inscricao: any = {
      discountPercent: null,
      role: { price: 200 },
      payment: {
        id: 'p-1',
        status: PaymentStatus.WAITING,
        productItems: [{ unitPrice: 30, quantity: 1 }],
      },
    },
    {
      ganhaACorrida = true,
      /** o pagamento mudou entre a leitura e a transação (pago, substituído) */
      mudouNoMeio = false,
      intencao = null as any,
      materializar = async (..._: any[]): Promise<any> => ({
        inscricao: { user: {}, event: {}, results: [] },
      }),
    } = {},
  ) {
    const chamadas: Record<string, any[]> = {
      reuso: [],
      inscricao: [],
      pagamento: [],
      checkouts: [],
      quitados: [],
      materializados: [],
      emails: [],
      guardas: [],
    };
    const tx = {
      voucher: {
        updateMany: async () => ({ count: ganhaACorrida ? 1 : 0 }),
      },
      eventOnUsersRolesRegistration: {
        update: async (a: any) => chamadas.inscricao.push(a.data),
      },
      payment: {
        updateMany: async (a: any) => {
          chamadas.guardas.push(a.where);
          if (mudouNoMeio) return { count: 0 };
          chamadas.pagamento.push(a.data);
          return { count: 1 };
        },
      },
      paymentCheckout: {
        findMany: async () => [{ checkoutId: 'c-1' }],
        updateMany: async (a: any) => chamadas.checkouts.push(a),
      },
    };
    const prisma = {
      voucher: {
        findUnique: async () => voucher,
        update: async (a: any) => chamadas.reuso.push(a.data),
      },
      eventOnUsersRolesRegistration: { findUnique: async () => inscricao },
      // só a intenção que ainda espera o pagamento
      payment: {
        findFirst: async (a: any) =>
          intencao && intencao.status === a.where.status ? intencao : null,
      },
      event: { findUnique: async () => ({ churchId: 'ch-1' }) },
      $transaction: (fn: any) => fn(tx),
    };
    const payments = {
      quitarSemCobranca: async (...args: any[]) => chamadas.quitados.push(args),
    };
    const inscricaoPaga = {
      materializarTx: async (...args: any[]) => {
        chamadas.materializados.push(args.slice(1));
        return materializar(...args);
      },
      enviarConfirmacao: (feito: any) =>
        feito?.inscricao && chamadas.emails.push(feito),
    };
    const service = new VoucherService(
      prisma as any,
      payments as any,
      inscricaoPaga as any,
    );
    const resgatar = (codigo = 'abcd-2345') =>
      service.resgatar('ev-1', 'u-1', codigo, 'r-1', quem);
    return { chamadas, resgatar };
  }

  const livre = { id: 'v-1', eventId: 'ev-1', discountPercent: 50 };

  it('aplica na hora: percentual na inscrição, valor novo e checkout aberto desativado', async () => {
    const { chamadas, resgatar } = montar(livre);
    expect(await resgatar()).toEqual({ discount: 100, paid: false });
    expect(chamadas.inscricao).toEqual([{ discountPercent: 50 }]);
    // ingresso de 200 com 50% + camisa de 30 sem desconto
    expect(chamadas.pagamento).toEqual([{ amount: 130 }]);
    expect(chamadas.checkouts[0].where.checkoutId).toEqual({ in: ['c-1'] });
    expect(chamadas.checkouts[0].data).toEqual({
      status: CheckoutStatus.INACTIVE,
    });
  });

  it('valor fixo vira o percentual exato do ingresso, sem erro de centavo', async () => {
    const { chamadas, resgatar } = montar(
      { id: 'v-1', eventId: 'ev-1', discountPercent: null, discountAmount: 50 },
      {
        discountPercent: null,
        role: { price: 150 },
        payment: { id: 'p-1', status: PaymentStatus.WAITING, productItems: [] },
      },
    );
    expect(await resgatar()).toEqual({ discount: 50, paid: false });
    expect(chamadas.inscricao[0].discountPercent).toBeCloseTo(33.3333, 3);
    expect(chamadas.pagamento).toEqual([{ amount: 100 }]);
    // a cobrança faz a mesma conta e chega nos mesmos centavos
    expect(
      centavosACobrar([
        {
          eventUserRole: {
            discountPercent: chamadas.inscricao[0].discountPercent,
            role: { price: 150 },
          },
        },
      ]),
    ).toBe(10000);
  });

  it('valor fixo maior que o ingresso para em 100%; produtos seguem cobrados', async () => {
    const { chamadas, resgatar } = montar({
      id: 'v-1',
      eventId: 'ev-1',
      discountPercent: null,
      discountAmount: 500,
    });
    expect(await resgatar()).toEqual({ discount: 200, paid: false });
    expect(chamadas.inscricao).toEqual([{ discountPercent: 100 }]);
    expect(chamadas.pagamento).toEqual([{ amount: 30 }]);
  });

  it('zerou (100%, sem produto): quita na hora, sem passar pela forma de pagamento', async () => {
    const { chamadas, resgatar } = montar(
      { id: 'v-1', eventId: 'ev-1', discountPercent: 100 },
      {
        discountPercent: null,
        role: { price: 150 },
        payment: { id: 'p-1', status: PaymentStatus.WAITING, productItems: [] },
      },
    );
    expect(await resgatar()).toEqual({ discount: 150, paid: true });
    // pago já na transação do voucher, e não num segundo passo
    expect(chamadas.pagamento).toEqual([
      { amount: 0, status: PaymentStatus.PAID, method: PaymentMethod.CASH },
    ]);
    // o pagamento e os links antigos (para morrer no gateway), na igreja do evento
    expect(chamadas.quitados).toEqual([
      [['p-1'], [{ checkoutId: 'c-1' }], 'ch-1'],
    ]);
  });

  it('com produto pago junto não quita: ainda há o que pagar', async () => {
    const { chamadas, resgatar } = montar({
      id: 'v-1',
      eventId: 'ev-1',
      discountPercent: 100,
    });
    expect(await resgatar()).toEqual({ discount: 200, paid: false });
    expect(chamadas.quitados).toEqual([]);
  });

  it('pago no meio do caminho (o aviso do gateway chegou): recusa sem gravar o desconto', async () => {
    const { chamadas, resgatar } = montar(livre, undefined, {
      mudouNoMeio: true,
    });
    await expect(resgatar()).rejects.toThrow('mudou');
    // a guarda: só pagamento ainda não pago recebe o voucher
    expect(chamadas.guardas[0].status).toEqual({
      notIn: [
        PaymentStatus.PAID,
        PaymentStatus.IN_ANALYSIS,
        PaymentStatus.REFUNDED,
      ],
    });
    expect(chamadas.inscricao).toEqual([]);
    expect(chamadas.quitados).toEqual([]);
  });

  it('compra cancelada com produto grátis: 100% não quita aqui (o estoque voltou)', async () => {
    const { chamadas, resgatar } = montar(
      { id: 'v-1', eventId: 'ev-1', discountPercent: 100 },
      {
        discountPercent: null,
        role: { price: 150 },
        payment: {
          id: 'p-1',
          status: PaymentStatus.CANCELED,
          productItems: [{ unitPrice: 0, quantity: 1 }],
        },
      },
    );
    expect(await resgatar()).toEqual({ discount: 150, paid: false });
    expect(chamadas.pagamento).toEqual([{ amount: 0 }]);
    expect(chamadas.quitados).toEqual([]);
  });

  describe('inscrição só com pagamento (intenção, ainda sem inscrição)', () => {
    const intencao = (extra: any = {}) => ({
      id: 'pi-1',
      status: PaymentStatus.WAITING,
      intentDiscountPercent: null,
      intentRole: { price: 150 },
      productItems: [],
      ...extra,
    });

    it('o desconto fica na intenção, com o valor novo; nada de inscrição', async () => {
      const { chamadas, resgatar } = montar(
        {
          id: 'v-1',
          eventId: 'ev-1',
          discountPercent: null,
          discountAmount: 50,
        },
        null,
        { intencao: intencao() },
      );
      expect(await resgatar()).toEqual({ discount: 50, paid: false });
      expect(chamadas.inscricao).toEqual([]);
      expect(chamadas.pagamento[0].amount).toBe(100);
      expect(chamadas.pagamento[0].intentDiscountPercent).toBeCloseTo(
        33.3333,
        3,
      );
      expect(chamadas.materializados).toEqual([]);
    });

    it('100%: quita e confirma a vaga na mesma transação, e manda o e-mail', async () => {
      const { chamadas, resgatar } = montar(
        { id: 'v-1', eventId: 'ev-1', discountPercent: 100 },
        null,
        { intencao: intencao() },
      );
      expect(await resgatar()).toEqual({ discount: 150, paid: true });
      expect(chamadas.pagamento[0]).toMatchObject({
        amount: 0,
        intentDiscountPercent: 100,
        status: PaymentStatus.PAID,
      });
      expect(chamadas.materializados).toEqual([
        [['pi-1'], [PaymentStatus.PAID]],
      ]);
      expect(chamadas.quitados).toHaveLength(1);
      expect(chamadas.emails).toHaveLength(1);
    });

    it('100% e a vaga acabou: recusa e não quita (a transação desfaz o uso)', async () => {
      const { chamadas, resgatar } = montar(
        { id: 'v-1', eventId: 'ev-1', discountPercent: 100 },
        null,
        {
          intencao: intencao(),
          materializar: async () => {
            throw new Error('As vagas deste grupo acabaram');
          },
        },
      );
      await expect(resgatar()).rejects.toThrow('vagas');
      expect(chamadas.quitados).toEqual([]);
      expect(chamadas.emails).toEqual([]);
    });

    it('voucher menor que o desconto já aplicado na intenção: recusa', async () => {
      const { resgatar } = montar(
        { id: 'v-1', eventId: 'ev-1', discountPercent: 10 },
        null,
        { intencao: intencao({ intentDiscountPercent: 20 }) },
      );
      await expect(resgatar()).rejects.toThrow('igual ou maior');
    });

    it('intenção substituída no meio do caminho: recusa, nada de inscrição', async () => {
      const { chamadas, resgatar } = montar(
        { id: 'v-1', eventId: 'ev-1', discountPercent: 100 },
        null,
        { intencao: intencao(), mudouNoMeio: true },
      );
      await expect(resgatar()).rejects.toThrow('mudou');
      expect(chamadas.guardas[0].status).toBe(PaymentStatus.WAITING);
      expect(chamadas.materializados).toEqual([]);
    });

    it('intenção recusada não recebe voucher: ela não se paga mais', async () => {
      const { resgatar } = montar(livre, null, {
        intencao: intencao({ status: PaymentStatus.DECLINED }),
      });
      await expect(resgatar()).rejects.toThrow('esperando pagamento');
    });

    it('sem inscrição nem intenção esperando: 404', async () => {
      const { resgatar } = montar(livre, null);
      await expect(resgatar()).rejects.toThrow('esperando pagamento');
    });
  });

  it('conferir não gasta: devolve o desconto e não toca em nada', async () => {
    const gravou: any[] = [];
    const service = new VoucherService(
      {
        voucher: {
          findUnique: async () => ({
            ...livre,
            code: 'ABCD2345',
            discountAmount: null,
          }),
          update: async (a: any) => gravou.push(a),
          updateMany: async (a: any) => gravou.push(a),
        },
      } as any,
      {} as any,
      {} as any,
    );
    expect(await service.conferir('ev-1', 'u-1', 'abcd-2345', quem)).toEqual({
      code: 'ABCD2345',
      discountPercent: 50,
      discountAmount: null,
    });
    expect(gravou).toEqual([]);
  });

  it('conferir um usado recusa e conta reuso', async () => {
    const gravou: any[] = [];
    const service = new VoucherService(
      {
        voucher: {
          findUnique: async () => ({ ...livre, usedAt: new Date() }),
          update: async (a: any) => gravou.push(a.data),
        },
      } as any,
      {} as any,
      {} as any,
    );
    await expect(service.conferir('ev-1', 'u-1', 'X', quem)).rejects.toThrow(
      'já foi usado',
    );
    expect(gravou[0].reuseAttempts).toEqual({ increment: 1 });
  });

  it('usado: recusa e conta a tentativa de reuso', async () => {
    const { chamadas, resgatar } = montar({ ...livre, usedAt: new Date() });
    await expect(resgatar()).rejects.toThrow('já foi usado');
    expect(chamadas.reuso[0].reuseAttempts).toEqual({ increment: 1 });
    expect(chamadas.reuso[0].lastAttemptById).toBe('u-1');
    expect(chamadas.inscricao).toEqual([]);
  });

  it('dois pedidos ao mesmo tempo: quem perde a corrida conta como reuso', async () => {
    const { chamadas, resgatar } = montar(livre, undefined, {
      ganhaACorrida: false,
    });
    await expect(resgatar()).rejects.toThrow('já foi usado');
    expect(chamadas.reuso).toHaveLength(1);
    expect(chamadas.inscricao).toEqual([]);
  });

  it('de outro evento é inválido, sem contar tentativa', async () => {
    const { chamadas, resgatar } = montar({ ...livre, eventId: 'ev-2' });
    await expect(resgatar()).rejects.toThrow('inválido');
    expect(chamadas.reuso).toEqual([]);
  });

  it('não soma com desconto igual ou maior, e não gasta o voucher', async () => {
    const { chamadas, resgatar } = montar(livre, {
      discountPercent: 50,
      role: { price: 200 },
      payment: null,
    });
    await expect(resgatar()).rejects.toThrow('igual ou maior');
    expect(chamadas.inscricao).toEqual([]);
  });

  it('ingresso já pago não leva desconto', async () => {
    const { resgatar } = montar(livre, {
      discountPercent: null,
      role: { price: 200 },
      payment: { id: 'p-1', status: PaymentStatus.PAID, productItems: [] },
    });
    await expect(resgatar()).rejects.toThrow('já foi pago');
  });

  it('código: 8 caracteres sem 0/O/1/I; o digitado vira maiúsculo sem traço', () => {
    for (let i = 0; i < 200; i++) {
      expect(novoCodigo()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    }
    expect(normalizarCodigo(' abcd-2345 ')).toBe('ABCD2345');
  });
});

describe('Voucher — limite de tentativas', () => {
  const livre = { id: 'v-1', eventId: 'ev-1', discountPercent: 50 };

  function servico(achado: any = null, role = Role.USER) {
    const consultas = { voucher: 0 };
    const service = new VoucherService(
      {
        voucher: {
          findUnique: async () => {
            consultas.voucher++;
            return achado;
          },
          update: async () => ({}),
        },
        user: { findUnique: async () => ({ role }) },
      } as any,
      {} as any,
      {} as any,
    );
    return { service, consultas };
  }
  const tentar = (service: VoucherService, q = quem) =>
    service.conferir('ev-1', 'u-1', 'XXXX2345', q).catch((e) => e);

  it(`${ERROS_POR_PESSOA} códigos errados: o seguinte nem consulta o banco e responde 429 com a espera`, async () => {
    const { service, consultas } = servico();
    for (let i = 0; i < ERROS_POR_PESSOA; i++) {
      expect((await tentar(service)).getStatus()).toBe(400);
    }
    const barrado = await tentar(service);
    expect(barrado.getStatus()).toBe(429);
    expect(barrado.message).toContain('15 min');
    expect(consultas.voucher).toBe(ERROS_POR_PESSOA);
  });

  it('voucher já usado também conta: é recusa', async () => {
    const { service } = servico({ ...livre, usedAt: new Date() });
    for (let i = 0; i < ERROS_POR_PESSOA; i++) await tentar(service);
    expect((await tentar(service)).getStatus()).toBe(429);
  });

  it('o acerto não conta', async () => {
    const { service } = servico(livre);
    for (let i = 0; i < ERROS_POR_PESSOA * 2; i++) {
      expect(await tentar(service)).toMatchObject({ discountPercent: 50 });
    }
  });

  it('dev e super admin não são barrados', async () => {
    for (const role of [Role.DEV, Role.SUPER_ADMIN]) {
      const { service } = servico(null, role);
      for (let i = 0; i < ERROS_POR_PESSOA + 2; i++) {
        expect((await tentar(service)).getStatus()).toBe(400);
      }
    }
  });

  it('por IP: contas diferentes no mesmo IP se somam', async () => {
    const { service } = servico();
    for (let i = 0; i < ERROS_POR_IP; i++) {
      await tentar(service, { requesterId: `conta-${i}`, ip: '9.9.9.9' });
    }
    const nova = await tentar(service, { requesterId: 'nova', ip: '9.9.9.9' });
    expect(nova.getStatus()).toBe(429);
    // em outro IP, a conta nova segue
    const outroIp = await tentar(service, {
      requesterId: 'nova',
      ip: '8.8.8.8',
    });
    expect(outroIp.getStatus()).toBe(400);
  });

  it('pedidos em paralelo não passam juntos pela última vaga', async () => {
    const { service, consultas } = servico();
    for (let i = 0; i < ERROS_POR_PESSOA - 1; i++) await tentar(service);
    const juntos = await Promise.all([1, 2, 3].map(() => tentar(service)));
    expect(juntos.map((e) => e.getStatus()).sort()).toEqual([400, 429, 429]);
    expect(consultas.voucher).toBe(ERROS_POR_PESSOA);
  });

  it('a janela anda: quando a mais antiga sai, libera', () => {
    let agora = 0;
    const freio = new FreioDeVoucher(() => agora);
    for (let i = 0; i < 5; i++) {
      freio.registrar(['k']);
      agora += 1000;
    }
    // a primeira (no 0) sai da janela em JANELA; agora é 5000
    expect(freio.espera([['k', 5]])).toBe(JANELA_DOS_ERROS_MS - 5000);
    agora = JANELA_DOS_ERROS_MS + 1;
    expect(freio.espera([['k', 5]])).toBe(0);
  });

  it('desfazer tira a tentativa da conta', () => {
    const freio = new FreioDeVoucher(() => 0);
    for (let i = 0; i < 4; i++) freio.registrar(['k']);
    freio.registrar(['k'])();
    expect(freio.espera([['k', 5]])).toBe(0);
  });
});
