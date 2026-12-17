import { Module } from '@nestjs/common';
import { DeploymentsModule } from '../deployments/deployments.module';
import { ProjectsModule } from '../projects/projects.module';
import { RequestMetricsInterceptor } from './request-metrics.interceptor';
import { TelemetryController } from './telemetry.controller';
import { TelemetryService } from './telemetry.service';

@Module({
  imports: [ProjectsModule, DeploymentsModule],
  controllers: [TelemetryController],
  providers: [TelemetryService, RequestMetricsInterceptor],
  exports: [TelemetryService, RequestMetricsInterceptor],
})
export class TelemetryModule {}
