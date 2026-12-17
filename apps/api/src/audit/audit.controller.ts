import { Controller, Get, Inject, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuditLogListResponseDto } from '@deployforge/contracts';
import { AuditOutcome, DeployTarget } from '@deployforge/database';
import type { RequestWithAuth } from '../auth/auth.types';
import { OperatorGuard } from '../auth/operator.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from './audit.service';

@ApiTags('Audit')
@Controller()
@UseGuards(SessionAuthGuard, SharedRateLimitGuard)
@RateLimitPolicy('read')
export class AuditController {
  constructor(@Inject(AuditService) private readonly auditService: AuditService) {}

  private parseOutcome(raw?: string): AuditOutcome | undefined {
    const val = raw?.trim().toUpperCase();
    if (val === 'SUCCEEDED' || val === 'FAILED' || val === 'BLOCKED' || val === 'CANCELLED') {
      return val as AuditOutcome;
    }
    return undefined;
  }

  private parseDate(raw?: string): Date | undefined {
    if (!raw?.trim()) return undefined;
    const d = new Date(raw.trim());
    return Number.isNaN(d.getTime()) ? undefined : d;
  }

  @Get('projects/:id/activity')
  @ApiOperation({ summary: 'List owner-scoped activity and operational decisions for one project' })
  @ApiOkResponse({ description: 'Paginated project activity items' })
  listProjectActivity(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Query('action') action?: string,
    @Query('outcome') outcome?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<AuditLogListResponseDto> {
    return this.auditService.listProjectActivity({
      ownerId: request.currentUser!.id,
      projectId: id,
      action: action?.trim() || undefined,
      outcome: this.parseOutcome(outcome),
      from: this.parseDate(from),
      to: this.parseDate(to),
      cursor: cursor?.trim() || undefined,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    });
  }

  @Get('operator/audit')
  @UseGuards(OperatorGuard)
  @ApiOperation({ summary: 'List platform-wide security and operational audit records (operator-only)' })
  @ApiOkResponse({ description: 'Paginated platform audit items' })
  listPlatformAudit(
    @Query('projectId') projectId?: string,
    @Query('action') action?: string,
    @Query('outcome') outcome?: string,
    @Query('target') target?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<AuditLogListResponseDto> {
    const deployTarget =
      target?.toUpperCase() === 'AWS'
        ? DeployTarget.AWS
        : target?.toUpperCase() === 'LOCAL'
          ? DeployTarget.LOCAL
          : undefined;
    return this.auditService.listPlatformAudit({
      projectId: projectId?.trim() || undefined,
      action: action?.trim() || undefined,
      outcome: this.parseOutcome(outcome),
      target: deployTarget,
      from: this.parseDate(from),
      to: this.parseDate(to),
      cursor: cursor?.trim() || undefined,
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    });
  }
}
