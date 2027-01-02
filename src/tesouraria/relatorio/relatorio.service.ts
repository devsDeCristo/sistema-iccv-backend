import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { imprimir } from 'src/pdf/navegador';
import { CategoriasService } from '../categorias.service';
import { saldoDaConta } from '../contas.service';
import { doDia, paraDia } from '../dizimistas.service';
import { RelatorioQuery } from '../dto/tesouraria.dto';
import { CONTA_NOS_TOTAIS, DA_ADMINISTRATIVA } from '../lancamentos.service';
import {
  montarRelatorio,
  periodoAnterior,
  primeiroDia,
  ultimoDia,
} from './relatorio';
import { htmlDoRelatorio } from './relatorio-pdf';

/** O relatório financeiro da Administrativa: um mês, alguns ou o ano */
@Injectable()
export class RelatorioService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly categorias: CategoriasService,
  ) {}

  async montar(churchId: string, q: RelatorioQuery) {
    const { ano, de, ate } = q;
    if (de > ate) {
      throw new BadRequestException('O primeiro mês é depois do último');
    }
    const comResumo = q.resumo === 'true';
    const antes = periodoAnterior(ano, de, ate);
    const comeco = primeiroDia(ano, 1);
    const desde = comResumo && comeco < antes.de ? comeco : antes.de;
    const fim = paraDia(ultimoDia(ano, ate));

    const [categorias, lancamentos, contas] = await Promise.all([
      this.categorias.todas(churchId),
      this.prisma.financialEntry.findMany({
        where: {
          churchId,
          ...DA_ADMINISTRATIVA,
          ...CONTA_NOS_TOTAIS,
          date: { gte: paraDia(desde), lte: fim },
        },
        select: {
          type: true,
          category: true,
          categoryId: true,
          needsConfirmation: true,
          amount: true,
          date: true,
          allocations: { select: { amount: true } },
        },
      }),
      this.prisma.bankAccount.findMany({
        where: { churchId, openingDate: { lte: fim } },
        orderBy: { name: 'asc' },
      }),
    ]);

    const vespera = new Date(
      paraDia(primeiroDia(ano, de)).getTime() - 86_400_000,
    );
    const comSaldo = await Promise.all(
      contas.map(async (c) => ({
        nome: c.name,
        ativa: c.active,
        inicial: await saldoDaConta(this.prisma, c, vespera),
        final: await saldoDaConta(this.prisma, c, fim),
      })),
    );

    return montarRelatorio({
      ano,
      de,
      ate,
      comResumo,
      categorias,
      lancamentos: lancamentos.map(({ amount, allocations, date, ...l }) => ({
        ...l,
        dia: doDia(date) as string,
        // o que foi para um evento ou congregação é do relatório de lá
        centavos:
          Math.round(Number(amount) * 100) -
          allocations.reduce(
            (t, a) => t + Math.round(Number(a.amount) * 100),
            0,
          ),
      })),
      // a desligada e zerada não tem o que mostrar
      contas: comSaldo.filter((c) => c.ativa || c.inicial || c.final),
    });
  }

  async pdf(churchId: string, q: RelatorioQuery) {
    const igreja = await this.prisma.church.findUnique({
      where: { id: churchId },
      select: { name: true },
    });
    if (!igreja) throw new NotFoundException('Igreja não encontrada');
    const relatorio = await this.montar(churchId, q);
    return {
      buffer: Buffer.from(
        await imprimir(htmlDoRelatorio(relatorio, igreja.name)),
      ),
      // só ASCII: o nome vai num cabeçalho HTTP
      fileName: `Relatorio financeiro - ${relatorio.titulo}.pdf`
        .replace('º', 'o')
        .normalize('NFD')
        .replace(/[^\x20-\x7e]/g, ''),
    };
  }
}
