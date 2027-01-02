import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  BankAccountKind,
  FinancialCategory,
  FinancialEntrySource,
  FinancialEntryType,
  FinancialMethod,
  TreasuryAccount,
} from '@prisma/client';

/** Dia sem hora, como o campo de data manda: "2026-10-03" */
const DIA = /^\d{4}-\d{2}-\d{2}$/;
const MENSAGEM_DIA = 'Data no formato AAAA-MM-DD';
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

/** O valor do dízimo do membro. Ver `User.titheAmount` */
export class ValorDoDizimoDto {
  /** `null` tira o valor: todo Pix do membro volta a ser dízimo */
  @ApiProperty({ nullable: true, example: 150 })
  @ValidateIf((o) => o.titheAmount !== null)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Valor com no máximo dois decimais' },
  )
  @Min(0.01, { message: 'O valor do dízimo precisa ser maior que zero' })
  @Max(9_999_999_999.99)
  titheAmount: number | null;
}

export class ListTithersQuery {
  @ApiPropertyOptional({ description: 'Ano dos totais. Padrão: o atual' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  ano?: number;
}

export class CreateEntryDto {
  @ApiProperty({ enum: FinancialEntryType })
  @IsEnum(FinancialEntryType)
  type: FinancialEntryType;

  @ApiProperty({ enum: FinancialCategory })
  @IsEnum(FinancialCategory)
  category: FinancialCategory;

  @ApiProperty({ description: 'Em reais, sempre positivo', example: 150.5 })
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Valor com no máximo dois decimais' },
  )
  @Min(0.01, { message: 'O valor precisa ser maior que zero' })
  @Max(9_999_999_999.99)
  amount: number;

  @ApiProperty({ example: '2026-10-03' })
  @Matches(DIA, { message: MENSAGEM_DIA })
  date: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'Descreva o lançamento' })
  @MaxLength(200)
  description: string;

  @ApiPropertyOptional({ enum: FinancialMethod, nullable: true })
  @ValidateIf((o) => o.method !== undefined && o.method !== null)
  @IsEnum(FinancialMethod)
  method?: FinancialMethod | null;

  /** O dizimista (ou quem contribuiu). Precisa ser membro desta igreja. */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((o) => o.userId !== undefined && o.userId !== null)
  @IsUUID()
  userId?: string | null;

  /**
   * Hora em Brasília. Nula quando não se sabe. Num lançamento do banco só
   * entra se o banco não mandou a dele.
   */
  @ApiPropertyOptional({ nullable: true, example: '17:57' })
  @ValidateIf((o) => o.time !== undefined && o.time !== null)
  @Matches(HORA, { message: 'Hora no formato HH:MM' })
  time?: string | null;

  /** Em qual conta o dinheiro está. Ver `BankAccount` */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((o) => o.bankAccountId !== undefined && o.bankAccountId !== null)
  @IsUUID()
  bankAccountId?: string | null;
}

export class UpdateEntryDto extends PartialType(CreateEntryDto) {}

export class ListEntriesQuery {
  @ApiPropertyOptional({ description: 'Primeiro dia. Padrão: dia 1 do mês' })
  @IsOptional()
  @Matches(DIA, { message: MENSAGEM_DIA })
  de?: string;

  @ApiPropertyOptional({ description: 'Último dia. Padrão: hoje' })
  @IsOptional()
  @Matches(DIA, { message: MENSAGEM_DIA })
  ate?: string;

  @ApiPropertyOptional({ enum: FinancialEntryType })
  @IsOptional()
  @IsEnum(FinancialEntryType)
  type?: FinancialEntryType;

  @ApiPropertyOptional({ enum: FinancialCategory })
  @IsOptional()
  @IsEnum(FinancialCategory)
  category?: FinancialCategory;

  @ApiPropertyOptional({ enum: FinancialEntrySource })
  @IsOptional()
  @IsEnum(FinancialEntrySource)
  source?: FinancialEntrySource;

  @ApiPropertyOptional({ description: 'Descrição, pagador ou dizimista' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  busca?: string;

  @ApiPropertyOptional({ enum: ['conciliado', 'pendente'] })
  @IsOptional()
  @IsIn(['conciliado', 'pendente'])
  conciliacao?: 'conciliado' | 'pendente';

  @ApiPropertyOptional({ description: 'Só os lançamentos desta conta' })
  @IsOptional()
  @IsUUID()
  contaId?: string;

  @ApiPropertyOptional({
    enum: ['hora', 'dizimo'],
    description: 'Sem hora, ou dízimo sugerido esperando confirmação',
  })
  @IsOptional()
  @IsIn(['hora', 'dizimo'])
  pendencia?: 'hora' | 'dizimo';
}

/** Os lançamentos cuja sugestão de dízimo a pessoa confirmou */
export class ConfirmarDizimosDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsUUID(undefined, { each: true })
  ids: string[];
}

// ---- contas -----------------------------------------------------------------

export class CriarContaDto {
  @ApiProperty({ example: 'Cora' })
  @IsString()
  @IsNotEmpty({ message: 'Dê um nome à conta' })
  @MaxLength(80)
  name: string;

