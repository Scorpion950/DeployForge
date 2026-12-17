import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  type ApproveInfraPlanInput,
  ApproveInfraPlanSchema,
  type DeleteEcrImagesInput,
  DeleteEcrImagesSchema,
  type EcrImageInventoryResponseDto,
  type EstimateInfraCostInput,
  EstimateInfraCostSchema,
  type ExecuteInfraPlanInput,
  ExecuteInfraPlanSchema,
  type InfraCostEstimateDto,
  type InfraEnvironmentDetailResponseDto,
  type InfraEnvironmentDto,
  type InfraOperationDto,
  type InfraOperationResponseDto,
  type InfraPlanDto,
  type LinkPendingAwsDeployInput,
  LinkPendingAwsDeploySchema,
  type PendingAwsDeploymentDto,
  type QueueInfraOperationInput,
  QueueInfraOperationSchema,
  type RejectInfraPlanInput,
  RejectInfraPlanSchema,
  type SaveInfraConfigInput,
  SaveInfraConfigSchema,
} from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { QueueService } from '../queue/queue.service';
import { InfraService } from './infra.service';

@ApiTags('AWS Infrastructure Planning, Approval & Provisioning')
@Controller('projects/:id/infrastructure')
@UseGuards(SessionAuthGuard, SharedRateLimitGuard)
@RateLimitPolicy('read')
export class InfraController {
  constructor(
    @Inject(InfraService) private readonly infraService: InfraService,
    @Inject(QueueService) private readonly queueService: QueueService,
  ) {}

  private parseSeqParam(
    headerValue: string | string[] | undefined,
    queryLastEventId?: string,
    queryAfterSeq?: string,
  ): number {
    const raw =
      (Array.isArray(headerValue) ? headerValue[0] : headerValue) ??
      queryLastEventId ??
      queryAfterSeq;
    if (!raw) return 0;
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  @Get()
  @ApiOperation({
    summary:
      'Get AWS infrastructure readiness, configuration, pending review plan, verified resources, and audit events',
  })
  @ApiOkResponse({ description: 'Sanitized project infrastructure detail' })
  @ApiNotFoundResponse({ description: 'Project not found' })
  getEnvironmentDetail(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<InfraEnvironmentDetailResponseDto> {
    return this.infraService.getEnvironmentDetail(request.currentUser!.id, id);
  }

  @Post('estimate')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Calculate ap-south-1 short demo and 730h monthly cost estimates without AWS calls',
  })
  estimateCost(
    @Body(new ZodValidationPipe(EstimateInfraCostSchema)) body: EstimateInfraCostInput,
  ): InfraCostEstimateDto {
    return this.infraService.estimateCost(body);
  }

