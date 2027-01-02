import { randomUUID } from 'crypto';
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

/** A categoria com o nome do grupo, que é o que a tela e o relatório mostram */
const COM_GRUPO = {
  group: { select: { name: true } },
} satisfies Prisma.TreasuryCategoryInclude;
export type CategoriaComGrupo = TreasuryCategory & {
  group: { name: string } | null;
};

const SO_ENTRADA_DESCONTA =
  'Só categoria de entrada, menos Dízimo e Oferta, desconta de uma despesa';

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
export const contaNoResultado = (c: Pick<TreasuryCategory, 'inTotals'>) =>
  c.inTotals;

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
  async todas(churchId: string): Promise<CategoriaComGrupo[]> {
    const buscar = () =>
      this.prisma.treasuryCategory.findMany({
        where: { churchId },
        include: COM_GRUPO,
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
    await this.conferirGrupo(churchId, dto.groupId, dto.type);
    await this.conferirDesconto(churchId, dto.deductsFromId, {
      type: dto.type,
    });
    const criada = await this.prisma.treasuryCategory.create({
      data: {
        churchId,
        type: dto.type,
        name,
        ...this.textos(dto),
        ...this.marcas(dto),
        ...(dto.groupId ? { groupId: dto.groupId } : {}),
        ...(dto.deductsFromId ? { deductsFromId: dto.deductsFromId } : {}),
        createdById: actorId ?? null,
        updatedById: actorId ?? null,
      },
      include: COM_GRUPO,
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
    if (atual.system && dto.inTotals === false) {
      throw new BadRequestException('Dízimo e Oferta sempre contam nos totais');
    }
    await this.conferirGrupo(churchId, dto.groupId, atual.type);
    await this.conferirDesconto(churchId, dto.deductsFromId, atual);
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
        ...(dto.groupId !== undefined ? { groupId: dto.groupId || null } : {}),
        ...(dto.deductsFromId !== undefined
          ? { deductsFromId: dto.deductsFromId || null }
          : {}),
        updatedById: actorId ?? null,
      },
      include: COM_GRUPO,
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
    const desconta = await this.prisma.treasuryCategory.findFirst({
      where: { deductsFromId: id },
      select: { name: true },
    });
    if (desconta) {
      throw new ConflictException(
        `"${desconta.name}" desconta desta despesa. Mude lá antes de apagar.`,
      );
    }
    await this.prisma.treasuryCategory.delete({ where: { id } });
  }

  /**
   * O CSV de categorias. A que já existe (mesmo tipo e nome, sem olhar acento
   * nem caixa) é atualizada só no que o arquivo traz; nada é apagado. O grupo
   * que não existe é criado junto.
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

    const [existentes, grupos] = await Promise.all([
      this.todas(churchId),
      this.prisma.treasuryGroup.findMany({
        where: { churchId },
        select: { id: true, type: true, name: true },
      }),
    ]);
    const chave = (g: { type: FinancialEntryType; name: string }) =>
      `${g.type}:${normalizar(g.name)}`;
    const idDoGrupo = new Map(grupos.map((g) => [chave(g), g.id]));
    const gruposNovos: {
      id: string;
      type: FinancialEntryType;
      name: string;
    }[] = [];
    /** o id do grupo que o arquivo diz; o que não existe entra na fila */
    const comGrupo = ({
      linha: _linha,
      deductsFrom: _deductsFrom,
      group,
      ...c
    }: CategoriaDoCsv) => {
      if (!group) return c;
      const grupo = { id: randomUUID(), type: c.type, name: group };
      if (!idDoGrupo.has(chave(grupo))) {
        idDoGrupo.set(chave(grupo), grupo.id);
        gruposNovos.push(grupo);
      }
      return { ...c, groupId: idDoGrupo.get(chave(grupo)) };
    };

    // a despesa de onde se desconta pode estar no mesmo arquivo, e mais abaixo:
    // as novas já ganham o id aqui
    const idDaCategoria = new Map(existentes.map((c) => [chave(c), c.id]));
    for (const c of lido.categorias) {
      if (!idDaCategoria.has(chave(c)))
        idDaCategoria.set(chave(c), randomUUID());
    }
    const problemas = [...lido.problemas];

    type Dados = ReturnType<typeof comGrupo> & {
      id?: string;
      groupId?: string;
      deductsFromId?: string;
    };
    const novas: { doArquivo: CategoriaDoCsv; dados: Dados }[] = [];
    const mudam: { id: string; dados: Partial<Dados> }[] = [];
    let iguais = 0;
    for (const c of lido.categorias) {
      const sistema = doSistema(c.type, c.name);
      const atual =
        existentes.find((e) => sistema && e.system === sistema) ??
        existentes.find(
          (e) => e.type === c.type && normalizar(e.name) === normalizar(c.name),
        );
      const deductsFromId =
        c.deductsFrom &&
        idDaCategoria.get(
          chave({ type: FinancialEntryType.EXPENSE, name: c.deductsFrom }),
        );
      if (c.deductsFrom) {
        const motivo =
          c.type !== FinancialEntryType.INCOME || sistema || atual?.system
            ? SO_ENTRADA_DESCONTA
            : !deductsFromId &&
              `A despesa "${c.deductsFrom}" não existe no arquivo nem no cadastro`;
        if (motivo) {
          problemas.push({ linha: c.linha, nome: c.name, motivo });
          continue;
        }
      }
      const desconto = deductsFromId ? { deductsFromId } : {};
      if (!atual) {
        novas.push({
          doArquivo: c,
          dados: {
            id: idDaCategoria.get(chave(c)),
            ...comGrupo(c),
            ...desconto,
          },
        });
        continue;
      }
      const { type: _type, ...dados }: Partial<Dados> = {
        ...comGrupo(c),
        ...desconto,
      };
      // as de fábrica não se desligam nem saem das receitas, nem por arquivo
      if (atual.system) {
        delete dados.active;
        delete dados.inTotals;
      }
      const mudou = (Object.keys(dados) as (keyof typeof dados)[]).some(
        (campo) => dados[campo] !== atual[campo],
      );
      if (mudou) mudam.push({ id: atual.id, dados });
      else iguais++;
    }

    if (gravar) {
      await this.prisma.$transaction([
        // antes das categorias, que apontam para eles
        this.prisma.treasuryGroup.createMany({
          data: gruposNovos.map((g) => ({
            ...g,
            churchId,
            createdById: actorId ?? null,
            updatedById: actorId ?? null,
          })),
        }),
        this.prisma.treasuryCategory.createMany({
          data: novas.map(({ dados }) => ({
            ...dados,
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
      novas: novas.map(({ doArquivo: { type, name, group } }) => ({
        type,
        name,
        group,
      })),
      gruposNovos: gruposNovos.map(({ type, name }) => ({ type, name })),
      atualizadas: mudam.length,
      iguais,
      problemas: problemas.sort((a, b) => a.linha - b.linha),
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
    const campos = ['description', 'reportLine', 'color'] as const;
    return Object.fromEntries(
      campos
        .filter((campo) => dto[campo] !== undefined)
        .map((campo) => [campo, limpar(dto[campo] ?? '') || null]),
    );
  }

  private marcas(dto: AtualizarCategoriaDto) {
    const campos = ['active', 'inTotals', 'inRemittanceBase'] as const;
    return Object.fromEntries(
      campos
        .filter((campo) => dto[campo] !== undefined)
        .map((campo) => [campo, dto[campo]]),
    );
  }

  /** O grupo é desta igreja e do mesmo tipo da categoria */
  private async conferirGrupo(
    churchId: string,
    groupId: string | null | undefined,
    type: FinancialEntryType,
  ) {
    if (!groupId) return;
    const grupo = await this.prisma.treasuryGroup.findFirst({
      where: { id: groupId, churchId },
      select: { type: true, name: true },
    });
    if (!grupo) throw new BadRequestException('Grupo não encontrado');
    if (grupo.type !== type) {
      throw new BadRequestException(
        `O grupo "${grupo.name}" é de ${
          grupo.type === FinancialEntryType.INCOME ? 'entrada' : 'saída'
        }, e a categoria não`,
      );
    }
  }

  /** Oferta destinada desconta de uma despesa desta igreja */
  private async conferirDesconto(
    churchId: string,
    deductsFromId: string | null | undefined,
    categoria: Pick<TreasuryCategory, 'type'> &
      Partial<Pick<TreasuryCategory, 'system'>>,
  ) {
    if (!deductsFromId) return;
    if (categoria.type !== FinancialEntryType.INCOME || categoria.system) {
      throw new BadRequestException(SO_ENTRADA_DESCONTA);
    }
    const despesa = await this.prisma.treasuryCategory.findFirst({
      where: { id: deductsFromId, churchId, type: FinancialEntryType.EXPENSE },
      select: { id: true },
    });
    if (!despesa) throw new BadRequestException('Despesa não encontrada');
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

const paraTela = (c: CategoriaComGrupo) => ({
  id: c.id,
  type: c.type,
  name: c.name,
  description: c.description,
  groupId: c.groupId,
  /** o nome do grupo */
  group: c.group?.name ?? null,
  reportLine: c.reportLine,
  color: c.color,
  active: c.active,
  /** TITHE ou OFFERING: não se apaga nem se desliga */
  system: c.system,
  inTotals: c.inTotals,
  inRemittanceBase: c.inRemittanceBase,
  /** a despesa que esta entrada diminui no relatório */
  deductsFromId: c.deductsFromId,
});
