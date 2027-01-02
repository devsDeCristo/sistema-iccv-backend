import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { naFilaDaRequisicao } from 'src/pdf/fila';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/decorators/auth.guard';
import { RolesGuard } from 'src/decorators/roles.guard';
import { ChurchTenantGuard } from 'src/decorators/church-tenant.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { ADMIN_AREA_ROLES, ADMIN_ROLES } from 'src/auth/roles';
import { DizimistasService } from './dizimistas.service';
import { LancamentosService } from './lancamentos.service';
import { ConciliacaoService } from './conciliacao.service';
import { PlanilhaService } from './planilha.service';
import { ContasService } from './contas.service';
import { CategoriasService } from './categorias.service';
import { GruposService } from './grupos.service';
import { CaixaService } from './caixa.service';
import { RelatorioService } from './relatorio/relatorio.service';
import { ExtratoService } from './extrato/extrato.service';
import {
  AtualizarCategoriaDto,
  AtualizarContaDto,
  AtualizarGrupoDto,
  CaixaQuery,
  CategorizarDto,
  ConfirmarDizimosDto,
  CreateEntryDto,
  ContagemDto,
  CriarCategoriaDto,
  CriarContaDto,
  CriarGrupoDto,
  ImportarCategoriasDto,
  RelatorioQuery,
  ExtratosDto,
  ImportarExtratosDto,
  ListEntriesQuery,
  ListTithersQuery,
  ValorDoDizimoDto,
  PeriodoQuery,
  ConciliarDto,
  ImportarPlanilhaDto,
  PreviaDaPlanilhaDto,
  UpdateEntryDto,
} from './dto/tesouraria.dto';
import { ChurchModule } from '@prisma/client';
import { Modulo } from 'src/planos/modulos';
import { ModuloGuard } from 'src/planos/modulo.guard';

/**
 * Módulo de tesouraria da igreja: dizimistas e livro-caixa.
 *
 * Mesmo recorte da Pluggy: admin e tesouraria, e o `ChurchTenantGuard` cobra
 * o vínculo **nesta** igreja — a tesouraria de uma não lê o caixa da outra
 * trocando o `:churchId` da URL. Os services ainda conferem que o registro
 * (`:id`) é da igreja da rota.
 */
@ApiTags('tesouraria')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, ChurchTenantGuard, ModuloGuard)
@Roles(...ADMIN_AREA_ROLES)
// fora do plano da igreja, o painel deste módulo recusa (ver `ModuloGuard`)
@Modulo(ChurchModule.TREASURY)
@Controller('churches/:churchId/tesouraria')
export class TesourariaController {
  constructor(
    private readonly dizimistas: DizimistasService,
    private readonly lancamentos: LancamentosService,
    private readonly conciliacao: ConciliacaoService,
    private readonly planilha: PlanilhaService,
    private readonly contas: ContasService,
    private readonly extrato: ExtratoService,
    private readonly categorias: CategoriasService,
    private readonly grupos: GruposService,
    private readonly caixa: CaixaService,
    private readonly relatorio: RelatorioService,
  ) {}

  // ---- dizimistas ----------------------------------------------------------

  @ApiOperation({
    summary: 'Dizimistas: todos os membros da igreja, com os números do ano',
  })
  @Get('dizimistas')
  listarDizimistas(
    @Param('churchId') churchId: string,
    @Query() q: ListTithersQuery,
  ) {
    return this.dizimistas.listar(churchId, q.ano ?? new Date().getFullYear());
  }

  @ApiOperation({
    summary: 'Define o valor do dízimo do membro',
    description:
      'Separa dízimo de oferta na importação do banco. `null` tira o valor.',
  })
  @Patch('dizimistas/:userId')
  @HttpCode(204)
  async definirValorDoDizimo(
    @Param('churchId') churchId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: ValorDoDizimoDto,
  ) {
    await this.dizimistas.definirValor(churchId, userId, dto.titheAmount);
  }

  // ---- planilha de dízimos ------------------------------------------------
  // só o admin: a importação coloca gente como membro (como em Membros)

  @ApiOperation({
    summary: 'Planilha de dízimos: quem é cada nome',
    description:
      'Candidatos de cada nome e quem o sistema escolheria. Não grava nada.',
  })
  @Post('dizimistas/planilha/previa')
  @Roles(...ADMIN_ROLES)
  @HttpCode(200)
  previaDaPlanilha(
    @Param('churchId') churchId: string,
    @Body() dto: PreviaDaPlanilhaDto,
  ) {
    return this.planilha.previa(churchId, dto.nomes);
  }

