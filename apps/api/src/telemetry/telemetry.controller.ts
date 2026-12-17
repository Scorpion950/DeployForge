import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  type CloudWatchMonitoringStatusDto,
  type MonitoringTimeRange,
  type OperatorOverviewResponseDto,
  type ProjectMonitoringResponseDto,
  type UpdateMonitoringPreferencesInput,
  UpdateMonitoringPreferencesSchema,
} from '@deployforge/contracts';
import { DeployTarget } from '@deployforge/database';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { OperatorGuard } from '../auth/operator.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { TelemetryService } from './telemetry.service';

@ApiTags('Monitoring & Telemetry')
@Controller()
@UseGuards(SessionAuthGuard, SharedRateLimitGuard)
export class TelemetryController {
  constructor(@Inject(TelemetryService) private readonly telemetryService: TelemetryService) {}

  private parseRange(raw?: string): MonitoringTimeRange {
    return raw === '24h' ? '24h' : '1h';
  }

  @Get('projects/:id/monitoring')
  @RateLimitPolicy('read')
  @ApiOperation({
    summary: 'Get owner-scoped runtime health, metric series, release markers, and CloudWatch status',
  })
  @ApiOkResponse({ description: 'Project monitoring overview' })
  getProjectMonitoring(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Query('target') target?: string,
    @Query('range') range?: string,
  ): Promise<ProjectMonitoringResponseDto> {
    const deployTarget = target?.toUpperCase() === 'AWS' ? DeployTarget.AWS : DeployTarget.LOCAL;
    return this.telemetryService.getProjectMonitoring({
      userId: request.currentUser!.id,
      projectId: id,
      target: deployTarget,
      range: this.parseRange(range),
    });
  }

  @Post('projects/:id/monitoring/cloudwatch')
  @UseGuards(CsrfGuard)
  @RateLimitPolicy('mutation')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Toggle opt-in CloudWatch metrics/logs collection for a provisioned AWS project environment',
  })
  @ApiOkResponse({ description: 'Updated CloudWatch observability settings' })
  updateCloudWatchPreferences(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateMonitoringPreferencesSchema))
    body: UpdateMonitoringPreferencesInput,
  ): Promise<CloudWatchMonitoringStatusDto> {
    return this.telemetryService.updateCloudWatchPreferences(request.currentUser!.id, id, body);
  }

  @Get('operator/overview')
  @UseGuards(OperatorGuard)
  @RateLimitPolicy('read')
  @ApiOperation({
    summary: 'Get operator-only platform readiness, API percentiles, worker heartbeats, queue depth, and deployment stats',
  })
  @ApiOkResponse({ description: 'Operator platform health overview' })
  getOperatorOverview(
    @Query('range') range?: string,
  ): Promise<OperatorOverviewResponseDto> {
    return this.telemetryService.getOperatorOverview(this.parseRange(range));
  }
}
