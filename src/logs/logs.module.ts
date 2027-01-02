import { Module } from '@nestjs/common';
import { LogsService } from './logs.service';
import { LogsController } from './logs.controller';
import { SessoesController } from './sessoes.controller';
import { SessoesService } from './sessoes.service';
import { AlertasNoDiscordService } from './alertas-no-discord.service';

@Module({
  controllers: [LogsController, SessoesController],
  providers: [LogsService, SessoesService, AlertasNoDiscordService],
})
export class LogsModule {}
