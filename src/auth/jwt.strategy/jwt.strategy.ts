import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from 'src/prisma/prisma.service';
import { conferirSessao } from '../sessoes';
import { segredoDoJwt } from '../segredo-do-jwt';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: segredoDoJwt(),
      passReqToCallback: true,
    });
  }

  async validate(req: any, payload: any) {
    // token sem sessão é de antes do controle de sessões: não há como
    // encerrá-lo nem saber de onde veio, então não vale — a pessoa entra de novo
    if (!payload?.sid) {
      throw new UnauthorizedException({
        message: 'Sua sessão foi encerrada. Entre novamente.',
        code: 'SESSAO_ENCERRADA',
      });
    }
    await conferirSessao(this.prisma, payload.sid, payload.sub, {
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
      pagina: req.headers?.['x-pagina'],
      inativo: req.headers?.['x-inativo'],
    });

    // `role` é só uma pista vinda do token (pode estar defasada por até 24h — o
    // vínculo pode ter mudado depois do login). A autorização de verdade lê o
    // banco: o perfil no RolesGuard e as igrejas em `src/auth/tenant.ts`.
    // Nenhum recorte de igreja deve ser decidido a partir daqui.
    return {
      userId: payload.sub,
      username: payload.username,
      role: payload.role,
      sid: payload.sid,
    };
  }
}
