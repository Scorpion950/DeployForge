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
  });

  app.setGlobalPrefix('api/v1');
  app.use(cookieParser());
  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );

  const openApiConfig = new DocumentBuilder()
    .setTitle('DeployForge Platform API')
    .setDescription(
      'Brick 1 API for accounts, revocable cookie sessions, project ownership CRUD, and health probes.',
    )
    .setVersion('1.0.0')
    .addCookieAuth(config.sessionCookieName)
    .build();

  const document = SwaggerModule.createDocument(app, openApiConfig);
  SwaggerModule.setup('api/v1/docs', app, document, {
    jsonDocumentUrl: 'api/v1/docs-json',
  });

  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  Logger.log(`DeployForge API listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
