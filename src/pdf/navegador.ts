import { InternalServerErrorException } from '@nestjs/common';
import * as puppeteer from 'puppeteer-core';

/**
 * Um Chrome só, aberto na primeira geração e reaproveitado pelas seguintes.
 *
 * Abrir o navegador custava ~250ms por PDF — metade do tempo de um crachá
 * avulso com as imagens já em cache. Cada geração abre e fecha só a própria
 * página. Sem página aberta por `OCIOSO_MS`, o Chrome fecha, para não segurar
 * memória num servidor que passa horas sem gerar PDF.
 */
const OCIOSO_MS = 60_000;

let compartilhado: Promise<puppeteer.Browser> | undefined;
let paginasAbertas = 0;
let ocioso: NodeJS.Timeout | undefined;

/**
 * Chrome enxuto: só o que imprimir HTML em PDF precisa.
 *
 * A maior parte da memória do PDF é o custo fixo do Chrome — os processos
 * dele —, e não o conteúdo: medido com a imagem de produção, só a capa do
 * quadrante (uma página) já custava 80% do quadrante inteiro de 316 pessoas, e
 * tirar as 316 fotos economizava 3%. Estas opções cortam os processos e
 * serviços que um navegador de verdade tem e o PDF não usa: GPU e rede rodam
 * dentro do processo principal (em vez de processos próprios), uma página
 * renderiza por vez, sem extensões, atualizações, sincronização nem tarefas de
 * fundo. Medido: −12% no quadrante de 316 pessoas, mesmo PDF, mesmo tempo.
 *
 * Tudo suportado pelo Chrome. O modo de processo único (`--single-process`)
 * economizava mais (−33%), mas não é suportado: uma página travada derrubaria o
 * navegador inteiro — ficou de fora.
 */
const ARGS_ENXUTOS = [
  '--disable-gpu',
  '--in-process-gpu',
  '--disable-software-rasterizer',
  '--enable-features=NetworkServiceInProcess2',
  '--no-zygote',
  '--renderer-process-limit=1',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-sync',
  '--no-first-run',
  '--mute-audio',
  '--disable-features=site-per-process,Translate,BackForwardCache,MediaRouter,OptimizationHints',
];

/**
 * O `puppeteer-core` não traz navegador. Com `PUPPETEER_EXECUTABLE_PATH`
 * ele usa esse binário — é o caso do Docker, que instala o
 * `chromium-headless-shell` (ver o Dockerfile). Sem a variável, procura o
 * Google Chrome instalado no lugar padrão do sistema, que é o caso de quem roda
 * na própria máquina.
 */
function lancar() {
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

  return puppeteer
    .launch({
      ...(executablePath ? { executablePath } : { channel: 'chrome' as const }),
      // O chromium-headless-shell (o da imagem Docker) pede o modo `shell`;
      // o Chrome comum, da máquina de quem desenvolve, não tem esse modo
      headless: executablePath?.includes('headless-shell') ? 'shell' : true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        // o /dev/shm do Docker tem 64 MB; página grande estourava ali e
        // derrubava o Chrome. Com a opção, ele usa o /tmp
        '--disable-dev-shm-usage',
        ...ARGS_ENXUTOS,
      ],
    })
    .catch((error: Error) => {
      throw new InternalServerErrorException(
        `Não foi possível abrir o navegador para gerar o PDF (${error.message}). ` +
          'Instale o Google Chrome ou defina PUPPETEER_EXECUTABLE_PATH no .env.',
      );
    });
}

/**
 * Garante o Chrome aberto, sem abrir página. Serve para lançá-lo em paralelo
 * com o download das imagens, na primeira geração.
 */
export function prepararNavegador(): Promise<puppeteer.Browser> {
  compartilhado ??= lancar().then(
    (browser) => {
      // Aberto entre gerações, o Chrome sobreviveria ao processo que o abriu
      // (restart do `nest --watch`, script que termina): no `exit` ele morre
      // junto. Tem que ser síncrono — é o único tipo de trabalho que o `exit`
      // ainda executa.
      const matar = () => browser.process()?.kill('SIGKILL');
      process.once('exit', matar);

      // o Chrome caiu ou foi fechado: a próxima geração abre outro
      browser.once('disconnected', () => {
        process.off('exit', matar);
        compartilhado = undefined;
      });
      return browser;
    },
    (erro) => {
      compartilhado = undefined;
      throw erro;
    },
  );

  return compartilhado;
}

/** Uma página no Chrome compartilhado. Quem pede fecha, sempre (`finally`). */
export async function novaPagina(): Promise<puppeteer.Page> {
  const browser = await prepararNavegador();

  clearTimeout(ocioso);
  paginasAbertas++;

  const page = await browser.newPage().catch((erro) => {
    paginasAbertas--;
    throw erro;
  });

  page.once('close', () => {
    paginasAbertas--;
    if (paginasAbertas > 0) return;

    ocioso = setTimeout(() => {
      const fechando = compartilhado;
      compartilhado = undefined;
      fechando?.then((b) => b.close()).catch(() => undefined);
    }, OCIOSO_MS);
    // o relógio de ociosidade não segura o processo aberto (testes, shutdown)
    ocioso.unref();
  });

  return page;
}

/** Imprime um HTML que já traz tudo dentro (imagens e letra) */
export async function imprimir(html: string): Promise<Uint8Array> {
  const page = await novaPagina();
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    return await page.pdf({
      printBackground: true,
      preferCSSPageSize: true,
      // servidor lento imprimindo 200 crachás passa dos 30s do padrão
      timeout: 120_000,
    });
  } finally {
    await page.close();
  }
}
