import 'reflect-metadata';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { loadAppConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  const config = loadAppConfig();
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log'],
    rawBody: true,
  });

  app.setGlobalPrefix('api/v1');
  app.use(cookieParser());
  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );

  const faviconSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">` +
    `<rect width="64" height="64" rx="14" fill="#06070B"/>` +
    `<path d="M11 52V24L25 11H39L53 24V52H41L36 44H28L23 52H11Z" stroke="#F97316" stroke-width="2.5" stroke-linejoin="round"/>` +
    `<path d="M23 52V24L28 19H36L41 24V52" stroke="#F97316" stroke-width="2.2" stroke-linejoin="round"/>` +
    `<path d="M28 19V44M36 19V44M11 24H23M41 24H53M11 33.3H23M41 33.3H53M11 42.6H23M41 42.6H53M23 31.8L28 27.3H36L41 31.8M23 41.2L28 35.6H36L41 41.2" stroke="#F97316" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`;
  const encodedFavicon = `data:image/svg+xml;utf8,${encodeURIComponent(faviconSvg)}`;

  const openApiConfig = new DocumentBuilder()
    .setTitle('DeployForge API')
    .setDescription(
      'Control-plane REST and SSE API for developer accounts, revocable cookie sessions, project ownership, GitHub App OAuth, immutable deployment preparation, Jenkins/BuildKit image builds, Trivy vulnerability scans, and smoke-verified artifacts.',
    )
    .setVersion('4.0.0')
    .addCookieAuth(config.sessionCookieName)
    .build();

  const document = SwaggerModule.createDocument(app, openApiConfig);
  SwaggerModule.setup('api/v1/docs', app, document, {
    jsonDocumentUrl: 'api/v1/docs-json',
    customSiteTitle: 'DeployForge',
    customfavIcon: encodedFavicon,
    customCss:
      '.swagger-ui .topbar { background-color: #090b11; border-bottom: 1px solid rgba(148,163,184,0.16); } .swagger-ui .topbar .download-url-wrapper input { background: #10141f; color: #f4f6fb; border-color: rgba(148,163,184,0.22); }',
  });

  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  Logger.log(`DeployForge API listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
