import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  FinancialCategory,
  FinancialEntryType,
  Prisma,
  TreasuryCategory,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  CategoriaDoCsv,
  doSistema,
  lerCsvDeCategorias,
  normalizar,
} from './categorias-csv';
import { AtualizarCategoriaDto, CriarCategoriaDto } from './dto/tesouraria.dto';
import { ArquivoInvalido, limpar } from './extrato/tipos';

/**
 * As duas que vêm de fábrica. O sistema precisa delas: é pelo dízimo que se
 * acha o dizimista e se soma o ano dele. Dá para mudar nome, descrição e cor,
 * e não para apagar.
 */
const DE_FABRICA = [
  {
    type: FinancialEntryType.INCOME,
    system: FinancialCategory.TITHE,
    name: 'Dízimo',
    color: '#D9D2E9',
    inRemittanceBase: true,
  },
  {
    type: FinancialEntryType.INCOME,
    system: FinancialCategory.OFFERING,
    name: 'Oferta',
    color: '#C9DAF8',
    inRemittanceBase: true,
  },
];

/** O dízimo e a oferta se conhecem pelo enum, e não por `categoryId` */
export const DO_SISTEMA: FinancialCategory[] = DE_FABRICA.map((c) => c.system);

/** Ninguém disse ainda o que é */
export const SEM_CATEGORIA: Prisma.FinancialEntryWhereInput = {
  categoryId: null,
  category: { notIn: DO_SISTEMA },
};

/** Como a categoria fica gravada no lançamento */
export const gravarCategoria = (
  categoria: Pick<TreasuryCategory, 'id' | 'system'> | null,
  tipo: FinancialEntryType,
) => ({
  category:
    categoria?.system ??
    (tipo === FinancialEntryType.INCOME
      ? FinancialCategory.OTHER_INCOME
      : FinancialCategory.OTHER_EXPENSE),
  categoryId: categoria && !categoria.system ? categoria.id : null,
});

/** O filtro dos lançamentos desta categoria */
export const daCategoria = (
  categoria: Pick<TreasuryCategory, 'id' | 'system'>,
): Prisma.FinancialEntryWhereInput =>
  categoria.system
    ? { category: categoria.system, categoryId: null }
    : { categoryId: categoria.id };

/** É receita ou despesa da administração? Transferência e dinheiro alheio não */
export const contaNoResultado = (
  c: Pick<TreasuryCategory, 'inTotals' | 'administrative'>,
) => c.inTotals && c.administrative;

/**
 * O contrário de `daCategoria` para várias. Não é um `NOT`: no SQL, `NOT
 * (categoryId = x)` é nulo quando não há categoria, e o dízimo, a oferta e o
 * sem categoria sumiriam dos totais.
 */
export const menosAsCategorias = (
  categorias: Pick<TreasuryCategory, 'id' | 'system'>[],
): Prisma.FinancialEntryWhereInput => {
  const doSistema = categorias
    .map((c) => c.system)
    .filter((s): s is FinancialCategory => !!s);
  const daIgreja = categorias.filter((c) => !c.system).map((c) => c.id);
  return {
    OR: [
      { categoryId: { notIn: daIgreja } },
      { categoryId: null, category: { notIn: doSistema } },
    ],
  };
};

/** O plano de contas de cada igreja */
@Injectable()
export class CategoriasService {
  constructor(private readonly prisma: PrismaService) {}

  /** As da igreja, com as de fábrica criadas na primeira vez */
  async todas(churchId: string): Promise<TreasuryCategory[]> {
    const buscar = () =>
      this.prisma.treasuryCategory.findMany({
        where: { churchId },
        orderBy: [{ type: 'asc' }, { name: 'asc' }],
      });
    const categorias = await buscar();
    const faltam = DE_FABRICA.filter(
      (f) => !categorias.some((c) => c.system === f.system),
    );
    if (!faltam.length) return categorias;
    await this.prisma.treasuryCategory.createMany({
      data: faltam.map((f) => ({ ...f, churchId })),
      // duas telas abrindo juntas criam uma vez só
      skipDuplicates: true,
    });
    return buscar();
  }

