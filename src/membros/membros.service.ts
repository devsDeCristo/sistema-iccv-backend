import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { AtualizarFamiliaDto, CriarFamiliaDto } from './membros.dto';
import { nomeSemAcentoSql, semAcento } from 'src/utils/semAcento';
import {
  encerrarPedidoDeMembro,
  notificarRespostaDoPedido,
} from 'src/notificacoes/notificar';

const PESSOA = {
  id: true,
  fullName: true,
  cpf: true,
  cellphone: true,
  email: true,
  profilePhotoUrl: true,
} as const;

/** CPF pela metade, para a busca: o nome já identifica */
export const cpfMascarado = (cpf: string) =>
  cpf.length === 11 ? `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**` : '***';

/**
 * Como a busca de pessoas entende o texto: CPF completo, ou pelo menos dois
 * nomes (cada um com 2+ letras), todos presentes no nome completo — sem acento
 * dos dois lados, "livia" acha "Lívia". Um nome só ("Maria") traria metade do
 * cadastro do sistema — e o sistema é de todas as igrejas.
 *
 * `null`: o texto ainda não é uma busca válida.
 */
export function termosDaBusca(
  texto: string,
): { cpf: string } | { nomes: string[] } | null {
  const digitos = texto.replace(/\D/g, '');
  if (digitos.length === 11) return { cpf: digitos };

  const nomes = semAcento(texto)
    .trim()
    .split(/\s+/)
    .filter((nome) => nome.replace(/\d/g, '').length >= 2);
  return nomes.length < 2 ? null : { nomes };
}

/**
 * Membros da igreja e as famílias deles.
 *
 * Membro é o usuário com `memberChurchId` desta igreja — uma igreja por pessoa,
 * garantido por ser campo. Quem entra: o admin ou a tesouraria coloca (busca)
 * ou aceita o pedido feito na inscrição. Toda escrita confere que a pessoa ou
 * a família é **desta** igreja; a rota já passou pelo `ChurchTenantGuard`.
 */
