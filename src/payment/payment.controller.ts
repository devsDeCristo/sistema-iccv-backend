import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Query,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { PaymentService } from './payment.service';
import { CronService } from 'src/cron/cron.service';
import { CreatePaymentDto } from './dto/create-payment.dto';

import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/decorators/auth.guard';
import { RolesGuard } from 'src/decorators/roles.guard';
import { EventTenantGuard } from 'src/decorators/event-tenant.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { ADMIN_AREA_ROLES, Role } from 'src/auth/roles';
import {
  CreatePaymentCheckoutDto,
  payloadCreatePaymentCheckoutDto,
} from './dto/create-payment-checkout.dto';
import { UpdatePaymentStatusDto } from './dto/update-payment-status.dto';
import { ListPaymentLogsDto } from './dto/list-payment-logs.dto';
import { GerarVouchersDto, ResgatarVoucherDto } from './dto/voucher.dto';
import { VoucherService } from './voucher.service';
import { UpdateProductsDeliveryDto } from './dto/update-products-delivery.dto';
import { ReviewPaymentDto } from './dto/review-payment.dto';
import { InscricaoPagaService } from 'src/event/inscricao-paga.service';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ChurchModule } from '@prisma/client';
import { Modulo } from 'src/planos/modulos';
import { ModuloGuard } from 'src/planos/modulo.guard';
import { AceitaTesoureiroDoEvento } from 'src/auth/tesoureiro-do-evento';
import { AceitaAdminDoEvento } from 'src/auth/admin-do-evento';