  async listar(churchId: string) {
    const [categorias, usos] = await Promise.all([
      this.todas(churchId),
      this.prisma.financialEntry.groupBy({
        by: ['category', 'categoryId'],
        where: { churchId },
        _count: { _all: true },
      }),
    ]);
    const usosDe = (c: TreasuryCategory) =>
      usos
        .filter((u) =>
          c.system
            ? u.category === c.system && !u.categoryId
            : u.categoryId === c.id,
        )
        .reduce((total, u) => total + u._count._all, 0);
    return categorias.map((c) => ({ ...paraTela(c), usos: usosDe(c) }));
  }

  async criar(churchId: string, dto: CriarCategoriaDto, actorId?: string) {
    const name = limpar(dto.name);
    await this.conferirRepetida(churchId, dto.type, name);
    const criada = await this.prisma.treasuryCategory.create({
      data: {
        churchId,
        type: dto.type,
        name,
        ...this.textos(dto),
        ...this.marcas(dto),
        createdById: actorId ?? null,
        updatedById: actorId ?? null,
      },
    });
    return { ...paraTela(criada), usos: 0 };
  }

  async atualizar(
    churchId: string,
    id: string,
    dto: AtualizarCategoriaDto,
    actorId?: string,
  ) {
    const atual = await this.exigir(churchId, id);
    if (dto.type && dto.type !== atual.type) {
      // os lançamentos dela virariam entrada com categoria de saída
      throw new BadRequestException(
        'O tipo da categoria não muda. Cadastre outra.',
      );
    }
    if (atual.system && dto.active === false) {
      throw new BadRequestException(
        'Dízimo e Oferta são do sistema e não se desligam',
      );
    }
    const name = dto.name === undefined ? atual.name : limpar(dto.name);
    if (normalizar(name) !== normalizar(atual.name)) {
      await this.conferirRepetida(churchId, atual.type, name, id);
    }
    const salva = await this.prisma.treasuryCategory.update({
      where: { id },
      data: {
        name,
        ...this.textos(dto),
        ...this.marcas(dto),
        updatedById: actorId ?? null,
      },
    });
    return paraTela(salva);
  }

  /** Só a que nenhum lançamento usa. A usada se desliga */
  async remover(churchId: string, id: string) {
    const categoria = await this.exigir(churchId, id);
    if (categoria.system) {
      throw new BadRequestException(
        'Dízimo e Oferta são do sistema e não se apagam',
      );
    }
    const usos = await this.prisma.financialEntry.count({
      where: { categoryId: id },
    });
    if (usos) {
      throw new ConflictException(
        `Esta categoria tem ${usos} ${
          usos === 1 ? 'lançamento' : 'lançamentos'
        } e não pode ser apagada. Desligue a categoria.`,
      );
    }
    await this.prisma.treasuryCategory.delete({ where: { id } });
  }