@Injectable()
export class MembrosService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Membros (com família e o perfil de cada um nesta igreja), famílias e
   * pedidos pendentes. Sem `comPedidos` (quem só consulta), os pedidos vêm
   * vazios: aceitar ou recusar é do admin.
   */
  async listar(churchId: string, comPedidos = true) {
    const [membros, familias, pendentes] = await Promise.all([
      this.prisma.user.findMany({
        where: { memberChurchId: churchId },
        select: {
          ...PESSOA,
          memberSince: true,
          family: { select: { id: true, name: true } },
          churchRoles: { where: { churchId }, select: { role: true } },
        },
        orderBy: { fullName: 'asc' },
      }),
      this.prisma.family.findMany({
        where: { churchId },
        select: { id: true, name: true, _count: { select: { members: true } } },
        orderBy: { name: 'asc' },
      }),
      comPedidos
        ? this.prisma.user.findMany({
            where: { requestedChurchId: churchId },
            select: { ...PESSOA, createdAt: true },
            orderBy: { createdAt: 'asc' },
          })
        : [],
    ]);

    return {
      // admin (2) ou tesouraria (3) aqui; nulo é membro sem perfil
      membros: membros.map(({ churchRoles, ...m }) => ({
        ...m,
        perfil: churchRoles[0]?.role ?? null,
      })),
      familias: familias.map((f) => ({
        id: f.id,
        name: f.name,
        membros: f._count.members,
      })),
      pendentes,
    };
  }

  /**
   * Quem colocar como membro: qualquer pessoa do sistema, pelo CPF completo ou
   * por pelo menos dois nomes. Volta pouco (nome, foto, CPF pela metade) e a
   * situação: membro de qual igreja, se pediu para entrar nesta, ou a igreja
   * que escreveu em "Outra" na inscrição.
   */
  async buscar(churchId: string, busca: string) {
    const termos = termosDaBusca(busca);
    if (!termos) return [];

    const pessoas = await this.prisma.user.findMany({
      where:
        'cpf' in termos
          ? { cpf: termos.cpf }
          : { id: { in: await this.idsPeloNome(termos.nomes) } },
      select: {
        id: true,
        fullName: true,
        cpf: true,
        profilePhotoUrl: true,
        requestedChurchId: true,
        otherChurchName: true,
        memberChurch: { select: { id: true, name: true } },
      },
      orderBy: { fullName: 'asc' },
      take: 20,
    });

    return pessoas.map((p) => ({
      id: p.id,
      fullName: p.fullName,
      cpf: cpfMascarado(p.cpf),
      profilePhotoUrl: p.profilePhotoUrl,
      membroDe: p.memberChurch,
      pediuEsta: p.requestedChurchId === churchId,
      outraIgreja: p.otherChurchName,
    }));
  }

  /**
   * Quem tem todos os nomes no nome completo, sem acento. O Prisma não ignora
   * acento, daí o SQL; `strpos` em vez de `LIKE` para `%` e `_` digitados não
   * virarem curinga.
   *
   * ponytail: varre a tabela de usuários a cada busca; com muitos milhares,
   * um índice de trigramas sobre o nome sem acento.
   */
  private async idsPeloNome(nomes: string[]) {
    const todos = Prisma.join(
      nomes.map((nome) => Prisma.sql`strpos(${nomeSemAcentoSql}, ${nome}) > 0`),
      ' AND ',
    );
    const linhas = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "users" WHERE ${todos} ORDER BY "fullName" LIMIT 20`;
    return linhas.map((linha) => linha.id);
  }

  /** Coloca como membro. Quem já é membro de outra igreja não entra. */
  async adicionar(churchId: string, userId: string, actorId?: string) {
    const pessoa = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        memberChurchId: true,
        memberChurch: { select: { name: true } },
      },
    });
    if (!pessoa) throw new NotFoundException('Pessoa não encontrada');
    if (pessoa.memberChurchId === churchId) {
      throw new ConflictException('Esta pessoa já é membro desta igreja');
    }
    if (pessoa.memberChurchId) {
      throw new ConflictException(
        `Esta pessoa é membro de ${pessoa.memberChurch?.name}. Quem administra lá precisa tirá-la antes.`,
      );
    }
    await this.tornarMembro(churchId, userId, actorId);
  }

  /** Aceita o pedido feito na inscrição */
  async aceitar(churchId: string, userId: string, actorId?: string) {
    const pessoa = await this.exigirPedido(churchId, userId);
    if (pessoa.memberChurchId) {
      throw new ConflictException('Esta pessoa já é membro de uma igreja');
    }
    await this.tornarMembro(churchId, userId, actorId);
  }

  async recusar(churchId: string, userId: string, actorId?: string) {
    await this.exigirPedido(churchId, userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: { requestedChurchId: null },
    });
    await encerrarPedidoDeMembro(this.prisma, userId);
    await notificarRespostaDoPedido(
      this.prisma,
      userId,
      churchId,
      false,
      actorId,
    );
  }

  /**
   * Deixa de ser membro: sai da família e perde o valor do dízimo combinado
   * aqui (os lançamentos dele continuam no livro-caixa).
   */
  async remover(churchId: string, userId: string) {
    const membro = await this.exigirMembro(churchId, userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        memberChurchId: null,
        memberSince: null,
        familyId: null,
        titheAmount: null,
      },
    });
    await this.apagarSeVazia(membro.familyId);
  }

  // ---- famílias --------------------------------------------------------------

  async criarFamilia(churchId: string, dto: CriarFamiliaDto, actorId?: string) {
    const anteriores = await this.exigirMembros(churchId, dto.userIds);
    const familia = await this.prisma.family.create({
      data: {
        churchId,
        name: dto.nome.trim(),
        createdById: actorId ?? null,
        updatedById: actorId ?? null,
      },
    });
    await this.prisma.user.updateMany({
      where: { id: { in: dto.userIds } },
      data: { familyId: familia.id },
    });
    await this.apagarVazias(anteriores);
    return familia;
  }

  async atualizarFamilia(
    churchId: string,
    id: string,
    dto: AtualizarFamiliaDto,
    actorId?: string,
  ) {
    await this.exigirFamilia(churchId, id);

    if (dto.adicionar?.length) {
      const anteriores = await this.exigirMembros(churchId, dto.adicionar);
      await this.prisma.user.updateMany({
        where: { id: { in: dto.adicionar } },
        data: { familyId: id },
      });
      await this.apagarVazias(anteriores.filter((f) => f !== id));
    }

    return this.prisma.family.update({
      where: { id },
      data: {
        ...(dto.nome ? { name: dto.nome.trim() } : {}),
        updatedById: actorId ?? null,
      },
    });
  }

  /** Desfaz a família: as pessoas continuam membros, sem família */
  async desfazerFamilia(churchId: string, id: string) {
    await this.exigirFamilia(churchId, id);
    await this.prisma.user.updateMany({
      where: { familyId: id },
      data: { familyId: null },
    });
    await this.prisma.family.delete({ where: { id } });
  }

  async tirarDaFamilia(churchId: string, userId: string) {
    const membro = await this.exigirMembro(churchId, userId);
    if (!membro.familyId) return;
    await this.prisma.user.update({
      where: { id: userId },
      data: { familyId: null },
    });
    await this.apagarSeVazia(membro.familyId);
  }

  // ----------------------------------------------------------------------------

  /**
   * Só grava se a pessoa ainda não é membro de ninguém, na mesma instrução:
   * duas igrejas colocando a mesma pessoa ao mesmo tempo não sobrescrevem uma
   * à outra — a segunda recebe o conflito.
   */
  /**
   * Atômico: só entra quem não é membro de nenhuma igreja (409 se já é).
   *
   * É por aqui que todo caminho atende o pedido da inscrição — aceitar, a
   * busca e a planilha de dízimos —, então é aqui que a pessoa fica sabendo e
   * o pedido sai do sininho dos admins. Pedido para outra igreja só some.
   */
  async tornarMembro(churchId: string, userId: string, actorId?: string) {
    const antes = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { requestedChurchId: true },
    });
    const { count } = await this.prisma.user.updateMany({
      where: { id: userId, memberChurchId: null },
      // o pedido, se havia, está atendido; "Outra" deixa de valer
      data: {
        memberChurchId: churchId,
        memberSince: new Date(),
        requestedChurchId: null,
        otherChurchName: null,
      },
    });
    if (!count) {
      throw new ConflictException('Esta pessoa já é membro de uma igreja');
    }
    if (!antes?.requestedChurchId) return;
    await encerrarPedidoDeMembro(this.prisma, userId);
    if (antes.requestedChurchId === churchId) {
      await notificarRespostaDoPedido(
        this.prisma,
        userId,
        churchId,
        true,
        actorId,
      );
    }
  }

  private async exigirMembro(churchId: string, userId: string) {
    const membro = await this.prisma.user.findFirst({
      where: { id: userId, memberChurchId: churchId },
      select: { id: true, familyId: true },
    });
    if (!membro) throw new NotFoundException('Membro não encontrado');
    return membro;
  }

  /** Todos precisam ser membros desta igreja. Devolve as famílias de onde saem. */
  private async exigirMembros(churchId: string, userIds: string[]) {
    const membros = await this.prisma.user.findMany({
      where: { id: { in: userIds }, memberChurchId: churchId },
      select: { familyId: true },
    });
    if (membros.length !== new Set(userIds).size) {
      throw new BadRequestException(
        'Só membros desta igreja entram na família',
      );
    }
    return [
      ...new Set(membros.map((m) => m.familyId).filter(Boolean)),
    ] as string[];
  }

  private async exigirPedido(churchId: string, userId: string) {
    const pessoa = await this.prisma.user.findFirst({
      where: { id: userId, requestedChurchId: churchId },
      select: { memberChurchId: true },
    });
    if (!pessoa) throw new NotFoundException('Pedido não encontrado');
    return pessoa;
  }

  private async exigirFamilia(churchId: string, id: string) {
    const familia = await this.prisma.family.findFirst({
      where: { id, churchId },
      select: { id: true },
    });
    if (!familia) throw new NotFoundException('Família não encontrada');
    return familia;
  }

  /** Família que ficou sem ninguém não tem por que continuar na lista */
  private async apagarSeVazia(familyId: string | null) {
    if (!familyId) return;
    const restantes = await this.prisma.user.count({ where: { familyId } });
    if (!restantes) {
      await this.prisma.family.delete({ where: { id: familyId } });
    }
  }

  private async apagarVazias(familyIds: string[]) {
    for (const id of familyIds) await this.apagarSeVazia(id);
  }
}
