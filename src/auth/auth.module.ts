import { Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { UserModule } from 'src/user/user.module';
import { JwtStrategy } from './jwt.strategy/jwt.strategy';
import { GoogleService } from './google.service';
import { PresencaGateway } from './presenca.gateway';
import { segredoDoJwt } from './segredo-do-jwt';
import { MailModule } from 'src/mail/mail.module';

@Module({
  imports: [
    UserModule,
    MailModule,
    PassportModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: segredoDoJwt(),
        signOptions: { expiresIn: '24h' },
      }),
    }),
  ],
  providers: [AuthService, GoogleService, JwtStrategy, PresencaGateway],
  exports: [AuthService, GoogleService],
})
export class AuthModule {}
