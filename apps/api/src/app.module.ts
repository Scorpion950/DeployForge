import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module';
import { AllExceptionsFilter } from './common/http-exception.filter';
import { SafeLoggerInterceptor } from './common/safe-logger.interceptor';
import { loadAppConfig } from './config/app-config';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProjectsModule } from './projects/projects.module';
import { QueueModule } from './queue/queue.module';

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
    QueueModule,
    AuthModule,
    ProjectsModule,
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
  ],
})
export class AppModule {}
