import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { CronService } from './cron.service';
import { GatewaysModule } from 'src/gateways/gateways.module';
import { EventModule } from 'src/event/event.module';

@Module({
  imports: [ScheduleModule.forRoot(), GatewaysModule, EventModule],
  providers: [CronService],
  // a reconciliação também é disparada pelo painel, pela rota de pagamentos
  exports: [CronService],
})
export class CronModule {}