  /**
   * O CSV de categorias. A que já existe (mesmo tipo e nome, sem olhar acento
   * nem caixa) é atualizada só no que o arquivo traz; nada é apagado.
   */
  async importar(
    churchId: string,
    conteudo: string,
    gravar: boolean,
    actorId?: string,
  ) {
    let lido: ReturnType<typeof lerCsvDeCategorias>;
    try {
      lido = lerCsvDeCategorias(conteudo);
    } catch (erro) {
      if (!(erro instanceof ArquivoInvalido)) throw erro;
      throw new BadRequestException(erro.message);
    }

    const existentes = await this.todas(churchId);
    const novas: CategoriaDoCsv[] = [];
    const mudam: { id: string; dados: Partial<CategoriaDoCsv> }[] = [];
    let iguais = 0;
    for (const c of lido.categorias) {
      const sistema = doSistema(c.type, c.name);
      const atual =
        existentes.find((e) => sistema && e.system === sistema) ??
        existentes.find(
          (e) => e.type === c.type && normalizar(e.name) === normalizar(c.name),
        );
      if (!atual) {
        novas.push(c);
        continue;
      }
      const { linha: _linha, type: _type, ...dados } = c;
      // as de fábrica não se desligam, nem por arquivo
      if (atual.system) delete dados.active;
      const mudou = (Object.keys(dados) as (keyof typeof dados)[]).some(
        (campo) => dados[campo] !== atual[campo],
      );
      if (mudou) mudam.push({ id: atual.id, dados });
      else iguais++;
    }

    if (gravar) {
      await this.prisma.$transaction([
        this.prisma.treasuryCategory.createMany({
          data: novas.map(({ linha: _linha, ...c }) => ({
            ...c,
            churchId,
            createdById: actorId ?? null,
            updatedById: actorId ?? null,
          })),
        }),
        ...mudam.map(({ id, dados }) =>
          this.prisma.treasuryCategory.update({
            where: { id },
            data: { ...dados, updatedById: actorId ?? null },
          }),
        ),
      ]);
    }
    return {
      novas: novas.map(({ type, name, group }) => ({ type, name, group })),
      atualizadas: mudam.length,
      iguais,
      problemas: lido.problemas,
    };
  }

  /** A categoria para um lançamento deste tipo; 400 quando não serve */
  async paraLancamento(
    churchId: string,
    id: string | null | undefined,
    tipo: FinancialEntryType,
  ): Promise<TreasuryCategory | null> {
    if (!id) return null;
    const categoria = await this.prisma.treasuryCategory.findFirst({
      where: { id, churchId },
    });
    if (!categoria) throw new BadRequestException('Categoria não encontrada');
    if (categoria.type !== tipo) {
      throw new BadRequestException(
        tipo === FinancialEntryType.INCOME
          ? `"${categoria.name}" é de saída, e o lançamento é uma entrada`
          : `"${categoria.name}" é de entrada, e o lançamento é uma saída`,
      );
    }
    return categoria;
  }

  // ----------------------------------------------------------------------

  /** Texto em branco tira; ausente não mexe */
  private textos(dto: Partial<CriarCategoriaDto>) {
    const campos = ['description', 'group', 'reportLine', 'color'] as const;
    return Object.fromEntries(
      campos
        .filter((campo) => dto[campo] !== undefined)
        .map((campo) => [campo, limpar(dto[campo] ?? '') || null]),
    );
  }

  private marcas(dto: AtualizarCategoriaDto) {
    const campos = [
      'active',
      'inTotals',
      'administrative',
      'inRemittanceBase',
    ] as const;
    return Object.fromEntries(
      campos
        .filter((campo) => dto[campo] !== undefined)
        .map((campo) => [campo, dto[campo]]),
    );
  }

  private async conferirRepetida(
    churchId: string,
    type: FinancialEntryType,
    name: string,
    menosEsta?: string,
  ) {
    const igual = (await this.todas(churchId)).find(
      (c) =>
        c.id !== menosEsta &&
        c.type === type &&
        normalizar(c.name) === normalizar(name),
    );
    if (igual) {
      throw new ConflictException(
        `A categoria "${igual.name}" já existe${
          igual.active ? '' : ', e está desligada'
        }`,
      );
    }
  }

  private async exigir(churchId: string, id: string) {
    const categoria = await this.prisma.treasuryCategory.findFirst({
      where: { id, churchId },
    });
    if (!categoria) throw new NotFoundException('Categoria não encontrada');
    return categoria;
  }
}

const paraTela = (c: TreasuryCategory) => ({
  id: c.id,
  type: c.type,
  name: c.name,
  description: c.description,
  group: c.group,
  reportLine: c.reportLine,
  color: c.color,
  active: c.active,
  /** TITHE ou OFFERING: não se apaga nem se desliga */
  system: c.system,
  inTotals: c.inTotals,
  administrative: c.administrative,
  inRemittanceBase: c.inRemittanceBase,
});
