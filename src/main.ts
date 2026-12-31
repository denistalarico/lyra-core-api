import { ClientAreaPublicBrandingService } from './modules/client-area/services/client-area-public-branding.service';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { buildCorsDelegate } from './config/cors.config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  app.enableShutdownHooks();

  // SEC-02 — nginx on the same host is the only proxy. Trusting loopback
  // makes `req.ip` the address nginx appended to X-Forwarded-For; entries a
  // client adds before it, or headers from a non-loopback peer, are ignored.
  app.set('trust proxy', 'loopback');

  const clientAreaBranding = app.get(ClientAreaPublicBrandingService);
  app.enableCors(
    buildCorsDelegate(process.env, (origin) =>
      clientAreaBranding.isAllowedOrigin(origin),
    ),
  );

  // Use Nest's adapter-aware parsers so `rawBody: true` keeps the exact
  // request bytes required for Meta's X-Hub-Signature-256 validation.
  app.useBodyParser('json', { limit: '10mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '10mb' });

  app.setGlobalPrefix('api');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const host = process.env.HOST ?? '127.0.0.1';

  await app.listen(port, host);
}

void bootstrap();
