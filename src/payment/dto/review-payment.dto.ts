import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/** A conferência do comprovante do Pix estático pela tesouraria */
export class ReviewPaymentDto {
  @ApiProperty({
    example: true,
    description:
      'Aprovado tira o "ação necessária"; recusado cancela o pagamento e desfaz a inscrição dele.',
  })
  @IsBoolean()
  approved: boolean;
}
