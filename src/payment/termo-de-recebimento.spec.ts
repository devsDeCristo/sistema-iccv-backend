import { PaymentMethod, PaymentStatus } from '@prisma/client';
import { PDFDocument } from 'pdf-lib';
import { PaymentService } from './payment.service';
import { termoDeRecebimento, textoDoTermo } from './termo-de-recebimento';

jest.mock('src/oportunidades/bucket', () => ({
  salvarNoBucket: jest.fn(),
  baixarDoBucket: jest.fn(),
}));
jest.mock('src/event/event-products', () => ({
  STATUS_QUE_LIBERAM_ESTOQUE: [],
  emTransacaoSerializavel: (prisma: any, fn: any) => prisma.$transaction(fn),
  reativarCompras: async () => ({ reativados: ['p-1'] }),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { salvarNoBucket } = require('src/oportunidades/bucket');

const dados = {
  pagamentoId: 'p-1',
  valor: 180.5,
  evento: 'Retiro de Carnaval',
  pagador: { nome: 'Maria Souza', cpf: '12345678901' },
  recebedor: {
    nome: 'João Tesoureiro',
    cpf: '98765432100',
    email: 'joao@igreja.org',
    celular: '84991234567',
  },
  em: new Date('2026-12-08T15:30:00Z'),
};

describe('termo de recebimento em dinheiro', () => {
  it('quem deu baixa declara o recebimento e assume o valor', () => {
    const texto = textoDoTermo(dados);
    expect(texto).toContain('Eu, João Tesoureiro, CPF 987.654.321-00');
    // a moeda do pt-BR separa o R$ com espaço não separável
    expect(texto).toMatch(/R\$\s180,50 de Maria Souza, CPF 123\.456\.789-01/);
    expect(texto).toContain('08/12/2026, 12:30');
    expect(texto).toContain('Assumo a responsabilidade');
  });

  it('sai um PDF de uma página', async () => {
    const pdf = await PDFDocument.load(await termoDeRecebimento(dados));
    expect(pdf.getPageCount()).toBe(1);
  });

  it.each([
    'Zoë Łukasz 🌸 Şahin',
    'Nguyễn 李小龍 Иван',
    'com\nquebra e\ttabulação',
    '🌸',
    '',
    'x'.repeat(300),
  ])('nome fora do comum não impede a baixa: %j', async (nome) => {
    const pdf = await termoDeRecebimento({
      ...dados,
      evento: nome,
      pagador: { ...dados.pagador, nome },
      recebedor: { ...dados.recebedor, nome },
    });
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
  });
});

describe('baixa manual em dinheiro', () => {
  function montar(payload: Record<string, unknown> = {}) {
    const gravado: any[] = [];
    const tx = {
      payment: { update: async (args: any) => gravado.push(args.data) },
      paymentCheckout: {
        findMany: async () => [],
        updateMany: async () => ({}),
      },
    };
    const prisma = {
      payment: {
        findUnique: async () => ({
          id: 'p-1',
          status: PaymentStatus.WAITING,
          amount: 180.5,
          userId: 'u-1',
          eventId: 'ev-1',
          payload,
          eventUserRole: null,
          productItems: [],
        }),
      },
      user: {
        findUnique: async ({ where }: any) =>
          where.id === 'op-1'
            ? { fullName: 'João Tesoureiro', cpf: '98765432100' }
            : { fullName: 'Maria Souza', cpf: '12345678901' },
      },
      event: { findUnique: async () => ({ name: 'Retiro' }) },
      $transaction: (fn: any) => fn(tx),
    };
    const service = new PaymentService(prisma as any, {} as any, {} as any);
    const baixa = (method: PaymentMethod) =>
      service.updatePaymentStatus(
        'p-1',
        { status: PaymentStatus.PAID, method } as any,
        'op-1',
      );
    return { gravado, baixa };
  }

  beforeEach(() => salvarNoBucket.mockClear());

  it('no lugar do comprovante, grava o termo como PDF', async () => {
    const { gravado, baixa } = montar();
    await baixa(PaymentMethod.CASH);

    const [caminho, conteudo, tipo] = salvarNoBucket.mock.calls[0];
    expect(caminho).toMatch(/^events\/ev-1\/payments\/receipt-p-1-/);
    expect(tipo).toBe('application/pdf');
    expect(conteudo.subarray(0, 5).toString()).toBe('%PDF-');
    expect(gravado[0].payload).toMatchObject({
      comprovanteFilePath: caminho,
      comprovanteFileType: 'application/pdf',
    });
  });

  it('outro método não gera termo', async () => {
    const { baixa } = montar();
    await baixa(PaymentMethod.PIX);
    expect(salvarNoBucket).not.toHaveBeenCalled();
  });

  it('não troca um comprovante que já foi enviado', async () => {
    const { baixa } = montar({ comprovanteFilePath: 'events/ev-1/x' });
    await baixa(PaymentMethod.CASH);
    expect(salvarNoBucket).not.toHaveBeenCalled();
  });
});
