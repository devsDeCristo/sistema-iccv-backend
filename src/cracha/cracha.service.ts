import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import { PrismaService } from '../prisma';
import { juntarSobreFundo } from '../pdf/camadas';
import { CoresDoEvento } from '../pdf/cores';
import { fotoComFitas } from '../pdf/fitas';
import { comCache, prepararImagens } from '../pdf/imagens';
import { imprimir } from '../pdf/navegador';
import {
  arteNaFolha,
  FITAS_DO_CRACHA,
  htmlDaArte,
  htmlDosCrachas,
  montarFolhas,
  qrDoCracha,
} from './cracha-pdf';
import { GerarCrachasDto } from './dto/gerar-crachas.dto';

/** Teto por geração: acima disso é engano, não um evento de verdade */
const LIMITE_DE_CRACHAS = 3000;

/**
 * Folhas por impressão (4 crachás cada). O Chrome segura tudo o que montou
 * até o `pdf()` terminar, e a memória crescia com o número de crachás: 3000 de
 * uma vez eram +550 MB. Em partes, o pico é o de uma parte, qualquer que seja
 * o total — e cada parte cabe folgada no timeout do `pdf()`.
 */
const FOLHAS_POR_PARTE = 50;

/** O que o crachá usa do `data` do evento, que vem do banco sem forma certa */
function artesDoEvento(data: unknown) {
  const campos = (data ?? {}) as Record<string, unknown>;
  return {
    capaUrl: typeof campos.coverUrl === 'string' ? campos.coverUrl : null,
    logoUrl: typeof campos.logoUrl === 'string' ? campos.logoUrl : null,
    cores: (campos.colors ?? null) as CoresDoEvento,
  };
}

/** A foto do alto do crachá, guardada por evento — ver `fotoComFitas` */
async function fotoDoCracha({
  capaUrl,
  logoUrl,
  cores,
}: ReturnType<typeof artesDoEvento>) {
  const imagens = await prepararImagens([
    ...(capaUrl ? [{ url: capaUrl, formato: 'capa' as const }] : []),
    ...(logoUrl ? [{ url: logoUrl, formato: 'logo' as const }] : []),
  ]);
  const capa = imagens.get(`capa:${capaUrl}`);
  const logo = imagens.get(`logo:${logoUrl}`);

  // a imagem que não baixou muda a foto, e por isso entra na chave
  const usadas = JSON.stringify([capa && capaUrl, logo && logoUrl, cores]);
  const foto = await comCache(`cracha:${usadas}`, () =>
    fotoComFitas(FITAS_DO_CRACHA, { capa, logo, cores }),
  );
  return { foto, temLogo: !!logo };
}

/**
 * Começa a montar a foto do crachá, sem esperar: capa e logo do Firebase são
 * quase todo o tempo do primeiro crachá. Chamado quando o admin abre o painel
 * do evento — de onde o crachá é baixado —, e o clique em "Baixar Crachá"
 * encontra tudo em cache.
 */
export function aquecerImagensDoCracha(data: unknown) {
  fotoDoCracha(artesDoEvento(data)).catch(() => undefined);
}

@Injectable()
export class CrachaService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Crachás do evento em PDF, gerados pelo Chrome no servidor.
   *
   * No alto, a capa do evento; sem capa, a padrão do sistema. A logo é a do
   * evento; sem logo, o nome dele por escrito.
   */
  async gerarPdf(
    eventId: string,
    dto: GerarCrachasDto,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      select: { name: true, data: true },
    });

    if (!event) {
      throw new NotFoundException('Evento não encontrado');
    }

    const brancos = dto.blankCount ?? 0;
    const comQr = dto.withQrCode ?? true;
    const secoes = dto.sections.map((secao) => ({
      titulo: secao.title?.trim() || null,
      crachas: secao.badges.map((cracha) => ({
        nome: cracha.name,
        qr: comQr ? qrDoCracha(cracha.userId) : null,
      })),
    }));

    const total =
      secoes.reduce((soma, secao) => soma + secao.crachas.length, 0) + brancos;

    if (!total) {
      throw new BadRequestException('Nenhum crachá para gerar');
    }
    if (total > LIMITE_DE_CRACHAS) {
      throw new BadRequestException(
        `São no máximo ${LIMITE_DE_CRACHAS} crachás por PDF`,
      );
    }

    const artes = artesDoEvento(event.data);
    const arte = async () => {
      const { foto, temLogo } = await fotoDoCracha(artes);
      return imprimir(
        htmlDaArte({ nome: event.name, cores: artes.cores, temLogo }, foto),
      );
    };
    const folhas = montarFolhas(secoes, brancos);
    const impressas = async () => {
      const partes: { inicio: number; pdf: Uint8Array }[] = [];
      for (let i = 0; i < folhas.length; i += FOLHAS_POR_PARTE) {
        partes.push({
          inicio: i,
          pdf: await imprimir(
            htmlDosCrachas(folhas.slice(i, i + FOLHAS_POR_PARTE)),
          ),
        });
      }
      return partes;
    };

    const [daArte, partes] = await Promise.all([arte(), impressas()]);

    const final = await PDFDocument.create();
    final.setTitle(`Crachás · ${event.name}`);
    const [fundo] = await final.embedPdf(daArte, [0]);
    for (const { inicio, pdf } of partes) {
      await juntarSobreFundo(final, fundo, pdf, (pagina) =>
        arteNaFolha(folhas[inicio + pagina]),
      );
    }

    const slug = event.name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();

    return {
      buffer: Buffer.from(await final.save()),
      fileName: `crachas-${slug || 'evento'}.pdf`,
    };
  }
}
