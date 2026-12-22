import { PaymentStatus } from '@prisma/client';
import { centavosACobrar } from './payment.service';
import { conferirValorPago } from './amount-check';
import { valorDoIngresso } from 'src/event/troca-de-ingresso';
import { aplicarDesconto, totalEmCentavos } from 'src/gateways/core/discount';

/**
 * O voucher em R$ grava na inscrição um percentual quebrado (R$ 50 de R$ 150 é
 * 33,333…%). Daí em diante quem lê o desconto é o código de sempre: a cobrança
 * (`centavosACobrar`), o `amount` (`valorDoIngresso`), a conferência do pago
 * (`conferirValorPago`), a troca de ingresso. Aqui, que nenhum deles se
 * confunde com a dízima.
 */
describe('Voucher diante do resto do pagamento', () => {
  // a mesma conta de `VoucherService.resgatar`
  const percentualDoValor = (valor: number, preco: number) =>
    Math.min(100, (valor / preco) * 100);

  const precos = [
    0.5, 9.9, 10, 49.99, 70, 99.9, 140, 149.9, 150, 199.99, 250, 333.33, 499.9,
    1000, 1999.99,
  ];
  const valores = [
    0.01, 0.99, 1, 5, 9.99, 10, 25.5, 33.33, 49.99, 50, 99.99, 100, 149.89,
    333.32, 999.99,
  ];
  const produtos = [
    [],
    [{ unitPrice: 30, quantity: 1 }],
    [
      { unitPrice: 19.99, quantity: 3 },
      { unitPrice: 0.01, quantity: 7 },
    ],
  ];

  it('desconto em R$ sai exato, no centavo, em todo preço', () => {
    for (const preco of precos) {
      for (const valor of valores.filter((v) => v < preco)) {
        const pct = percentualDoValor(valor, preco);
        const amount = valorDoIngresso(preco, [], pct);
        expect(Math.round(amount * 100)).toBe(
          Math.round(preco * 100) - Math.round(valor * 100),
        );
      }
    }
  });

  it('cobrança e amount dão os mesmos centavos, com e sem produtos', () => {
    for (const preco of precos) {
      for (const valor of [...valores, preco, preco + 1]) {
        for (const itens of produtos) {
          const pct = percentualDoValor(valor, preco);
          const cobrado = centavosACobrar([
            {
              eventUserRole: { discountPercent: pct, role: { price: preco } },
              productItems: itens,
            },
          ]);
          expect(cobrado).toBe(
            Math.round(valorDoIngresso(preco, itens, pct) * 100),
          );
        }
      }
    }
  });

  it('o que vai ao gateway é o devido: aplicarDesconto bate com a cobrança', () => {
    for (const preco of precos) {
      for (const valor of valores.filter((v) => v < preco)) {
        const pct = percentualDoValor(valor, preco);
        const cheio = Math.round(preco * 100);
        const devido = centavosACobrar([
          { eventUserRole: { discountPercent: pct, role: { price: preco } } },
        ]);
        const itens = [
          { name: 'Ingresso', unitAmountCents: cheio, quantity: 1 },
        ];
        expect(
          totalEmCentavos(aplicarDesconto(itens as any, cheio - devido)),
        ).toBe(Math.max(1, devido));
      }
    }
  });

  it('valor maior ou igual ao ingresso zera o ingresso; produtos seguem', () => {
    const pct = percentualDoValor(500, 150);
    expect(pct).toBe(100);
    expect(
      centavosACobrar([
        { eventUserRole: { discountPercent: pct, role: { price: 150 } } },
      ]),
    ).toBe(0);
    expect(
      centavosACobrar([
        {
          eventUserRole: { discountPercent: pct, role: { price: 150 } },
          productItems: [{ unitPrice: 30, quantity: 2 }],
        },
      ]),
    ).toBe(6000);
  });

  describe('conferência do pago depois do voucher', () => {
    const pct = percentualDoValor(50, 150); // devido: R$ 100
    const devidoHoje = centavosACobrar([
      { eventUserRole: { discountPercent: pct, role: { price: 150 } } },
    ]);

    it('pagar o link novo, já com desconto, quita', () => {
      expect(
        conferirValorPago(PaymentStatus.PAID, 10000, 10000, 'novo', devidoHoje),
      ).toBe(PaymentStatus.PAID);
    });

    it('pagar o link antigo, cheio, também quita (pagou a mais)', () => {
      expect(
        conferirValorPago(
          PaymentStatus.PAID,
          15000,
          15000,
          'antigo',
          devidoHoje,
        ),
      ).toBe(PaymentStatus.PAID);
    });

    it('um centavo a menos do devido com desconto vai para análise', () => {
      expect(
        conferirValorPago(PaymentStatus.PAID, 9999, 10000, 'novo', devidoHoje),
      ).toBe(PaymentStatus.IN_ANALYSIS);
    });
  });

  it('intenção: a cobrança e a conferência leem o desconto guardado nela', () => {
    const pct = percentualDoValor(50, 150);
    const devido = centavosACobrar([
      { intentRole: { price: 150 }, intentDiscountPercent: pct },
    ]);
    expect(devido).toBe(10000);
    // pagar o link com desconto quita (antes ia para análise: devido cheio)
    expect(
      conferirValorPago(PaymentStatus.PAID, 10000, 10000, 'intencao', devido),
    ).toBe(PaymentStatus.PAID);
  });

  it('troca de ingresso leva o percentual (comportamento documentado)', () => {
    const pct = percentualDoValor(50, 150);
    // de R$ 150 com R$ 50 para R$ 300: o desconto vira R$ 100
    expect(valorDoIngresso(300, [], pct)).toBe(200);
  });
});
