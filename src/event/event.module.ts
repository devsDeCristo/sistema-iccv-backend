import { Module } from '@nestjs/common';
import { EventService } from './event.service';
import { EventController } from './event.controller';
import { TesoureirosController } from './tesoureiros.controller';
import { EventoPublicoController } from './evento-publico.controller';
import { GatewaysModule } from 'src/gateways/gateways.module';
import { MailModule } from 'src/mail/mail.module';

@Module({
  imports: [MailModule, GatewaysModule],
  controllers: [
    EventController,
    TesoureirosController,
    EventoPublicoController,
  ],
  providers: [EventService],
  exports: [EventService],
})
export class EventModule {}