  @ApiOperation({
    summary: 'Importa a planilha de dízimos',
    description:
      'Cada mês com valor vira um dízimo ligado ao dizimista, que vira membro se ainda não era. Não duplica.',
  })
  @Post('dizimistas/planilha')
  @Roles(...ADMIN_ROLES)
  @HttpCode(200)
  importarPlanilha(
    @Param('churchId') churchId: string,
    @Body() dto: ImportarPlanilhaDto,
    @Req() req: any,
  ) {
    return this.planilha.importar(
      churchId,
      dto.ano,
      dto.linhas,
      req.user?.userId,
    );
  }

  // ---- categorias -----------------------------------------------------------

  @ApiOperation({
    summary: 'As categorias da igreja, e quanto cada uma é usada',
  })
  @Get('categorias')
  listarCategorias(@Param('churchId') churchId: string) {
    return this.categorias.listar(churchId);
  }

  @ApiOperation({ summary: 'Cadastra uma categoria' })
  @Post('categorias')
  criarCategoria(
    @Param('churchId') churchId: string,
    @Body() dto: CriarCategoriaDto,
    @Req() req: any,
  ) {
    return this.categorias.criar(churchId, dto, req.user?.userId);
  }

  @ApiOperation({
    summary: 'CSV de categorias: o que entraria e o que mudaria',
    description: 'Não grava nada.',
  })
  @Post('categorias/importar/previa')
  @HttpCode(200)
  previaDasCategorias(
    @Param('churchId') churchId: string,
    @Body() dto: ImportarCategoriasDto,
  ) {
    return this.categorias.importar(churchId, dto.conteudo, false);
  }

  @ApiOperation({
    summary: 'Importa o CSV de categorias',
    description: 'Cria as novas e atualiza as que já existem. Não apaga.',
  })
  @Post('categorias/importar')
  @HttpCode(200)
  importarCategorias(
    @Param('churchId') churchId: string,
    @Body() dto: ImportarCategoriasDto,
    @Req() req: any,
  ) {
    return this.categorias.importar(
      churchId,
      dto.conteudo,
      true,
      req.user?.userId,
    );
  }

  // o id não é sempre uuid: as que a migration criou têm um md5
  @ApiOperation({ summary: 'Edita ou desliga uma categoria' })
  @Patch('categorias/:id')
  atualizarCategoria(
    @Param('churchId') churchId: string,
    @Param('id') id: string,
    @Body() dto: AtualizarCategoriaDto,
    @Req() req: any,
  ) {
    return this.categorias.atualizar(churchId, id, dto, req.user?.userId);
  }

  @ApiOperation({ summary: 'Apaga uma categoria que nenhum lançamento usa' })
  @Delete('categorias/:id')
  @HttpCode(204)
  async removerCategoria(
    @Param('churchId') churchId: string,
    @Param('id') id: string,
  ) {
    await this.categorias.remover(churchId, id);
  }

  // ---- grupos de categorias ---------------------------------------------------

  @ApiOperation({ summary: 'Os grupos, e quantas categorias cada um tem' })
  @Get('grupos')
  listarGrupos(@Param('churchId') churchId: string) {
    return this.grupos.listar(churchId);
  }

  @ApiOperation({ summary: 'Cadastra um grupo de categorias' })
  @Post('grupos')
  criarGrupo(
    @Param('churchId') churchId: string,
    @Body() dto: CriarGrupoDto,
    @Req() req: any,
  ) {
    return this.grupos.criar(churchId, dto, req.user?.userId);
  }

  @ApiOperation({
    summary: 'CSV de grupos: o que entraria e o que mudaria',
    description: 'Não grava nada.',
  })
  @Post('grupos/importar/previa')
  @HttpCode(200)
  previaDosGrupos(
    @Param('churchId') churchId: string,
    @Body() dto: ImportarCategoriasDto,
  ) {
    return this.grupos.importar(churchId, dto.conteudo, false);
  }

  @ApiOperation({
    summary: 'Importa o CSV de grupos',
    description: 'Cria os novos e atualiza os que já existem. Não apaga.',
  })
  @Post('grupos/importar')
  @HttpCode(200)
  importarGrupos(
    @Param('churchId') churchId: string,
    @Body() dto: ImportarCategoriasDto,
    @Req() req: any,
  ) {
    return this.grupos.importar(churchId, dto.conteudo, true, req.user?.userId);
  }

  @ApiOperation({ summary: 'Edita ou desliga um grupo' })
  @Patch('grupos/:id')
  atualizarGrupo(
    @Param('churchId') churchId: string,
    @Param('id') id: string,
    @Body() dto: AtualizarGrupoDto,
    @Req() req: any,
  ) {
    return this.grupos.atualizar(churchId, id, dto, req.user?.userId);
  }

  @ApiOperation({ summary: 'Apaga um grupo sem categorias' })
  @Delete('grupos/:id')
  @HttpCode(204)
  async removerGrupo(
    @Param('churchId') churchId: string,
    @Param('id') id: string,
  ) {
    await this.grupos.remover(churchId, id);
  }

