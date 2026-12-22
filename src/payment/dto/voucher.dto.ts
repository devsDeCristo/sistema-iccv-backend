import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class GerarVouchersDto {
  /** Percentual sobre o ingresso, ou valor fixo em reais */
  @ApiProperty({ enum: ['PERCENT', 'AMOUNT'] })
  @IsIn(['PERCENT', 'AMOUNT'])
  type: 'PERCENT' | 'AMOUNT';

  /** Pontos percentuais (até 100) ou reais, conforme `type` */
  @ApiProperty({ minimum: 0.01 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000)
  value: number;

  @ApiProperty({ minimum: 1, maximum: 100, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  quantity: number;
}

export class ResgatarVoucherDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  code: string;

  /** O ingresso (regra de inscrição) que leva o desconto */
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  roleRegistrationId: string;
}
