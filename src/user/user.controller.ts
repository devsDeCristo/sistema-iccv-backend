import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Query,
  Post,
  Put,
  Req,
  UploadedFile,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { UserDTO } from './dto/user.dto';
import { UpdateMeDto } from './dto/update-me.dto';
import { PermissoesEmMassaDto } from './dto/permissoes-em-massa.dto';
import { UserService } from './user.service';
import { randomUUID } from 'crypto';
import {
  resolveImageExtension,
  uploadImageFirebase,
} from 'src/utils/uploadImgFirebase';

/**
 * O caminho da foto no bucket. Sai do id da pessoa e de um sorteio, nunca do
 * nome do arquivo: com o `originalname`, duas pessoas que mandassem
 * `image.jpg` trocavam de foto, e qualquer logado sobrescrevia arquivo de
 * outro caminho (a logo de um evento) só escolhendo o nome.
 */
const caminhoDaFoto = (userId: string, file: Express.Multer.File) =>
  `users/${userId}/foto-${randomUUID()}.${resolveImageExtension(file)}`;
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from 'src/decorators/auth.guard';
import { RolesGuard } from 'src/decorators/roles.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { ADMIN_ROLES, Role, SUPER_ADMIN_ROLES } from 'src/auth/roles';
import { BloquearUsuarioDto } from './dto/bloquear-usuario.dto';
import { EventService } from 'src/event/event.service';
import { AceitaAdminDoEvento } from 'src/auth/admin-do-evento';

/** Foto de perfil: imagem comum de câmera ou celular, e nada mais */
const TIPOS_DE_FOTO = ['image/jpeg', 'image/png', 'image/webp'];
const FOTO_MAXIMA_BYTES = 5 * 1024 * 1024;
/** Em pixels: sobra para a ficha aberta e para o crachá impresso */
const LADO_DA_FOTO = 800;

