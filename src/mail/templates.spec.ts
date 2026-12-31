import * as fs from 'fs';
import * as path from 'path';
import { LOGO_DO_EMAIL } from './logo';
import { MailService } from './mail.service';

const carregar = MailService.prototype.loadTemplate;
const pasta = path.join(process.cwd(), 'src/mail/templates');
// sem uso no código: não segue o desenho dos outros
const gabaritos = fs
  .readdirSync(pasta)
  .filter((f) => f.endsWith('.html') && f !== 'waiting-list-notice.html')
  .map((f) => f.replace('.html', ''));

describe('gabaritos de e-mail', () => {
  it.each(gabaritos)('%s: marca Purim e nada buscado de fora', (nome) => {
    const html = carregar(nome, {});
    expect(html).toContain('src="cid:logo"');
    expect(html).toContain('Purim — mensagem automática');
    expect(html).not.toMatch(/ICCV Eventos|<style|<link|https?:/);
  });

  it('a imagem da marca existe', () => {
    expect(fs.existsSync(LOGO_DO_EMAIL[0].path)).toBe(true);
  });

  it('valor com `$&` ou `{marca}` sai como foi escrito', () => {
    const html = carregar('acesso-ao-evento', {
      userName: 'Ana $& {link}',
      link: 'https://x',
    });
    expect(html).toContain('Olá, Ana $& {link}.');
  });
});
