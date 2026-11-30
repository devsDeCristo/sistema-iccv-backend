import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { origensPermitidas } from 'src/common/origens';
import { PrismaService } from 'src/prisma/prisma.service';
import { Role } from './roles';
import { conferirSessao, foiEncerrada, paginaValida } from './sessoes';
import {
  SALA_DO_MONITOR,
  avisarMonitor,
  definirPresenca,
  salaDaSessao,
} from './presenca';

/** O mesmo IP que o Express lê com `trust proxy` 1: o último da lista */
const ipDo = (client: Socket) =>
  String(client.handshake.headers?.['x-forwarded-for'] ?? '')
    .split(',')
    .pop()
    ?.trim() || client.handshake.address;

/**
 * Presença das abas logadas (ver `presenca.ts`). A conexão só entra com token
 * de sessão aberta (`conferirSessao`); a aba avisa a tela em que está
 * (`pagina`); a tela do painel entra na sala do monitor (`monitor:entrar`,
 * só o dev) e recebe `sessoes:mudou`.
 */
@WebSocketGateway({
  namespace: '/presenca',
  cors: { origin: origensPermitidas() },
})
export class PresencaGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(PresencaGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit(namespace: Namespace) {
    definirPresenca(namespace);
  }

  /**
   * A conferência do token é assíncrona, e o cliente manda mensagem assim
   * que conecta: sem esperar por ela, o `monitor:entrar` chegava antes e era
   * recusado. Cada mensagem espera a conexão da aba ficar pronta.
   */
  private readonly prontas = new WeakMap<Socket, Promise<void>>();

  handleConnection(client: Socket) {
    const pronta = this.autenticar(client);
    this.prontas.set(client, pronta);
    return pronta;
  }

  private async autenticar(client: Socket) {
    try {
      const token = client.handshake.auth?.token;
      const secret = process.env.JWT_SECRET;
      if (!token || !secret) throw new Error('sem token');
      const payload = this.jwtService.verify(token, { secret });
      if (!payload?.sid) throw new Error('token sem sessão');
      const ip = ipDo(client);
      const userAgent = client.handshake.headers?.['user-agent'] ?? null;
      await conferirSessao(this.prisma, payload.sid, payload.sub, {
        ip,
        userAgent,
      });
      const agora = Date.now();
      client.data = {
        sid: payload.sid,
        userId: payload.sub,
        ip,
        userAgent: userAgent?.slice(0, 255) ?? null,
        conectadoEm: agora,
        pagina: paginaValida(client.handshake.auth?.pagina),
        paginaDesde: agora,
      };
      await client.join(salaDaSessao(payload.sid));
      // encerrada entre a conferência e a entrada na sala: o derrubarAbas
      // não achou esta aba lá, então ela cai aqui
      if (foiEncerrada(payload.sid)) throw new Error('sessão encerrada');
      // o socket não sobrevive ao token: no fim das 24h, cai sozinho
      const fim = setTimeout(
        () => client.disconnect(true),
        Math.max(0, payload.exp * 1000 - Date.now()),
      );
      client.once('disconnect', () => clearTimeout(fim));
      avisarMonitor();
    } catch {
      // sessão encerrada ou token inválido: a aba avisa o front, que confere
      // a sessão pela API e cai no login se for o caso
      client.emit('sessao:recusada');
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    if (client.data?.sid) avisarMonitor();
  }

  @SubscribeMessage('pagina')
  async pagina(@ConnectedSocket() client: Socket, @MessageBody() caminho: string) {
    await this.prontas.get(client);
    if (!client.data?.sid) return;
    const pagina = paginaValida(caminho);
    if (!pagina || pagina === client.data.pagina) return;
    client.data.pagina = pagina;
    client.data.paginaDesde = Date.now();
    avisarMonitor();
  }

  /** A tela do painel de sessões: só o dev, como a rota REST */
  @SubscribeMessage('monitor:entrar')
  async monitor(@ConnectedSocket() client: Socket) {
    await this.prontas.get(client);
    if (!client.data?.userId) return { ok: false };
    const pessoa = await this.prisma.user.findUnique({
      where: { id: client.data.userId },
      select: { role: true },
    });
    if (pessoa?.role !== Role.DEV) return { ok: false };
    await client.join(SALA_DO_MONITOR);
    return { ok: true };
  }
}