function conferirFoto(file?: Express.Multer.File) {
  if (!file) {
    throw new BadRequestException('Envie uma foto');
  }
  if (!TIPOS_DE_FOTO.includes(file.mimetype)) {
    throw new BadRequestException('A foto precisa ser JPG, PNG ou WebP');
  }
}

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly eventService: EventService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create user' })
  async create(@Body() data: UserDTO, @Req() req: any) {
    return this.userService.create(data, {
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
  }
  /**
   * Cadastro feito pelo super admin, no painel. Igual ao público, mas sem
   * abrir sessão nem devolver token: quem foi cadastrado não entrou.
   */
  @Post('panel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...SUPER_ADMIN_ROLES)
  @ApiOperation({ summary: 'Cadastro pelo painel (sem sessão para a pessoa)' })
  async createPeloPainel(@Body() data: UserDTO, @Req() req: any) {
    return this.userService.create(
      data,
      { ip: req.ip, userAgent: req.headers?.['user-agent'] },
      { peloPainel: true },
    );
  }
  // riando somente no evento
  // @ApiOperation({ summary: 'Create relation user event' })
  // @Post(':idUser/event/:idEvent')
  // @UseGuards(JwtAuthGuard)
  // async createRelationEvent(
  //   @Param('idUser') idUser: string,
  //   @Param('idEvent') idEvent: string,
  //   @Body('registrationRoleId') registrationRoleId: string[],
  // ) {
  //   return this.eventService.registerUserInEvent(
  //     idUser,
  //     idEvent,
  //     registrationRoleId,
  //   );
  // }

  @ApiOperation({ summary: 'All users' })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  // o "adicionar inscrito" do admin de evento: o service recorta pelas
  // igrejas dos eventos dele
  @AceitaAdminDoEvento()
  @Get()
  async findAll(@Query() filters: Partial<UserDTO>, @Req() req: any) {
    const users = await this.userService.findAll(filters, req.user?.userId);
    return users;
  }

  @ApiOperation({ summary: 'Get insights users' })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...ADMIN_ROLES)
  @Get('insights')
  async findInsightsEvents(@Req() req: any) {
    return this.userService.findInsightsEvents(req.user?.userId);
  }

  @ApiOperation({ summary: 'User by id' })
  /**
   * O próprio cadastro, para a tela de perfil. O id vem sempre do token: não há
   * parâmetro na rota que alguém troque para ler ou editar outra pessoa.
   *
   * Declaradas antes das rotas `:id` de propósito — depois delas o Nest casaria
   * "me" como se fosse um id.
   */
  @ApiOperation({ summary: 'O próprio cadastro' })
  @UseGuards(JwtAuthGuard)
  @Get('me')
  async findMe(@Req() req: any) {
    return this.userService.findOne(req.user.userId, req.user.userId);
  }

  @ApiOperation({ summary: 'Edita o próprio cadastro' })
  @UseGuards(JwtAuthGuard)
  @Put('me')
  async updateMe(@Body() dto: UpdateMeDto, @Req() req: any) {
    return this.userService.updateMe(req.user.userId, dto);
  }

  @ApiOperation({ summary: 'Troca a própria foto de perfil' })
  @ApiConsumes('multipart/form-data')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: FOTO_MAXIMA_BYTES } }),
  )
  @Post('me/profile-photo')
  async setMyProfilePhoto(
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    conferirFoto(file);
    const { url } = await uploadImageFirebase(
      file,
      caminhoDaFoto(req.user.userId, file),
      LADO_DA_FOTO,
    );
    await this.userService.setProfilePhoto(
      req.user.userId,
      url,
      req.user.userId,
    );
    return { message: 'Foto de perfil atualizada com sucesso' };
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id')
  async findOne(@Param('id') id: string, @Req() req: any) {
    return this.userService.findOne(id, req.user?.userId);
  }

  @ApiOperation({ summary: 'Get Groups by user ' })
  @UseGuards(JwtAuthGuard)
  @Get(':id/groups')
  async findUserGroups(@Param('id') id: string, @Req() req: any) {
    return this.userService.findUserGroups(id, req.user?.userId);
  }

  /** Antes de `:id`: depois dele o Nest casaria "permissions" como um id */
  @ApiOperation({ summary: 'O mesmo perfil, numa igreja, para várias pessoas' })
  @UseGuards(JwtAuthGuard)
  @Put('permissions')
  async atualizarPermissoesEmMassa(
    @Body() dto: PermissoesEmMassaDto,
    @Req() req: any,
  ) {
    return this.userService.atualizarPermissoesEmMassa(req.user.userId, dto);
  }

  @ApiOperation({
    summary: 'Bloqueia a conta: sem login e com as sessões derrubadas',
  })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...SUPER_ADMIN_ROLES)
  @Put(':id/block')
  async bloquear(
    @Param('id') id: string,
    @Body() dto: BloquearUsuarioDto,
    @Req() req: any,
  ) {
    return this.userService.bloquear(id, dto.reason, req.user.userId);
  }

  @ApiOperation({ summary: 'Desbloqueia a conta' })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...SUPER_ADMIN_ROLES)
  @Delete(':id/block')
  async desbloquear(@Param('id') id: string, @Req() req: any) {
    return this.userService.desbloquear(id, req.user.userId);
  }

  @ApiOperation({ summary: 'Libera o login travado por senha errada' })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(...SUPER_ADMIN_ROLES)
  @Delete(':id/login-lock')
  async liberarLogin(@Param('id') id: string) {
    return this.userService.liberarLogin(id);
  }

  @ApiOperation({
    summary: 'Exclui a conta de vez (só dev, só conta sem histórico)',
  })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.DEV)
  @Delete(':id')
  async excluir(@Param('id') id: string, @Req() req: any) {
    return this.userService.excluir(id, req.user.userId);
  }

  @ApiOperation({ summary: 'Edit user' })
  @UseGuards(JwtAuthGuard)
  @Put(':id')
  async update(
    @Param('id') id: string,
    @Body() data: UserDTO,
    @Req() req: any,
  ) {
    return this.userService.update(id, data, req.user?.userId);
  }

  @ApiOperation({ summary: 'Edit user' })
  @Post(':id/profile-photo')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'Arquivo de foto de perfil do usuário',
    type: 'file',
  })
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: FOTO_MAXIMA_BYTES } }),
  )
  async setProfilePhoto(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    // antes do upload: conferindo só depois, qualquer autenticado subia arquivo
    // para o storage com o id de outra pessoa e só então levava o 403
    conferirFoto(file);
    await this.userService.assertPodeTrocarFoto(req.user?.userId, id);

    // reaproveita o util para não duplicar o cacheControl e o versionamento da URL
    const { url } = await uploadImageFirebase(
      file,
      caminhoDaFoto(id, file),
      LADO_DA_FOTO,
    );

    await this.userService.setProfilePhoto(id, url, req.user?.userId);
    return { message: 'Foto de perfil atualizada com sucesso' };
  }
}
