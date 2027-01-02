import {
  ApiProperty,
  ApiPropertyOptional,
  PartialType,
  PickType,
} from '@nestjs/swagger';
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
  IsObject,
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
  FinancialEntrySource,
  FinancialEntryType,
  FinancialMethod,
  TreasuryAccount,
} from '@prisma/client';

/** Dia sem hora, como o campo de data manda: "2026-10-03" */
const DIA = /^\d{4}-\d{2}-\d{2}$/;
const MENSAGEM_DIA = 'Data no formato AAAA-MM-DD';
/** uuid, ou o md5 das categorias e dos grupos que as migrations criaram */
const ID_DE_CATEGORIA = /^[0-9a-f-]{32,36}$/;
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

  /** A categoria da igreja; nula é "sem categoria" */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((o) => o.categoryId !== undefined && o.categoryId !== null)
  @Matches(ID_DE_CATEGORIA, { message: 'Categoria inválida' })
  categoryId?: string | null;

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

  /** Em branco, vale a descrição da categoria */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((o) => o.description !== undefined && o.description !== null)
  @IsString()
  @MaxLength(200)
  description?: string | null;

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

  /** Quem conferiu o dinheiro em espécie */
  @ApiPropertyOptional({ nullable: true, example: 'Ana e João' })
  @ValidateIf((o) => o.checkedBy !== undefined && o.checkedBy !== null)
  @IsString()
  @MaxLength(200)
  checkedBy?: string | null;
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

  @ApiPropertyOptional({ description: 'O id da categoria, ou "sem"' })
  @IsOptional()
  @Matches(/^(sem|[0-9a-f-]{32,36})$/, { message: 'Categoria inválida' })
  categoria?: string;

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

/** Dá a mesma categoria a vários lançamentos */
export class CategorizarDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsUUID(undefined, { each: true })
  ids: string[];

  /** Nula tira a categoria */
  @ApiProperty({ nullable: true })
  @ValidateIf((o) => o.categoryId !== null)
  @Matches(ID_DE_CATEGORIA, { message: 'Categoria inválida' })
  categoryId: string | null;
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

// ---- categorias ---------------------------------------------------------------

const textoOpcional = (campo: string) => (o: Record<string, unknown>) =>
  o[campo] !== undefined && o[campo] !== null;

export class CriarCategoriaDto {
  @ApiProperty({ enum: FinancialEntryType })
  @IsEnum(FinancialEntryType)
  type: FinancialEntryType;

  @ApiProperty({ example: 'Energia elétrica' })
  @IsString()
  @Matches(/\S/, { message: 'Dê um nome à categoria' })
  @MaxLength(120)
  name: string;

  /** Aparece na coluna "Descrição" dos lançamentos desta categoria */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(textoOpcional('description'))
  @IsString()
  @MaxLength(200)
  description?: string | null;

  /** O grupo, do mesmo tipo; nulo tira */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(textoOpcional('groupId'))
  @Matches(ID_DE_CATEGORIA, { message: 'Grupo inválido' })
  groupId?: string | null;

  /** Só nas de entrada: a despesa que ela diminui no relatório. `null` tira */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(textoOpcional('deductsFromId'))
  @Matches(ID_DE_CATEGORIA, { message: 'Despesa inválida' })
  deductsFromId?: string | null;

  /** A linha do relatório em que soma; vazia, é o próprio nome */
  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(textoOpcional('reportLine'))
  @IsString()
  @MaxLength(120)
  reportLine?: string | null;

  @ApiPropertyOptional({ nullable: true, example: '#9FC5E8' })
  @ValidateIf(textoOpcional('color'))
  @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'Cor como #9FC5E8' })
  color?: string | null;

  @ApiPropertyOptional({ description: 'Conta como receita ou despesa' })
  @IsOptional()
  @IsBoolean()
  inTotals?: boolean;

  @ApiPropertyOptional({ description: 'Entra na base do repasse' })
  @IsOptional()
  @IsBoolean()
  inRemittanceBase?: boolean;
}

export class AtualizarCategoriaDto extends PartialType(CriarCategoriaDto) {
  @ApiPropertyOptional({ description: 'Desligada some das escolhas' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class CriarGrupoDto extends PickType(CriarCategoriaDto, [
  'type',
  'description',
] as const) {
  @ApiProperty({ example: 'Despesas gerais' })
  @IsString()
  @Matches(/\S/, { message: 'Dê um nome ao grupo' })
  @MaxLength(120)
  name: string;
}

export class AtualizarGrupoDto extends PartialType(CriarGrupoDto) {
  @ApiPropertyOptional({ description: 'Desligado some das escolhas' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

/** O CSV de categorias ou o de grupos */
export class ImportarCategoriasDto {
  /** O texto do CSV: colunas "nome" e "tipo", e as opcionais */
  @ApiProperty()
  @IsString()
  @IsNotEmpty({ message: 'O arquivo está vazio' })
  @MaxLength(1_000_000, { message: 'O arquivo é grande demais' })
  conteudo: string;
}

// ---- caixa ----------------------------------------------------------------------

export class CaixaQuery {
  @ApiPropertyOptional({ example: '2026-10-01' })
  @IsOptional()
  @Matches(DIA, { message: MENSAGEM_DIA })
  de?: string;

  @ApiPropertyOptional({ example: '2026-10-31' })
  @IsOptional()
  @Matches(DIA, { message: MENSAGEM_DIA })
  ate?: string;

  @ApiPropertyOptional({ description: 'Padrão: o primeiro caixa em uso' })
  @IsOptional()
  @IsUUID()
  contaId?: string;
}

export class ContagemDto {
  @ApiProperty()
  @IsUUID()
  contaId: string;

  @ApiProperty({ example: '2026-10-31' })
  @Matches(DIA, { message: MENSAGEM_DIA })
  date: string;

  @ApiProperty({
    description: 'Quantidade por valor em centavos',
    example: { '5000': 3, '25': 10 },
  })
  @IsObject()
  pecas: Record<string, number>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  checkedBy?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

// ---- relatório ------------------------------------------------------------------

export class RelatorioQuery {
  @ApiProperty({ example: 2026 })
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  ano: number;

  @ApiProperty({ description: 'Primeiro mês, 1 a 12' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  de: number;

  @ApiProperty({ description: 'Último mês, 1 a 12' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  ate: number;

  @ApiPropertyOptional({ description: 'Com o resumo do ano até o último mês' })
  @IsOptional()
  @IsIn(['true', 'false'])
  resumo?: 'true' | 'false';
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
