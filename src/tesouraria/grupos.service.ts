import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FinancialEntryType, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { lerCsvDeGrupos, normalizar } from './categorias-csv';
import { AtualizarGrupoDto, CriarGrupoDto } from './dto/tesouraria.dto';
import { ArquivoInvalido, limpar } from './extrato/tipos';

const PARA_TELA = {
  id: true,
  type: true,
  name: true,
  description: true,
  active: true,
  _count: { select: { categories: true } },
} satisfies Prisma.TreasuryGroupSelect;

const paraTela = ({
  _count,
  ...grupo
}: Prisma.TreasuryGroupGetPayload<{ select: typeof PARA_TELA }>) => ({
  ...grupo,
  /** quantas categorias tem: com alguma, não se apaga */
  categorias: _count.categories,
});

/** Os grupos de categorias de cada igreja, separados em entrada e saída */
@Injectable()
export class GruposService {
  constructor(private readonly prisma: PrismaService) {}

  async listar(churchId: string) {
    const grupos = await this.prisma.treasuryGroup.findMany({
      where: { churchId },
      select: PARA_TELA,
      orderBy: [{ type: 'asc' }, { name: 'asc' }],
    });
    return grupos.map(paraTela);
  }

  async criar(churchId: string, dto: CriarGrupoDto, actorId?: string) {
    const name = limpar(dto.name);
    await this.conferirRepetido(churchId, dto.type, name);
    const criado = await this.prisma.treasuryGroup.create({
      data: {
        churchId,
        type: dto.type,
        name,
        description: limpar(dto.description ?? '') || null,
        createdById: actorId ?? null,
        updatedById: actorId ?? null,
      },
      select: PARA_TELA,
    });
    return paraTela(criado);
  }

  async atualizar(
    churchId: string,
    id: string,
    dto: AtualizarGrupoDto,
    actorId?: string,
  ) {
    const atual = await this.exigir(churchId, id);
    if (dto.type && dto.type !== atual.type) {
      // as categorias dele ficariam num grupo do outro lado
      throw new BadRequestException(
        'O tipo do grupo não muda. Cadastre outro.',
      );
    }
    const name = dto.name === undefined ? atual.name : limpar(dto.name);
    await this.conferirRepetido(churchId, atual.type, name, id);
    const salvo = await this.prisma.treasuryGroup.update({
      where: { id },
      data: {
        name,
        ...(dto.description !== undefined
          ? { description: limpar(dto.description ?? '') || null }
          : {}),
        ...(dto.active !== undefined ? { active: dto.active } : {}),
        updatedById: actorId ?? null,
      },
      select: PARA_TELA,
    });
    return paraTela(salvo);
  }

  /** Só o vazio. O que tem categorias se desliga */
  async remover(churchId: string, id: string) {
    const { categorias } = await this.exigir(churchId, id);
    if (categorias) {
      throw new ConflictException(
        `Este grupo tem ${categorias} ${
          categorias === 1 ? 'categoria' : 'categorias'
        } e não pode ser apagado. Mude as categorias de grupo antes, ou desligue o grupo.`,
      );
    }
    await this.prisma.treasuryGroup.delete({ where: { id } });
  }

  /**
   * O CSV de grupos. O que já existe (mesmo tipo e nome, sem olhar acento nem
   * caixa) é atualizado só no que o arquivo traz; nada é apagado.
   */
  async importar(
    churchId: string,
    conteudo: string,
    gravar: boolean,
    actorId?: string,
  ) {
    let lido: ReturnType<typeof lerCsvDeGrupos>;
    try {
      lido = lerCsvDeGrupos(conteudo);
    } catch (erro) {
      if (!(erro instanceof ArquivoInvalido)) throw erro;
      throw new BadRequestException(erro.message);
    }

    const existentes = await this.listar(churchId);
    const novos: typeof lido.grupos = [];
    const mudam: { id: string; dados: Partial<(typeof novos)[number]> }[] = [];
    let iguais = 0;
    for (const grupo of lido.grupos) {
      const atual = existentes.find(
        (e) =>
          e.type === grupo.type &&
          normalizar(e.name) === normalizar(grupo.name),
      );
      if (!atual) {
        novos.push(grupo);
        continue;
      }
      const { type: _type, ...dados } = grupo;
      const mudou = (Object.keys(dados) as (keyof typeof dados)[]).some(
        (campo) => dados[campo] !== atual[campo],
      );
      if (mudou) mudam.push({ id: atual.id, dados });
      else iguais++;
    }

    if (gravar) {
      await this.prisma.$transaction([
        this.prisma.treasuryGroup.createMany({
          data: novos.map((g) => ({
            ...g,
            churchId,
            createdById: actorId ?? null,
            updatedById: actorId ?? null,
          })),
        }),
        ...mudam.map(({ id, dados }) =>
          this.prisma.treasuryGroup.update({
            where: { id },
            data: { ...dados, updatedById: actorId ?? null },
          }),
        ),
      ]);
    }
    return {
      novas: novos.map(({ type, name }) => ({ type, name })),
      gruposNovos: [],
      atualizadas: mudam.length,
      iguais,
      problemas: lido.problemas,
    };
  }

  // ----------------------------------------------------------------------

  private async conferirRepetido(
    churchId: string,
    type: FinancialEntryType,
    name: string,
    menosEste?: string,
  ) {
    const igual = (await this.listar(churchId)).find(
      (g) =>
        g.id !== menosEste &&
        g.type === type &&
        normalizar(g.name) === normalizar(name),
    );
    if (igual) {
      throw new ConflictException(
        `O grupo "${igual.name}" já existe${
          igual.active ? '' : ', e está desligado'
        }`,
      );
    }
  }

  private async exigir(churchId: string, id: string) {
    const grupo = await this.prisma.treasuryGroup.findFirst({
      where: { id, churchId },
      select: PARA_TELA,
    });
    if (!grupo) throw new NotFoundException('Grupo não encontrado');
    return paraTela(grupo);
  }
}
