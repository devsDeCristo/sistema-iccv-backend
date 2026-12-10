import { buscarImagem, podeBaixarImagem } from './imagem-externa';

/**
 * A URL da imagem é texto gravado por quem edita o evento ou o próprio perfil.
 * Se passar daqui, a API requisita o endereço ao gerar o PDF (SSRF).
 */
describe('imagem externa (anti-SSRF)', () => {
  const FOTO =
    'https://firebasestorage.googleapis.com/v0/b/app/o/foto.jpg?alt=media';

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:5000/admin',
    'https://10.0.0.5/foto.png',
    'http://firebasestorage.googleapis.com/v0/b/app/o/foto.jpg',
    'https://firebasestorage.googleapis.com.atacante.com/foto.jpg',
    'https://firebasestorage.googleapis.com@atacante.com/foto.jpg',
    'file:///etc/passwd',
    'não é url',
  ])('recusa %s', (url) => {
    expect(podeBaixarImagem(url)).toBe(false);
  });

  it('aceita o storage e a foto do Google', () => {
    expect(podeBaixarImagem(FOTO)).toBe(true);
    expect(podeBaixarImagem('https://lh3.googleusercontent.com/a/xyz')).toBe(
      true,
    );
  });

  describe('redirect', () => {
    const original = global.fetch;
    afterEach(() => {
      global.fetch = original;
    });

    it('não chega a requisitar um destino interno', async () => {
      const fetch = jest.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        }),
      );
      global.fetch = fetch;

      expect(await buscarImagem(FOTO)).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('segue redirect dentro do storage', async () => {
      const destino = 'https://storage.googleapis.com/app/foto.jpg';
      const fetch = jest
        .fn()
        .mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { location: destino } }),
        )
        .mockResolvedValueOnce(new Response('img', { status: 200 }));
      global.fetch = fetch;

      expect((await buscarImagem(FOTO))?.status).toBe(200);
      expect(fetch).toHaveBeenLastCalledWith(destino, expect.anything());
    });

    it('URL recusada nem chega ao fetch', async () => {
      const fetch = jest.fn();
      global.fetch = fetch;

      expect(await buscarImagem('http://10.0.0.5/x.png')).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});