@ApiTags('payments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, EventTenantGuard, ModuloGuard)
// fora do plano da igreja, o painel deste módulo recusa (ver `ModuloGuard`)
@Modulo(ChurchModule.EVENTS)
/**
 * A aba Tesouraria dos detalhes do evento (lista, histórico, baixa e
 * reembolso) aceita também o tesoureiro(a) daquele evento
 * (`@AceitaTesoureiroDoEvento()`); a entrega de produtos é da aba Pedidos,
 * que ele não vê.
 */
// o admin deste evento vale como admin da igreja aqui
@AceitaAdminDoEvento()
@Controller()
export class PaymentController {
  constructor(
    private readonly paymentService: PaymentService,
    private readonly cronService: CronService,
    private readonly inscricaoPaga: InscricaoPagaService,
    private readonly vouchers: VoucherService,
  ) {}

  // ===============================
  // Criar pagamento (usuário no evento)
  // ===============================
  @ApiOperation({ summary: 'Create payment checkout for user in event' })
  @Post('events/:idEvent/users/:idUser/payments')
  async create(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Body() body: payloadCreatePaymentCheckoutDto,
    @Req() req: any,
  ) {
    // com o evento: sem ele, ser admin de qualquer evento bastava para abrir
    // cobrança em nome de outra pessoa num evento de outra igreja
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );

    return this.paymentService.createCheckout({
      userId,
      eventId,
      roleRegistrationId: body.roleRegistrationId ?? [],
      paymentIds: body.paymentIds ?? [],
      method: body.method,
    });
  }

  // ===============================
  // Pix na nossa tela (PayPal)
  // ===============================
  /**
   * A tela do QR lê daqui. Mesmo caminho e mesmas regras de acesso da criação
   * do checkout, logo acima: o inscrito alcança o próprio pagamento, e quem
   * administra, o de um inscrito do evento dele.
   */
  @ApiOperation({
    summary: 'Código Pix e estado de um checkout pago na tela do sistema',
  })
  @Get('events/:idEvent/users/:idUser/payments/pix/:referenceId')
  async pix(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Param('referenceId') referenceId: string,
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );

    return this.paymentService.pixDoCheckout(eventId, userId, referenceId);
  }

  @ApiOperation({
    summary: 'Conferir no gateway, agora, se o Pix deste checkout foi pago',
  })
  @Post('events/:idEvent/users/:idUser/payments/pix/:referenceId/check')
  @HttpCode(200)
  async conferirPix(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Param('referenceId') referenceId: string,
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );

    return this.paymentService.conferirPix(eventId, userId, referenceId);
  }

  /**
   * Inscrição só com pagamento: a tela da inscrição espera aqui enquanto a
   * pessoa paga no checkout aberto em outra aba. Mesmas regras de acesso da
   * tela do QR.
   */
  @ApiOperation({
    summary: 'Acompanhar o pagamento de uma inscrição só com pagamento',
  })
  @Get('events/:idEvent/users/:idUser/payments/:paymentId/follow')
  async acompanharPagamento(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Param('paymentId') paymentId: string,
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );

    return this.paymentService.acompanharPagamento(eventId, userId, paymentId);
  }

  /**
   * Inscrição só com pagamento, Pix estático: o comprovante que confirma a
   * inscrição. Mesmas regras de acesso da tela do QR.
   */
  @ApiOperation({
    summary:
      'Enviar o comprovante do Pix estático (inscrição só com pagamento)',
  })
  @Post('events/:idEvent/users/:idUser/payments/pix/:referenceId/receipt')
  @HttpCode(200)
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'receiptFile', maxCount: 1 }]),
  )
  @ApiConsumes('multipart/form-data')
  async enviarComprovante(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Param('referenceId') referenceId: string,
    @UploadedFiles() files: { receiptFile?: Express.Multer.File[] },
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );

    return this.paymentService.enviarComprovante(
      eventId,
      userId,
      referenceId,
      files?.receiptFile?.[0],
    );
  }

  // ===============================
  // Pagamentos por evento
  // ===============================
  @ApiOperation({ summary: 'Get payments by event' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Get('events/:idEvent/payments')
  findByEvent(@Param('idEvent') eventId: string) {
    return this.paymentService.findPaymentsByEvent(eventId);
  }

  /**
   * Inscrição só com pagamento: quem pagou e não coube (a vaga ou o estoque
   * acabou) e o gateway não estornou sozinho. A tesouraria devolve e marca
   * pelo reembolso (`PATCH payments/:paymentId/refund`).
   */
  @ApiOperation({ summary: 'Estornos manuais pendentes do evento' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Get('events/:idEvent/payments/manual-refunds')
  estornosManuais(@Param('idEvent') eventId: string) {
    return this.inscricaoPaga.estornosManuais(eventId);
  }

  // ===============================
  // Conferir no gateway agora
  // ===============================
  /**
   * A mesma rotina que roda de três em três horas, sob demanda e só para este
   * evento.
   *
   * Existe para o caso do retorno perdido: o inscrito pagou, o gateway não
   * avisou (ou avisou para um endereço que não existia mais) e a cobrança
   * continua pendente na tela. O botão pergunta direto na fonte em vez de
   * esperar o relógio — e, como é a mesma rotina, a conferência de valor
   * continua valendo: pago a menos não vira pago.
   *
   * Só o dev. Não é questão de confiança: a rotina fala com o gateway uma vez
   * por cobrança pendente, e um clique repetido numa tela com fila grande vira
   * uma rajada de chamadas na conta da igreja. O caminho de quem administra
   * continua sendo esperar o relógio ou lançar a baixa manual.
   *
   * O recorte por igreja vem do `EventTenantGuard`, como nas outras rotas de
   * evento, e o `eventId` garante que a rodada não saia conferindo cobrança de
   * evento alheio.
   */
  @ApiOperation({
    summary: 'Conferir no gateway as cobranças pendentes deste evento',
    description:
      'Dispara a reconciliação sob demanda, só para o perfil dev. Devolve quantas cobranças foram conferidas e quantas mudaram de status.',
  })
  @Roles(Role.DEV)
  @Post('events/:idEvent/payments/reconcile')
  reconciliarEvento(@Param('idEvent') eventId: string) {
    return this.cronService.reconciliar({ eventId });
  }

  // ===============================
  // Vouchers de desconto
  // ===============================
  /** A tesouraria do evento gera, lista e cancela; ver `VoucherService` */
  @ApiOperation({ summary: 'Vouchers de desconto do evento' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Get('events/:idEvent/vouchers')
  listarVouchers(@Param('idEvent') eventId: string) {
    return this.vouchers.listar(eventId);
  }

  @ApiOperation({ summary: 'Gerar vouchers de desconto de uso único' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Post('events/:idEvent/vouchers')
  gerarVouchers(
    @Param('idEvent') eventId: string,
    @Body() body: GerarVouchersDto,
    @Req() req: any,
  ) {
    return this.vouchers.gerar(
      eventId,
      body.type,
      body.value,
      body.quantity,
      req.user?.userId,
    );
  }

  @ApiOperation({ summary: 'Cancelar um voucher ainda não usado' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Patch('events/:idEvent/vouchers/:voucherId/cancel')
  cancelarVoucher(
    @Param('idEvent') eventId: string,
    @Param('voucherId') voucherId: string,
  ) {
    return this.vouchers.cancelar(eventId, voucherId);
  }

  /**
   * Confere o código sem gastar, para a tela de inscrição mostrar o desconto
   * antes de a inscrição existir. Mesmo acesso de aplicar.
   */
  @ApiOperation({ summary: 'Conferir voucher sem usar' })
  @Get('events/:idEvent/users/:idUser/vouchers/:code')
  async conferirVoucher(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Param('code') code: string,
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );
    return this.vouchers.conferir(eventId, userId, code, {
      requesterId: req.user?.userId,
      ip: req.ip,
    });
  }

  /**
   * O inscrito aplica o código num ingresso dele. Mesmo acesso de criar o
   * checkout: a própria inscrição, ou quem administra o evento.
   */
  @ApiOperation({ summary: 'Aplicar voucher de desconto num ingresso' })
  @Post('events/:idEvent/users/:idUser/vouchers')
  @HttpCode(200)
  async resgatarVoucher(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Body() body: ResgatarVoucherDto,
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );
    return this.vouchers.resgatar(
      eventId,
      userId,
      body.code,
      body.roleRegistrationId,
      { requesterId: req.user?.userId, ip: req.ip },
    );
  }

  // ===============================
  // Trilha do dinheiro do evento
  // ===============================
  /**
   * Antes de `events/:idEvent/users/:idUser/payments` não faz diferença — os
   * caminhos não se sobrepõem —, mas fica junto da listagem de pagamentos,
   * que é a tela de onde se chega aqui.
   *
   * O recorte por igreja vem do `EventTenantGuard`: quem não administra a
   * igreja do evento não passa, e a tesouraria de uma igreja não enxerga o
   * caixa da outra.
   */
  @ApiOperation({
    summary: 'Histórico de alterações no dinheiro do evento',
    description:
      'Toda mudança em cobrança e checkout, inclusive as feitas pela reconciliação automática e pelo retorno do PagBank.',
  })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Get('events/:idEvent/payments/logs')
  findLogsByEvent(
    @Param('idEvent') eventId: string,
    @Query() query: ListPaymentLogsDto,
  ) {
    return this.paymentService.findPaymentLogs(eventId, query);
  }

  // ===============================
  // Pagamentos por usuário no evento
  // ===============================
  @ApiOperation({ summary: 'Get payments by user in event' })
  @Get('events/:idEvent/users/:idUser/payments')
  async findByUserEvent(
    @Param('idEvent') eventId: string,
    @Param('idUser') userId: string,
    @Req() req: any,
  ) {
    await this.paymentService.assertCanSeePayments(
      req.user?.userId,
      userId,
      eventId,
    );
    return this.paymentService.findPaymentsByUser(userId, eventId);
  }

  @ApiOperation({ summary: 'Get payments by user' })
  @Get('users/:idUser/payments')
  async findByUser(@Param('idUser') userId: string, @Req() req: any) {
    await this.paymentService.assertCanSeePayments(req.user?.userId, userId);
    return this.paymentService.findUserEventsWithRoles(
      userId,
      req.user?.userId,
    );
  }

  // ===============================
  // Atualizar status do pagamento
  // ===============================

  @ApiOperation({ summary: 'Update payment' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Put('payments/:paymentId')
  @UseInterceptors(
    FileFieldsInterceptor([{ name: 'receiptFile', maxCount: 1 }]),
  )
  @ApiConsumes('multipart/form-data')
  update(
    @Param('paymentId') paymentId: string,
    @UploadedFiles()
    files: {
      receiptFile?: Express.Multer.File[];
    },
    @Body() body: UpdatePaymentStatusDto,
    @Req() req: any,
  ) {
    body.receiptFile = files.receiptFile?.[0];
    return this.paymentService.updatePaymentStatus(
      paymentId,
      body,
      req.user?.userId,
    );
  }

  /**
   * O comprovante de um pagamento. O arquivo é privado no bucket: só sai por
   * aqui, para quem cuida dos pagamentos do evento (o `EventTenantGuard`
   * acha o evento pelo `:paymentId`).
   */
  @ApiOperation({ summary: 'Comprovante do pagamento' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Get('payments/:paymentId/receipt')
  async receipt(
    @Param('paymentId') paymentId: string,
    @Res() res: Response,
  ) {
    const { conteudo, contentType } =
      await this.paymentService.comprovante(paymentId);
    res.set({
      'Content-Type': contentType,
      'Cache-Control': 'private, no-store',
    });
    res.send(conteudo);
  }

  // ===============================
  // Reembolso
  // ===============================
  @ApiOperation({ summary: 'Refund payment' })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Patch('payments/:paymentId/refund')
  refund(@Param('paymentId') paymentId: string) {
    return this.paymentService.refundPayment(paymentId);
  }

  // ===============================
  // Conferência do comprovante (Pix estático)
  // ===============================
  @ApiOperation({
    summary: 'Aprovar ou recusar o comprovante de um "pago – ação necessária"',
  })
  @Roles(...ADMIN_AREA_ROLES)
  @AceitaTesoureiroDoEvento()
  @Patch('payments/:paymentId/review')
  revisar(
    @Param('paymentId') paymentId: string,
    @Body() body: ReviewPaymentDto,
  ) {
    return this.inscricaoPaga.revisarComprovante(paymentId, body.approved);
  }

  // ===============================
  // Entrega dos produtos
  // ===============================
  @ApiOperation({
    summary: 'Registrar ou desfazer a entrega dos produtos de uma compra',
    description:
      'Só compra paga pode ser marcada como entregue; desfazer vale em qualquer status.',
  })
  @Roles(...ADMIN_AREA_ROLES)
  @Patch('payments/:paymentId/products-delivery')
  updateProductsDelivery(
    @Param('paymentId') paymentId: string,
    @Body() body: UpdateProductsDeliveryDto,
    @Req() req: any,
  ) {
    return this.paymentService.updateProductsDelivery(
      paymentId,
      body.delivered,
      req.user?.userId,
    );
  }
}