  // ---- caixa ------------------------------------------------------------------

  @ApiOperation({ summary: 'O livro do caixa (dinheiro em espécie)' })
  @Get('caixa')
  livroDoCaixa(@Param('churchId') churchId: string, @Query() q: CaixaQuery) {
    return this.caixa.livro(churchId, q.de, q.ate, q.contaId);
  }

  @ApiOperation({
    summary: 'Guarda uma contagem do dinheiro e diz se bate com o saldo',
  })
  @Post('caixa/contagens')
  contarCaixa(
    @Param('churchId') churchId: string,
    @Body() dto: ContagemDto,
    @Req() req: any,
  ) {
    return this.caixa.contar(churchId, dto, req.user?.userId);
  }

  // ---- relatório ----------------------------------------------------------------

  @ApiOperation({
    summary: 'Relatório financeiro: um mês, alguns ou o ano',
    description: 'Os números que o PDF e a planilha usam.',
  })
  @Get('relatorio')
  verRelatorio(
    @Param('churchId') churchId: string,
    @Query() q: RelatorioQuery,
  ) {
    return this.relatorio.montar(churchId, q);
  }

  @ApiOperation({ summary: 'O relatório em PDF, em páginas para apresentar' })
  @Get('relatorio/pdf')
  async relatorioEmPdf(
    @Param('churchId') churchId: string,
    @Query() q: RelatorioQuery,
    @Req() req: any,
    @Res() res: Response,
  ) {
    // um PDF de cada vez no servidor — ver `src/pdf/fila.ts`
    const { buffer, fileName } = await naFilaDaRequisicao(req, res, () =>
      this.relatorio.pdf(churchId, q),
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  }

  // ---- contas ---------------------------------------------------------------

  @ApiOperation({
    summary: 'Contas da igreja, com o saldo de cada uma',
    description: 'E a conferência com o saldo que o banco informou no extrato.',
  })
  @Get('contas')
  listarContas(@Param('churchId') churchId: string) {
    return this.contas.listar(churchId);
  }

  @ApiOperation({ summary: 'Cadastra uma conta' })
  @Post('contas')
  criarConta(
    @Param('churchId') churchId: string,
    @Body() dto: CriarContaDto,
    @Req() req: any,
  ) {
    return this.contas.criar(churchId, dto, req.user?.userId);
  }

  @ApiOperation({ summary: 'Edita ou desliga uma conta' })
  @Patch('contas/:id')
  atualizarConta(
    @Param('churchId') churchId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AtualizarContaDto,
    @Req() req: any,
  ) {
    return this.contas.atualizar(churchId, id, dto, req.user?.userId);
  }

  @ApiOperation({ summary: 'Apaga uma conta sem lançamentos' })
  @Delete('contas/:id')
  @HttpCode(204)
  async removerConta(
    @Param('churchId') churchId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.contas.remover(churchId, id);
  }

  // ---- extrato por arquivo ---------------------------------------------------

  @ApiOperation({ summary: 'As últimas importações de extrato por arquivo' })
  @Get('lancamentos/extrato')
  historicoDoExtrato(@Param('churchId') churchId: string) {
    return this.extrato.historico(churchId);
  }

  @ApiOperation({
    summary: 'Extrato do Cora (OFX ou CSV): o que entraria',
    description:
      'Novos, já importados, possíveis repetidos e o saldo. Não grava nada.',
  })
  @Post('lancamentos/extrato/previa')
  @HttpCode(200)
  previaDoExtrato(
    @Param('churchId') churchId: string,
    @Body() dto: ExtratosDto,
  ) {
    return this.extrato.previa(churchId, dto);
  }

  @ApiOperation({
    summary: 'Importa o extrato do Cora (OFX ou CSV)',
    description:
      'Não duplica, nem entre períodos que se cruzam, nem entre OFX e CSV.',
  })
  @Post('lancamentos/extrato')
  @HttpCode(200)
  importarExtrato(
    @Param('churchId') churchId: string,
    @Body() dto: ImportarExtratosDto,
    @Req() req: any,
  ) {
    return this.extrato.importar(churchId, dto, req.user?.userId);
  }

  // ---- conciliação ---------------------------------------------------------

  @ApiOperation({
    summary: 'Banco × manual do período: pares, sugestões e o que sobrou',
  })
  @Get('conciliacao')
  listarConciliacao(
    @Param('churchId') churchId: string,
    @Query() q: PeriodoQuery,
  ) {
    return this.conciliacao.listar(churchId, q.de, q.ate);
  }

  @ApiOperation({
    summary: 'Concilia um lançamento do banco com um manual',
    description:
      'O par conta uma vez nos totais; o do banco herda a categoria e o dizimista do manual.',
  })
  @Post('conciliacao')
  @HttpCode(204)
  async conciliar(
    @Param('churchId') churchId: string,
    @Body() dto: ConciliarDto,
    @Req() req: any,
  ) {
    await this.conciliacao.conciliar(
      churchId,
      dto.bancoId,
      dto.manualId,
      req.user?.userId,
    );
  }

  @ApiOperation({ summary: 'Concilia todos os pares sugeridos do período' })
  @Post('conciliacao/sugeridos')
  @HttpCode(200)
  conciliarSugeridos(
    @Param('churchId') churchId: string,
    @Query() q: PeriodoQuery,
    @Req() req: any,
  ) {
    return this.conciliacao.conciliarSugeridos(
      churchId,
      q.de,
      q.ate,
      req.user?.userId,
    );
  }

  @ApiOperation({ summary: 'Desfaz a conciliação do lançamento manual' })
  @Delete('conciliacao/:manualId')
  @HttpCode(204)
  async desfazerConciliacao(
    @Param('churchId') churchId: string,
    @Param('manualId', ParseUUIDPipe) manualId: string,
  ) {
    await this.conciliacao.desfazer(churchId, manualId);
  }

  @ApiOperation({
    summary: 'Marca o lançamento manual como "não consta no banco"',
    description:
      'Dinheiro em espécie, que nunca vai aparecer no extrato: sai da fila da conciliação e continua nos totais.',
  })
  @Put('conciliacao/:manualId/nao-consta')
  @HttpCode(204)
  async marcarNaoConsta(
    @Param('churchId') churchId: string,
    @Param('manualId', ParseUUIDPipe) manualId: string,
    @Req() req: any,
  ) {
    await this.conciliacao.marcarNaoConsta(
      churchId,
      manualId,
      true,
      req.user?.userId,
    );
  }

  @ApiOperation({ summary: 'Devolve o lançamento manual para a conciliação' })
  @Delete('conciliacao/:manualId/nao-consta')
  @HttpCode(204)
  async desmarcarNaoConsta(
    @Param('churchId') churchId: string,
    @Param('manualId', ParseUUIDPipe) manualId: string,
  ) {
    await this.conciliacao.marcarNaoConsta(churchId, manualId, false);
  }

  // ---- lançamentos ---------------------------------------------------------

  @ApiOperation({ summary: 'Lançamentos do período, com o resumo' })
  @Get('lancamentos')
  listarLancamentos(
    @Param('churchId') churchId: string,
    @Query() q: ListEntriesQuery,
  ) {
    return this.lancamentos.listar(churchId, q);
  }

  @ApiOperation({ summary: 'Novo lançamento manual' })
  @Post('lancamentos')
  criarLancamento(
    @Param('churchId') churchId: string,
    @Body() dto: CreateEntryDto,
    @Req() req: any,
  ) {
    return this.lancamentos.criar(churchId, dto, req.user?.userId);
  }

  @ApiOperation({ summary: 'Dá a mesma categoria a um ou vários lançamentos' })
  @Post('lancamentos/categorizar')
  @HttpCode(200)
  categorizar(
    @Param('churchId') churchId: string,
    @Body() dto: CategorizarDto,
    @Req() req: any,
  ) {
    return this.lancamentos.categorizar(
      churchId,
      dto.ids,
      dto.categoryId,
      req.user?.userId,
    );
  }

  @ApiOperation({
    summary: 'Confirma que os dízimos sugeridos são dízimo',
    description: 'Antes disso eles não contam no total de dízimos.',
  })
  @Post('lancamentos/confirmar-dizimos')
  @HttpCode(200)
  confirmarDizimos(
    @Param('churchId') churchId: string,
    @Body() dto: ConfirmarDizimosDto,
    @Req() req: any,
  ) {
    return this.lancamentos.confirmarDizimos(
      churchId,
      dto.ids,
      req.user?.userId,
    );
  }

  @ApiOperation({
    summary: 'Importa o extrato dos bancos conectados na Pluggy',
    description:
      'Da última leitura (menos 7 dias) até hoje; na primeira, 90 dias. Não duplica.',
  })
  @Post('lancamentos/importar')
  @HttpCode(200)
  importar(@Param('churchId') churchId: string, @Req() req: any) {
    return this.lancamentos.importar(churchId, req.user?.userId);
  }

  @ApiOperation({
    summary: 'Edita o lançamento',
    description:
      'No importado do banco só categoria, descrição e dizimista mudam.',
  })
  @Patch('lancamentos/:id')
  atualizarLancamento(
    @Param('churchId') churchId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEntryDto,
    @Req() req: any,
  ) {
    return this.lancamentos.atualizar(churchId, id, dto, req.user?.userId);
  }

  @ApiOperation({ summary: 'Apaga um lançamento manual' })
  @Delete('lancamentos/:id')
  @HttpCode(204)
  async removerLancamento(
    @Param('churchId') churchId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.lancamentos.remover(churchId, id);
  }
}