  @Put('config')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Save normalized AWS Mumbai configuration and operator preflight confirmations',
  })
  @ApiBadRequestResponse({ description: 'Invalid CIDR, AZ, instance type, or config' })
  @ApiConflictResponse({ description: 'Operation already in progress' })
  @ApiForbiddenResponse({ description: 'Missing CSRF token' })
  saveConfig(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(SaveInfraConfigSchema)) body: SaveInfraConfigInput,
  ): Promise<InfraEnvironmentDto> {
    return this.infraService.saveConfig(request.currentUser!.id, id, body);
  }

  @Post('plan')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Queue a non-destructive Terraform plan for review' })
  @ApiConflictResponse({ description: 'AWS disabled, active cap reached, or operation running' })
  requestPlan(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QueueInfraOperationSchema)) body: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return this.infraService.queueReadOrPlanOperation(
      request.currentUser!.id,
      id,
      'PLAN',
      body.idempotencyKey,
    );
  }

  @Post('drift-check')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Queue a read-only refresh-only drift check against provisioned AWS resources',
  })
  requestDriftCheck(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QueueInfraOperationSchema)) body: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return this.infraService.queueReadOrPlanOperation(
      request.currentUser!.id,
      id,
      'DRIFT_CHECK',
      body.idempotencyKey,
    );
  }

  @Post('reconcile-plan')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Generate a fresh reviewable reconciliation plan after drift or interruption',
  })
  requestReconcilePlan(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QueueInfraOperationSchema)) body: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return this.infraService.queueReadOrPlanOperation(
      request.currentUser!.id,
      id,
      'RECONCILE_PLAN',
      body.idempotencyKey,
    );
  }

  @Post('destroy-plan')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Generate a scoped Terraform destroy plan for review without deleting anything yet',
  })
  requestDestroyPlan(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QueueInfraOperationSchema)) body: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return this.infraService.queueReadOrPlanOperation(
      request.currentUser!.id,
      id,
      'DESTROY_PLAN',
      body.idempotencyKey,
    );
  }

  @Post('plans/:planId/approve')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Authorize a single-use approval binding an operator to a specific immutable Terraform plan',
  })
  @ApiForbiddenResponse({ description: 'Authorized infrastructure operator role required' })
  approvePlan(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('planId') planId: string,
    @Body(new ZodValidationPipe(ApproveInfraPlanSchema)) body: ApproveInfraPlanInput,
  ): Promise<InfraPlanDto> {
    return this.infraService.approvePlan(request.currentUser!.id, id, planId, body);
  }

  @Post('plans/:planId/reject')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a reviewed Terraform plan with an audit reason' })
  rejectPlan(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('planId') planId: string,
    @Body(new ZodValidationPipe(RejectInfraPlanSchema)) body: RejectInfraPlanInput,
  ): Promise<InfraPlanDto> {
    return this.infraService.rejectPlan(request.currentUser!.id, id, planId, body);
  }

  @Post('plans/:planId/execute')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Consume an approved single-use plan atomically and queue Terraform apply or scoped destroy execution',
  })
  executePlan(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('planId') planId: string,
    @Body(new ZodValidationPipe(ExecuteInfraPlanSchema)) body: ExecuteInfraPlanInput,
  ): Promise<InfraOperationResponseDto> {
    return this.infraService.executeApprovedPlan(
      request.currentUser!.id,
      id,
      planId,
      body,
    );
  }

  @Post('operations/:opId/cancel')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a queued or active infrastructure operation where safe' })
  cancelOperation(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('opId') opId: string,
  ): Promise<InfraOperationDto> {
    return this.infraService.cancelOperation(request.currentUser!.id, id, opId);
  }

  @Post('pending-deploy')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Link a reviewed AWS prepared snapshot to resume once after provisioning succeeds',
  })
  linkPendingDeploy(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(LinkPendingAwsDeploySchema)) body: LinkPendingAwsDeployInput,
  ): Promise<PendingAwsDeploymentDto> {
    return this.infraService.linkPendingAwsDeployment(request.currentUser!.id, id, body);
  }

  @Post('pending-deploy/:pendingId/cancel')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a pending AWS deployment link before auto-resume' })
  cancelPendingDeploy(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('pendingId') pendingId: string,
  ): Promise<PendingAwsDeploymentDto> {
    return this.infraService.cancelPendingAwsDeployment(
      request.currentUser!.id,
      id,
      pendingId,
    );
  }

  @Get('ecr-images')
  @ApiOperation({
    summary: 'List private ECR images classified by active runtime, prior recovery, retained, or unrecognized status',
  })
  getEcrImages(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<EcrImageInventoryResponseDto> {
    return this.infraService.listEcrInventory(request.currentUser!.id, id);
  }

  @Post('ecr-images/delete')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Delete an explicit reviewed set of non-protected ECR digests with operator authorization',
  })
  deleteEcrImages(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(DeleteEcrImagesSchema)) body: DeleteEcrImagesInput,
  ): Promise<{ deletedDigests: string[]; inventory: EcrImageInventoryResponseDto }> {
    return this.infraService.deleteEcrImages(request.currentUser!.id, id, body);
  }

  @Get('events/stream')
  @ApiOperation({
    summary: 'Stream real-time AWS infrastructure status, plan readiness, and operation events over SSE',
  })
  @ApiProduces('text/event-stream')
  async streamInfraEvents(
    @Req() request: RequestWithAuth,
    @Res() response: Response,
    @Param('id') id: string,
    @Query('lastEventId') queryLastEventId?: string,
    @Query('afterSeq') queryAfterSeq?: string,
  ): Promise<void> {
    const userId = request.currentUser!.id;
    await this.infraService.getInfraStreamDelta(userId, id, 0);

    let lastSentSeq = this.parseSeqParam(
      request.headers['last-event-id'],
      queryLastEventId,
      queryAfterSeq,
    );

    response.status(HttpStatus.OK);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    await new Promise<void>((resolve) => {
      let closed = false;
      let flushing = false;
      let pendingFlush = false;
      let lastStateSignature = '';
      let pollTimer: NodeJS.Timeout | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (pollTimer) clearInterval(pollTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (unsubscribe) unsubscribe();
        if (!response.writableEnded) response.end();
        resolve();
      };

      const writeFrame = (chunk: string) => {
        if (!closed && !response.writableEnded) {
          response.write(chunk);
        }
      };

      const flushUpdates = async () => {
        if (closed) return;
        if (flushing) {
          pendingFlush = true;
          return;
        }
        flushing = true;
        try {
          const delta = await this.infraService.getInfraStreamDelta(userId, id, lastSentSeq);
          for (const event of delta.events) {
            lastSentSeq = event.seq;
            writeFrame(
              `id: ${event.seq}\nevent: infra-event\ndata: ${JSON.stringify(event)}\n\n`,
            );
          }
          const sig = `${delta.environment?.status ?? 'NONE'}:${delta.environment?.driftDetected ? '1' : '0'}:${delta.environment?.updatedAt ?? ''}:${delta.activeOperation?.id ?? ''}:${delta.activeOperation?.status ?? ''}:${delta.activeOperation?.phase ?? ''}:${delta.pendingPlan?.id ?? ''}:${delta.pendingPlan?.approvalStatus ?? ''}`;
          if (sig !== lastStateSignature) {
            lastStateSignature = sig;
            writeFrame(
              `event: infra-state\ndata: ${JSON.stringify({
                environment: delta.environment,
                activeOperation: delta.activeOperation,
                pendingPlan: delta.pendingPlan,
              })}\n\n`,
            );
          }
        } catch {
          cleanup();
        } finally {
          flushing = false;
          if (pendingFlush && !closed) {
            pendingFlush = false;
            void flushUpdates();
          }
        }
      };

      request.on('close', cleanup);
      response.on('close', cleanup);

      unsubscribe = this.queueService.subscribeToInfraEvents((n) => {
        if (n.projectId === id) {
          void flushUpdates();
        }
      });

      const pollMs = Math.max(250, Number(process.env.SSE_POLL_INTERVAL_MS || 850));
      pollTimer = setInterval(() => void flushUpdates(), pollMs);
      pollTimer.unref();

      heartbeatTimer = setInterval(() => writeFrame(': keepalive\n\n'), 15_000);
      heartbeatTimer.unref();

      void flushUpdates();
    });
  }
}
