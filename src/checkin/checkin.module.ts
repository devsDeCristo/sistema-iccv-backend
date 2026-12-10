import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { segredoDoJwt } from 'src/auth/segredo-do-jwt';
import { CheckinService } from './checkin.service';
import { CheckinController } from './checkin.controller';
import { CheckinGateway } from './checkin.gateway';

@Module({
  // o gateway valida o token do handshake por conta própria: o guard HTTP não
  // roda em conexões WebSocket
  imports: [
    JwtModule.registerAsync({
      useFactory: () => ({ secret: segredoDoJwt() }),
    }),
  ],
  controllers: [CheckinController],
  providers: [CheckinService, CheckinGateway],
})
export class CheckinModule {}
