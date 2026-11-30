import * as dotenv from 'dotenv';
import { origensPermitidas } from './common/origens';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ValidationPipe } from '@nestjs/common';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { initializeFirebase } from './firebase.config';
import { json, NextFunction, Request, Response, urlencoded } from 'express';
import { timingSafeEqual } from 'crypto';
import { iniciarMonitorDoProcesso } from './common/monitor-do-processo';

dotenv.config();
initializeFirebase();

const safeCompare = (value: string, expected: string): boolean => {
  const valueBuffer = Buffer.from(value) as any;
  const expectedBuffer = Buffer.from(expected) as any;

  return (
    valueBuffer.length === expectedBuffer.length &&
    timingSafeEqual(valueBuffer, expectedBuffer)
  );
};

const protectSwagger = (req: Request, res: Response, next: NextFunction) => {
  const swaggerPath =
    req.path === '/api' ||
    req.path.startsWith('/api/') ||
    req.path === '/api-json' ||
    req.path === '/api-yaml';

  if (!swaggerPath) return next();

  /**
   * Sem usuário e senha configurados, a documentação não existe. Até
   * 30/11/2026 valia `admin` / `!password@`, escritos aqui no código, e a
   * produção rodava sem as variáveis: o mapa inteiro da API ficava aberto a
   * quem lesse o repositório.
   */
  const expectedUsername = process.env.SWAGGER_USERNAME;
  const expectedPassword = process.env.SWAGGER_PASSWORD;
  if (!expectedUsername || !expectedPassword) {
    return res.status(404).send('Not Found');
  }

  const authorization = req.headers.authorization;

  if (authorization?.startsWith('Basic ')) {
    try {
      const credentials = Buffer.from(
        authorization.slice('Basic '.length),
        'base64',
      ).toString('utf8');
      const separator = credentials.indexOf(':');
      const username = credentials.slice(0, separator);
      const password = credentials.slice(separator + 1);

      if (
        separator > 0 &&
        safeCompare(username, expectedUsername) &&
        safeCompare(password, expectedPassword)
      ) {
        return next();
      }
    } catch {
      // The challenge below handles malformed credentials.
    }
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="Swagger documentation"');
  return res.status(401).send('Authentication required');
};

async function bootstrap() {
  // antes de tudo: a subida do app (Prisma, WhatsApp) também conta
  iniciarMonitorDoProcesso();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  /**
   * A API fica atrás de um proxy: sem isto, `req.ip` é o endereço dele
   * (`10.0.1.23`, o mesmo para todo mundo) e o registro de login guardava o
   * IP do proxy em vez do de quem entrou.
   *
   * `1` confia só no salto imediato: o IP vem da última entrada do
   * `X-Forwarded-For`, a que o proxy acrescenta. O que o cliente escrever
   * antes dela é ignorado — senão bastaria mandar o cabeçalho para forjar o IP.
   * Vale enquanto a API só for alcançável pelo proxy; com mais um salto na
   * frente (CDN), o número sobe.
   */
  app.set('trust proxy', 1);

  /**
   * Guarda o corpo cru junto do já interpretado.
   *
   * O PagBank e a Ton assinam os bytes exatos que enviaram; conferir a
   * assinatura sobre um JSON reserializado não funciona, porque
   * `JSON.stringify` reordena chaves e normaliza espaços. Sem isto, toda
   * notificação legítima seria recusada.
   *
   * Só para as rotas de notificação: guardar 50MB de corpo cru em memória em
   * toda requisição do sistema seria pagar caro por nada.
   */
  app.use(
    json({
      limit: '50mb',
      verify: (req: any, _res, buf) => {
        if (req.url?.startsWith('/webhooks/')) req.rawBody = buf;
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: '50mb' }));
  app.use(protectSwagger);

  // a pilha não se anuncia (`X-Powered-By: Express`)
  app.disable('x-powered-by');
  /**
   * Cabeçalhos de segurança, sem dependência nova: o navegador não adivinha
   * tipo de arquivo (um comprovante não vira script), a API não entra em
   * iframe e o HTTPS fica obrigatório para o navegador que já passou por aqui.
   */
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
    next();
  });

  const port = process.env.PORT;

  app.enableCors({
    // só o site (ver `origensPermitidas`)
    origin: origensPermitidas(),
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    // o token vai no cabeçalho, não em cookie: credencial do navegador não
    // tem o que fazer aqui
    credentials: false,
    // sem isto o navegador esconde o Content-Disposition do JS, e quem baixa um
    // arquivo (PDF do quadrante) não consegue ler o nome que o servidor mandou
    exposedHeaders: ['Content-Disposition'],
    // Quanto tempo o navegador guarda a resposta do preflight (OPTIONS). Sem
    // isto o Chrome guarda por 5s: quase toda troca de página, depois de uma
    // pausa, pedia permissão de novo antes de cada chamada — e esse pedido não
    // passa pelo interceptor de log. 2h é o teto do Chrome.
    maxAge: 7200,
  });

  const config = new DocumentBuilder()
    .setTitle('IC')
    .setDescription('The IC API description')
    .setVersion('0.1')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api', app, document);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalInterceptors(new LoggingInterceptor());

  await app.listen(port);
}
bootstrap();
