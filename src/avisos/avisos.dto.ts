import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';

export class MarcarAvisoVistoDto {
  @ApiProperty({ example: 'cara-nova' })
  @Matches(/^[a-z0-9-]{1,60}$/, { message: 'Aviso inválido' })
  aviso: string;
}
