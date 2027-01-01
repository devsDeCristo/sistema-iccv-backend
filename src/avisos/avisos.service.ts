import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Os avisos do sistema (o modal depois do login) moram no front; aqui fica só
 * quem já viu qual, para cada um aparecer uma vez por pessoa.
 */
@Injectable()
export class AvisosService {
  constructor(private readonly prisma: PrismaService) {}

  /** A data da conta vai junto: aviso mais antigo que ela não aparece */
  async status(userId: string) {
    const { createdAt, announcementViews } =
      await this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          createdAt: true,
          announcementViews: { select: { announcement: true } },
        },
      });

    return {
      contaCriadaEm: createdAt,
      vistos: announcementViews.map((visto) => visto.announcement),
    };
  }

  /** Marcar de novo (duas abas abertas) não duplica nem dá erro */
  async marcarVisto(userId: string, aviso: string) {
    await this.prisma.announcementView.createMany({
      data: [{ userId, announcement: aviso }],
      skipDuplicates: true,
    });
  }
}
