import { lerCsv } from './csv';
import { lerOfx, partesDoMemo } from './ofx';
import { JaImportado, chaveDeConteudo, planejar } from './plano';
import { ArquivoInvalido, MovimentoDoArquivo, emCentavos } from './tipos';

// pessoas, valores e códigos inventados: dado real de extrato não entra aqui
const transacao = (
  codigo: string,
  dia: string,
  valor: string,
  memo: string,
) => `<STMTTRN>
<TRNTYPE>${valor.startsWith('-') ? 'DEBIT' : 'CREDIT'}</TRNTYPE>
<DTPOSTED>${dia}[0:GMT]</DTPOSTED>
<TRNAMT>${valor}</TRNAMT>
<FITID>${codigo}</FITID>
<MEMO>${memo}</MEMO>
</STMTTRN>`;

const ofx = (
  transacoes: string[],
  { banco = '0403', exportado = '20270105120000', saldo = '100.00' } = {},
) => `OFXHEADER:100
DATA:OFXSGML

<OFX><SIGNONMSGSRSV1><SONRS><DTSERVER>${exportado}[0:GMT]</DTSERVER></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><STMTRS>
<BANKACCTFROM><BANKID>${banco}</BANKID><BRANCHID>0001</BRANCHID><ACCTID>1234567</ACCTID></BANKACCTFROM>
<BANKTRANLIST><DTSTART>20261201000000[0:GMT]</DTSTART><DTEND>20261231000000[0:GMT]</DTEND>
${transacoes.join('\n')}
</BANKTRANLIST>
<LEDGERBAL><BALAMT>${saldo}</BALAMT><DTASOF>20261231000000[0:GMT]</DTASOF></LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

const CABECALHO =
  'Data,Transação,Tipo Transação,Identificação,Valor,Documento Contraparte,Mensagem Pix';
const csv = (...linhas: string[]) => [CABECALHO, ...linhas].join('\n');

const movimento = (
  dados: Partial<MovimentoDoArquivo> = {},
): MovimentoDoArquivo => ({
  codigo: 'a',
  dia: '2026-12-25',
  hora: null,
  centavos: 5000,
  operacao: 'Transf Pix recebida',
  nome: 'Fulana de Teste',
  documento: '11122233344',
  mensagem: null,
  ...dados,
});
const ja = (
  m: MovimentoDoArquivo,
  dados: Partial<JaImportado> = {},
): JaImportado => ({
  id: `id-${m.codigo}`,
  codigo: m.codigo,
  contentKey: chaveDeConteudo(m),
  pixMessage: m.mensagem,
  ...dados,
});

describe('emCentavos', () => {
  it.each([
    ['50.00', 5000],
    ['-1234.5', -123450],
    ['1902', 190200],
    ['1.234,56', 123456],
    ['0.29', 29],
  ])('%s', (texto, centavos) => expect(emCentavos(texto)).toBe(centavos));

  it.each(['', 'abc', '1.234.567', '10.999'])('recusa "%s"', (texto) =>
    expect(emCentavos(texto)).toBeNull(),
  );
});

describe('lerOfx', () => {
  it('lê conta, período, saldo e lançamentos', () => {
    const extrato = lerOfx(
      ofx([
        transacao(
          'uuid-1',
          '20261227000000',
          '150.00',
          'Transf Pix recebida - Fulana   de Teste - 111.222.333-44',
        ),
      ]),
    );
    expect(extrato).toMatchObject({
      formato: 'OFX',
      banco: '403',
      numero: '1234567',
      de: '2026-12-01',
      ate: '2026-12-31',
      saldo: { centavos: 10000, dia: '2026-12-31' },
    });
    expect(extrato.movimentos).toEqual([
      movimento({ codigo: 'uuid-1', dia: '2026-12-27', centavos: 15000 }),
    ]);
  });

  it('hora zerada é "sem hora", e o dia não anda para trás com o fuso', () => {
    const [m] = lerOfx(
      ofx([transacao('a', '20261201000000', '1.00', 'Pix - X - ')]),
    ).movimentos;
    expect(m).toMatchObject({ dia: '2026-12-01', hora: null });
  });

  it('hora de verdade vira a de Brasília', () => {
    const [m] = lerOfx(
      ofx([transacao('a', '20261202013000', '1.00', 'Pix - X - ')]),
    ).movimentos;
    expect(m).toMatchObject({ dia: '2026-12-01', hora: '22:30' });
  });

  it('exportado no meio do último dia: o saldo que vale é o da véspera', () => {
    const extrato = lerOfx(
      ofx(
        [
          transacao('a', '20261230000000', '10.00', 'Pix - X - '),
          transacao('b', '20261231000000', '30.00', 'Pix - Y - '),
        ],
        { exportado: '20261231150000', saldo: '100.00' },
      ),
    );
    expect(extrato.saldo).toEqual({ centavos: 7000, dia: '2026-12-30' });
  });

  it.each([
    ['outro banco', ofx([], { banco: '0748' }), /só do Cora.*748/],
    ['não é OFX', 'Data;Valor', /não é um OFX/],
    [
      'cortado no meio',
      ofx([transacao('a', '20261201000000', '1.00', 'x')]).replace(
        '</STMTTRN>',
        '',
      ),
      /incompleto/,
    ],
    [
      'sem valor',
      ofx([transacao('a', '20261201000000', '', 'x')]),
      /sem data, valor ou código/,
    ],
  ])('recusa: %s', (_, texto, mensagem) => {
    expect(() => lerOfx(texto)).toThrow(ArquivoInvalido);
    expect(() => lerOfx(texto)).toThrow(mensagem);
  });
});

describe('partesDoMemo', () => {
  it.each([
    [
      'Transf Pix enviada - IGREJA X - BAIRRO Y - 11.222.333/0001-44',
      ['Transf Pix enviada', 'IGREJA X - BAIRRO Y', '11222333000144'],
    ],
    ['Boleto pago - Agua e Esgoto - ', ['Boleto pago', 'Agua e Esgoto', null]],
    ['Boleto pago - Agua e Esgoto -', ['Boleto pago', 'Agua e Esgoto', null]],
    ['Compra no débito - LOJA', ['Compra no débito', 'LOJA', null]],
    ['Compra - LOJA - FILIAL 2', ['Compra', 'LOJA - FILIAL 2', null]],
    ['Tarifa', ['Tarifa', null, null]],
    ['Pix - A &amp; B - ', ['Pix', 'A & B', null]],
  ])('%s', (memo, [operacao, nome, documento]) =>
    expect(partesDoMemo(memo)).toEqual({ operacao, nome, documento }),
  );
});

describe('lerCsv', () => {
  it('lê os lançamentos e o período do nome do arquivo', () => {
    const extrato = lerCsv(
      '\uFEFF' +
        csv(
          '05/12/2026,Transf Pix recebida,CRÉDITO,Fulana de Teste,150.00,111.222.333-44,"Dízimo, dezembro"',
          '06/12/2026,Boleto pago,DÉBITO,Agua,-80.10,,',
        ),
      'igreja_01122026_a_16122026_ab12.csv',
    );
    expect(extrato).toMatchObject({
      formato: 'CSV',
      numero: null,
      saldo: null,
      de: '2026-12-01',
      ate: '2026-12-16',
    });
    expect(extrato.movimentos).toEqual([
      movimento({
        codigo: null,
        dia: '2026-12-05',
        centavos: 15000,
        mensagem: 'Dízimo, dezembro',
      }),
      movimento({
        codigo: null,
        dia: '2026-12-06',
        centavos: -8010,
        operacao: 'Boleto pago',
        nome: 'Agua',
        documento: null,
      }),
    ]);
  });

  it('sem o período no nome, vale o primeiro e o último lançamento', () => {
    const extrato = lerCsv(
      csv('07/12/2026,Pix,C,X,1.00,,', '05/12/2026,Pix,C,X,1.00,,'),
      'extrato.csv',
    );
    expect(extrato).toMatchObject({ de: '2026-12-05', ate: '2026-12-07' });
  });

  it('recusa outro CSV e linha sem data', () => {
    expect(() => lerCsv('a,b\n1,2', 'x.csv')).toThrow(/Não reconheci/);
    expect(() => lerCsv(csv('31/02/2026,Pix,C,X,1.00,,'), 'x.csv')).toThrow(
      /linha 2/,
    );
  });
});

describe('o mesmo lançamento no OFX e no CSV', () => {
  it('tem a mesma chave, com acento, caixa e espaços diferentes', () => {
    const [doOfx] = lerOfx(
      ofx([
        transacao(
          'a',
          '20261205000000',
          '150.00',
          'Transf Pix recebida - JOSE  TESTE - 111.222.333-44',
        ),
      ]),
    ).movimentos;
    const [doCsv] = lerCsv(
      csv(
        '05/12/2026,Transf Pix recebida,CRÉDITO,José Teste ,150.00,111.222.333-44,oi',
      ),
      'x.csv',
    ).movimentos;
    expect(chaveDeConteudo(doOfx)).toBe(chaveDeConteudo(doCsv));
  });
});

describe('planejar', () => {
  const A = movimento({ codigo: 'a' });
  const B = movimento({ codigo: 'b', centavos: 7000 });
  const C = movimento({ codigo: 'c', dia: '2026-12-26' });
  const nums = (p: ReturnType<typeof planejar>) => [
    p.novos.length,
    p.existentes,
    p.recebemCodigo.length,
    p.recebemMensagem.length,
    p.possiveisRepetidos.length,
  ];

  it('período que se cruza: o dia pela metade recebe só o que falta', () => {
    const plano = planejar({ movimentos: [A, B, C] }, [ja(A)]);
    expect(plano.novos.map((n) => n.movimento.codigo)).toEqual(['b', 'c']);
    expect(plano.existentes).toBe(1);
  });

  it('o mesmo arquivo de novo não muda nada', () =>
    expect(nums(planejar({ movimentos: [A, B] }, [ja(A), ja(B)]))).toEqual([
      0, 2, 0, 0, 0,
    ]));

  it('o código repetido no arquivo entra uma vez', () =>
    expect(planejar({ movimentos: [A, A] }, []).novos).toHaveLength(1));

  it('dois Pix iguais com códigos diferentes no arquivo são dois', () => {
    const A2 = { ...A, codigo: 'a2' };
    expect(nums(planejar({ movimentos: [A, A2] }, [ja(A)]))).toEqual([
      1, 1, 0, 0, 0,
    ]);
  });

  it('igual a um que não está no arquivo vira dúvida, e não entra', () =>
    expect(
      nums(planejar({ movimentos: [{ ...A, codigo: 'outro' }] }, [ja(A)])),
    ).toEqual([0, 0, 0, 0, 1]));

  const doCsv = (dados: Partial<MovimentoDoArquivo> = {}) => ({
    ...A,
    codigo: null,
    ...dados,
  });

  it('CSV depois do OFX: nada novo, e a mensagem completa', () => {
    const plano = planejar({ movimentos: [doCsv({ mensagem: 'dízimo' })] }, [
      ja(A),
    ]);
    expect(plano.recebemMensagem).toEqual([{ id: 'id-a', mensagem: 'dízimo' }]);
    expect(nums(plano)).toEqual([0, 1, 0, 1, 0]);
  });

  it('OFX depois do CSV: o que existe recebe o código', () => {
    const plano = planejar({ movimentos: [A, B] }, [
      ja(doCsv(), { id: 'do-csv' }),
    ]);
    expect(plano.recebemCodigo).toEqual([{ id: 'do-csv', movimento: A }]);
    expect(nums(plano)).toEqual([1, 0, 1, 0, 0]);
  });

  it('dois códigos não caem no mesmo lançamento do CSV', () => {
    const plano = planejar({ movimentos: [A, { ...A, codigo: 'a2' }] }, [
      ja(doCsv(), { id: 'do-csv' }),
    ]);
    expect(nums(plano)).toEqual([1, 0, 1, 0, 0]);
  });

  it('CSV conta iguais: dois no arquivo e um no sistema, entra um', () => {
    const plano = planejar({ movimentos: [doCsv(), doCsv()] }, [ja(A)]);
    expect(plano.novos).toEqual([expect.objectContaining({ repeticao: 1 })]);
    expect(plano.existentes).toBe(1);
  });

  it('mensagem que já está não se repete no par igual', () => {
    const noSistema = [
      ja(A, { pixMessage: 'oferta' }),
      ja({ ...A, codigo: 'a2' }),
    ];
    const plano = planejar(
      { movimentos: [doCsv({ mensagem: 'oferta' }), doCsv()] },
      noSistema,
    );
    expect(plano.recebemMensagem).toEqual([]);
  });
});
