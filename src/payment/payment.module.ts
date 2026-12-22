import { Module } from '@nestjs/common';
import { PaymentService } from './payment.service';
import { VoucherService } from './voucher.service';
import { PaymentController } from './payment.controller';
import { PrismaService } from 'src/prisma/prisma.service';
import { GatewaysModule } from 'src/gateways/gateways.module';
import { CronModule } from 'src/cron/cron.module';
import { EventModule } from 'src/event/event.module';

@Module({
  imports: [GatewaysModule, CronModule, EventModule],
  controllers: [PaymentController],
  providers: [PaymentService, VoucherService, PrismaService],
  exports: [PaymentService],
})
export class PaymentModule {}
