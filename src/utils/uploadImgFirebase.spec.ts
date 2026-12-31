import * as sharp from 'sharp';
import { reduzirImagem } from './uploadImgFirebase';

const foto = (formato: 'jpeg' | 'png', largura = 3000, altura = 2000) =>
  sharp({
    create: {
      width: largura,
      height: altura,
      channels: 3,
      background: '#A35',
      noise: { type: 'gaussian', mean: 128, sigma: 30 },
    },
  })
    .toFormat(formato)
    .toBuffer();

describe('reduzirImagem', () => {
  it('encolhe a foto grande e mantém o formato e a proporção', async () => {
    const buffer = await foto('jpeg');
    const menor = await reduzirImagem({ buffer, mimetype: 'image/jpeg' }, 800);
    const { width, height, format } = await sharp(menor).metadata();

    expect({ width, height, format }).toEqual({
      width: 800,
      height: 533,
      format: 'jpeg',
    });
    expect(menor.length).toBeLessThan(buffer.length / 4);
  });

  it('não aumenta a foto pequena', async () => {
    const buffer = await foto('png', 60, 40);
    const saida = await reduzirImagem({ buffer, mimetype: 'image/png' }, 800);

    expect((await sharp(saida).metadata()).width).toBe(60);
  });

  it('põe em pé a foto que o celular gravou deitada', async () => {
    const buffer = await sharp(await foto('jpeg'))
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const saida = await reduzirImagem({ buffer, mimetype: 'image/jpeg' }, 900);
    const { width, height } = await sharp(saida).metadata();

    expect([width, height]).toEqual([600, 900]);
  });

  it('svg e arquivo que não abre sobem como vieram', async () => {
    const buffer = Buffer.from('<svg/>');

    expect(
      await reduzirImagem({ buffer, mimetype: 'image/svg+xml' }, 800),
    ).toBe(buffer);
    expect(await reduzirImagem({ buffer, mimetype: 'image/png' }, 800)).toBe(
      buffer,
    );
  });
});
