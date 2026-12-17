import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { AllExceptionsFilter } from './common/http-exception.filter';
import { SafeLoggerInterceptor } from './common/safe-logger.interceptor';
import { loadAppConfig } from './config/app-config';
import { CryptoModule } from './crypto/crypto.module';
import { DeploymentsModule } from './deployments/deployments.module';
import { GitHubModule } from './github/github.module';
import { HealthModule } from './health/health.module';
import { InfraModule } from './infra/infra.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProjectsModule } from './projects/projects.module';
import { QueueModule } from './queue/queue.module';
import { RequestMetricsInterceptor } from './telemetry/request-metrics.interceptor';
import { TelemetryModule } from './telemetry/telemetry.module';

@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      useFactory: () => {
        const config = loadAppConfig();
        return [
          {
            ttl: config.authRateLimitTtlMs,
            limit: config.authRateLimitMax,
          },
        ];
      },
    }),
    PrismaModule,
    CryptoModule,
    QueueModule,
    AuthModule,
    ProjectsModule,
    AuditModule,
    NotificationsModule,
    GitHubModule,
    DeploymentsModule,
    InfraModule,
    TelemetryModule,
    HealthModule,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: AllExceptionsFilter,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: SafeLoggerInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestMetricsInterceptor,
    },
  ],
})
export class AppModule {}
