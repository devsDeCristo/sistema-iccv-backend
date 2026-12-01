import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsArray,
  IsString,
} from 'class-validator';
import { JwtAuthGuard } from 'src/decorators/auth.guard';
import { RolesGuard } from 'src/decorators/roles.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { Role } from 'src/auth/roles';
import { SessoesService, TIPOS_DA_LINHA, TipoDaLinha } from './sessoes.service';

class EncerrarSessoesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsString({ each: true })
  ids: string[];
}

/** A palavra que o painel pede para digitar: chamada solta não derruba ninguém */
export const PALAVRA_DO_PANICO = 'ENCERRAR';

class EncerrarTodasDto {
  @Equals(PALAVRA_DO_PANICO, {
    message: `Digite ${PALAVRA_DO_PANICO} para confirmar`,
  })
  confirmacao: string;
}

@ApiTags('sessions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
// só o dev, como o registro de login: IP, aparelho e por onde cada pessoa
// andou são investigação de segurança
@Roles(Role.DEV)
@Controller('sessions')
export class SessoesController {
  constructor(private readonly sessoes: SessoesService) {}

  @ApiOperation({ summary: 'Sessões abertas, quem está online e alertas' })
  @Get()
  painel(@Req() req: any) {
    return this.sessoes.painel(req.user.sid);
  }

  @ApiOperation({ summary: 'Encerra sessões (cada uma é um aparelho)' })
  @Post('end')
  encerrar(@Body() dto: EncerrarSessoesDto, @Req() req: any) {
    return this.sessoes.encerrar([...new Set(dto.ids)], req.user);
  }

  @ApiOperation({
    summary: 'Pânico: encerra todas as sessões em uso, menos a de quem pede',
  })
  @Post('end-all')
  encerrarTodas(@Body() dto: EncerrarTodasDto, @Req() req: any) {
    return this.sessoes.encerrarTodas(req.user);
  }

  @ApiOperation({ summary: 'Encerra todas as sessões de uma pessoa' })
  @Delete('users/:userId')
  encerrarDaPessoa(@Param('userId') userId: string, @Req() req: any) {
    return this.sessoes.encerrarDaPessoa(userId, req.user);
  }

  @ApiOperation({
    summary: 'Histórico de uma sessão: aparelho, telas, ações e como terminou',
  })
  @Get(':id/history')
  historico(@Param('id') id: string) {
    return this.sessoes.historicoDaSessao(id);
  }

  @ApiOperation({
    summary: 'Linha do tempo: entradas, saídas, telas e ações (padrão 24h)',
  })
  @Get('users/:userId/timeline')
  linhaDoTempo(
    @Param('userId') userId: string,
    @Query('de') de?: string,
    @Query('ate') ate?: string,
    @Query('tipos') tipos?: string,
  ) {
    const fim = ate ? new Date(ate) : new Date();
    const inicio = de ? new Date(de) : new Date(fim.getTime() - 86_400_000);
    const pedidos = (tipos ?? TIPOS_DA_LINHA.join(','))
      .split(',')
      .filter((t): t is TipoDaLinha =>
        (TIPOS_DA_LINHA as readonly string[]).includes(t),
      );
    return this.sessoes.linhaDoTempo(userId, inicio, fim, new Set(pedidos));
  }
}