  @ApiProperty({ enum: BankAccountKind })
  @IsEnum(BankAccountKind)
  kind: BankAccountKind;

  /** Código do banco: é por ele e pelo número que o OFX acha a conta */
  @ApiPropertyOptional({ nullable: true, example: '403' })
  @ValidateIf((o) => o.bankCode !== undefined && o.bankCode !== null)
  @Matches(/^\d{1,4}$/, { message: 'O código do banco tem até 4 números' })
  bankCode?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((o) => o.branch !== undefined && o.branch !== null)
  @IsString()
  @MaxLength(20)
  branch?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((o) => o.number !== undefined && o.number !== null)
  @IsString()
  @MaxLength(40)
  number?: string | null;

  @ApiProperty({ enum: TreasuryAccount })
  @IsEnum(TreasuryAccount)
  treasury: TreasuryAccount;

  @ApiProperty({
    description: 'Saldo no fim do dia `openingDate`; pode ser negativo',
  })
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'Valor com no máximo dois decimais' },
  )
  @Min(-9_999_999_999.99)
  @Max(9_999_999_999.99)
  openingBalance: number;

  @ApiProperty({ example: '2026-12-31' })
  @Matches(DIA, { message: MENSAGEM_DIA })
  openingDate: string;
}

export class AtualizarContaDto extends PartialType(CriarContaDto) {
  @ApiPropertyOptional({ description: 'Desligada some das escolhas' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

// ---- extrato por arquivo ----------------------------------------------------

export class ArquivoDeExtratoDto {
  @ApiProperty({ example: 'extrato.ofx' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  nome: string;

  /** O texto do arquivo. Um mês do Cora tem uns 50 KB */
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'O arquivo está vazio' })
  @MaxLength(5_000_000, { message: 'O arquivo é grande demais' })
  conteudo: string;

  /** O CSV não diz de qual conta é. No OFX é ignorado: o arquivo diz */
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  contaId?: string;
}

export class ExtratosDto {
  @ApiProperty({ type: [ArquivoDeExtratoDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(12, { message: 'Até 12 arquivos por vez' })
  @ValidateNested({ each: true })
  @Type(() => ArquivoDeExtratoDto)
  arquivos: ArquivoDeExtratoDto[];
}

export class ImportarExtratosDto extends ExtratosDto {
  /**
   * Os "possíveis repetidos" da prévia que a pessoa disse que são outro
   * pagamento: os códigos do banco. Os que não vierem ficam de fora.
   */
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  repetidosAceitos?: string[];
}

/** O período da conciliação. Sem ele, do dia 1º do mês até hoje. */
export class PeriodoQuery {
  @ApiPropertyOptional({ example: '2026-10-01' })
  @IsOptional()
  @Matches(DIA, { message: MENSAGEM_DIA })
  de?: string;

  @ApiPropertyOptional({ example: '2026-10-31' })
  @IsOptional()
  @Matches(DIA, { message: MENSAGEM_DIA })
  ate?: string;
}

export class ConciliarDto {
  @ApiProperty({ description: 'O lançamento importado do banco' })
  @IsUUID()
  bancoId: string;

  @ApiProperty({ description: 'O lançamento manual que é o mesmo dinheiro' })
  @IsUUID()
  manualId: string;
}

// ---- planilha de dízimos ----------------------------------------------------

/** Os nomes da planilha, para descobrir quem é cada um */
export class PreviaDaPlanilhaDto {
  @ApiProperty({ type: [String], example: ['Maria Aparecida Souza'] })
  @IsArray()
  @ArrayMaxSize(2000)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  nomes: string[];
}

export class LinhaDaPlanilhaDto {
  /** O nome como está na planilha (vai em "pagador") */
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  nome: string;

  /** Quem é; ausente: sem vínculo (não é usuário), o dízimo fica só com o nome */
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  userId?: string;

  /** Janeiro a dezembro, em reais; zero não vira lançamento */
  @ApiProperty({
    type: [Number],
    example: [150, 150, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  })
  @IsArray()
  @ArrayMinSize(12)
  @ArrayMaxSize(12)
  @IsNumber({ maxDecimalPlaces: 2 }, { each: true })
  @Min(0, { each: true })
  @Max(9_999_999_999.99, { each: true })
  valores: number[];
}

export class ImportarPlanilhaDto {
  @ApiProperty({ example: 2026 })
  @IsInt()
  @Min(2000)
  @Max(2100)
  ano: number;

  @ApiProperty({ type: [LinhaDaPlanilhaDto] })
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => LinhaDaPlanilhaDto)
  linhas: LinhaDaPlanilhaDto[];
}
