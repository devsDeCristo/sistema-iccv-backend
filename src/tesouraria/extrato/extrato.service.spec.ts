import { ExtratoService } from './extrato.service';

const CONTA = {
  id: 'conta-1',
  churchId: 'igreja',
  name: 'Cora',
  kind: 'CHECKING',
  bankCode: '403',
  number: '123456-7',
  treasury: 'ADMINISTRATIVE',
  openingBalance: 0,
  openingDate: new Date('2026-11-30T00:00:00.000Z'),
  active: true,
};
const CSV = {
  nome: 'extrato.csv',
  conteudo: [
    'Data,Transação,Tipo Transação,Identificação,Valor,Documento Contraparte,Mensagem Pix',
    '05/12/2026,Transf Pix recebida,CRÉDITO,Fulana de Teste,150.00,111.222.333-44,Dízimo',
    '05/12/2026,Transf Pix recebida,CRÉDITO,Beltrano,20.00,999.888.777-66,oferta',
    '06/12/2026,Boleto pago,DÉBITO,Agua,-80.10,,',
  ].join('\n'),
};

/** O Prisma com o que o serviço lê, e o que ele gravou */
function montar({
  contas = [CONTA],
  lancamentos = [],
}: { contas?: any[]; lancamentos?: any[] } = {}) {
  const gravado = { criados: [] as any[], mudados: [] as any[] };
  const prisma: any = {
    bankAccount: { findMany: async () => contas },
    user: {
      findMany: async () => [
        { id: 'membro', cpf: '111.222.333-44', titheAmount: null },
      ],
    },
    financialEntry: {
      findMany: async () => lancamentos,
      groupBy: async () => [],
      createMany: async ({ data }: any) => gravado.criados.push(...data),
      update: async (args: any) => gravado.mudados.push(args),
    },
    bankStatementImport: { create: jest.fn() },
    $executeRaw: async () => 1,
  };
  prisma.$transaction = (fn: any) => fn(prisma);
  return { servico: new ExtratoService(prisma), gravado, prisma };
}

describe('ExtratoService', () => {
  it('dízimo entra só como sugestão, ligado ao membro pelo CPF', async () => {
    const { servico, gravado } = montar();
    await servico.importar('igreja', { arquivos: [CSV] }, 'tesoureira');
    expect(gravado.criados).toHaveLength(3);
    expect(gravado.criados[0]).toMatchObject({
      category: 'TITHE',
      needsConfirmation: true,
      userId: 'membro',
      time: null,
      source: 'BANK_FILE',
      bankAccountId: 'conta-1',
      method: 'PIX',
    });
    expect(gravado.criados[1]).toMatchObject({
      category: 'OFFERING',
      needsConfirmation: false,
      userId: null,
    });
    expect(gravado.criados[2]).toMatchObject({
      type: 'EXPENSE',
      amount: 80.1,
      category: 'OTHER_EXPENSE',
      method: 'BOLETO',
    });
  });

  it('conta de outra tesouraria não sugere dízimo', async () => {
    const { servico, gravado } = montar({
      contas: [{ ...CONTA, treasury: 'EVENTS' }],
    });
    await servico.importar('igreja', { arquivos: [CSV] });
    expect(gravado.criados[0]).toMatchObject({
      category: 'OTHER_INCOME',
      needsConfirmation: false,
      userId: null,
      account: 'EVENTS',
    });
  });

  it('a prévia não grava, e diz o mesmo que a importação', async () => {
    const { servico, gravado, prisma } = montar();
    const previa = await servico.previa('igreja', { arquivos: [CSV] });
    expect(gravado.criados).toHaveLength(0);
    expect(prisma.bankStatementImport.create).not.toHaveBeenCalled();
    expect(previa.arquivos[0]).toMatchObject({
      novos: 3,
      entradas: 170,
      saidas: 80.1,
      dizimosSugeridos: 1,
      semHora: 3,
    });
  });

  it('OFX e CSV juntos: a prévia já mostra a sugestão que a mensagem deu', async () => {
    const { servico } = montar();
    const ofx = `<OFX><STMTRS><BANKID>0403</BANKID><ACCTID>1234567</ACCTID>
      <DTSTART>20261201</DTSTART><DTEND>20261231</DTEND>
      <STMTTRN><DTPOSTED>20261205000000[0:GMT]</DTPOSTED><TRNAMT>20.00</TRNAMT>
      <FITID>x</FITID><MEMO>Transf Pix recebida - Beltrano - 999.888.777-66</MEMO></STMTTRN>
      </STMTRS></OFX>`;
    const { arquivos } = await servico.previa('igreja', {
      arquivos: [CSV, { nome: 'extrato.ofx', conteudo: ofx }],
    });
    expect(arquivos[0]).toMatchObject({
      formato: 'OFX',
      novos: 1,
      lancamentos: [{ categoria: 'OFFERING' }],
    });
    expect(arquivos[1]).toMatchObject({ novos: 2, existentes: 1 });
  });

  it('um arquivo ruim: nenhum entra', async () => {
    const { servico, gravado } = montar();
    await expect(
      servico.importar('igreja', {
        arquivos: [CSV, { nome: 'outro.csv', conteudo: 'a,b\n1,2' }],
      }),
    ).rejects.toThrow(/outro\.csv: Não reconheci/);
    expect(gravado.criados).toHaveLength(0);
  });

  it('mais de uma conta do Cora: o CSV pede para escolher', async () => {
    const { servico } = montar({
      contas: [CONTA, { ...CONTA, id: 'conta-2', number: '999' }],
    });
    const { arquivos } = await servico.previa('igreja', { arquivos: [CSV] });
    expect(arquivos[0].erro).toMatch(/Escolha de qual conta/);
  });

  it('a mensagem não mexe na categoria que uma pessoa já deu', async () => {
    const { servico: leitor, gravado: antes } = montar();
    await leitor.importar('igreja', { arquivos: [CSV] });
    const existente = (dados: any) => ({
      ...antes.criados[0],
      pixMessage: null,
      category: 'DONATION',
      needsConfirmation: false,
      classifiedAt: null,
      reconciledBy: null,
      ...dados,
    });

    for (const [dados, categoria] of [
      [{ classifiedAt: new Date() }, 'DONATION'],
      [{ reconciledBy: { id: 'manual' } }, 'DONATION'],
      [{}, 'TITHE'],
    ] as const) {
      const { servico, gravado } = montar({ lancamentos: [existente(dados)] });
      await servico.importar('igreja', { arquivos: [CSV] });
      expect(gravado.mudados).toHaveLength(1);
      expect(gravado.mudados[0].data).toMatchObject({
        pixMessage: 'Dízimo',
        category: categoria,
      });
    }
  });
});
