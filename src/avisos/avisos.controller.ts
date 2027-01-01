import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/decorators/auth.guard';
import { MarcarAvisoVistoDto } from './avisos.dto';
import { AvisosService } from './avisos.service';

/** Qualquer pessoa logada, sempre sobre ela mesma */
@ApiTags('avisos')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('avisos')
export class AvisosController {
  constructor(private readonly service: AvisosService) {}

  @ApiOperation({ summary: 'Os avisos que quem está logado já viu' })
  @Get('status')
  status(@Req() req: any) {
    return this.service.status(req.user.userId);
  }

  @ApiOperation({ summary: 'Marca um aviso como visto' })
  @Post('vistos')
  @HttpCode(204)
  async marcarVisto(@Req() req: any, @Body() dto: MarcarAvisoVistoDto) {
    await this.service.marcarVisto(req.user.userId, dto.aviso);
  }
}
