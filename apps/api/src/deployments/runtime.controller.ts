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
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  type DeployArtifactInput,
  DeployArtifactSchema,
  type DeployFromPreparedResponseDto,
  type DeployPreparedInput,
  DeployPreparedSchema,
  type DeploymentReleaseDto,
  type LocalRuntimeDetailResponseDto,
  type ProjectAutomationDetailResponseDto,
  type ProjectAutomationRuleDto,
  type ReleaseHistoryResponseDto,
  type ResumeAutomationRuleInput,
  ResumeAutomationRuleSchema,
  type RetireReleaseInput,
  RetireReleaseSchema,
  type RollbackReleaseInput,
  RollbackReleaseSchema,
  type RuntimeLifecycleActionInput,
  RuntimeLifecycleActionSchema,
  type RuntimeLogsResponseDto,
  type RuntimeOperationDto,
  type RuntimeOperationResponseDto,
  type UpdateAutomationRuleInput,
  UpdateAutomationRuleSchema,
} from '@deployforge/contracts';
import { DeployTarget, RuntimeOperationType } from '@deployforge/database';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { QueueService } from '../queue/queue.service';
import { GitHubWebhookService } from './github-webhook.service';
import { RuntimeService } from './runtime.service';

@ApiTags('Local Runtime Deployments & Lifecycle')
@Controller('projects/:id')
@UseGuards(SessionAuthGuard, SharedRateLimitGuard)
@RateLimitPolicy('read')
export class RuntimeController {
  constructor(
    @Inject(RuntimeService) private readonly runtimeService: RuntimeService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(GitHubWebhookService) private readonly githubWebhookService: GitHubWebhookService,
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
    if (!raw) {
      return 0;
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  @Post('deployments/deploy')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Build from a reviewed prepared LOCAL snapshot and automatically deploy it to the isolated local Docker runtime and Nginx app gateway',
  })
  @ApiCreatedResponse({ description: 'Build run, operation, and runtime state created' })
  @ApiBadRequestResponse({ description: 'Invalid snapshot or unsupported target' })
  @ApiConflictResponse({ description: 'Active run/operation or conflicting idempotency key' })
  @ApiForbiddenResponse({ description: 'Repository not authorized or CSRF invalid' })
  deployFromPrepared(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(DeployPreparedSchema)) body: DeployPreparedInput,
  ): Promise<DeployFromPreparedResponseDto> {
    return this.runtimeService.deployFromPrepared(request.currentUser!.id, id, body);
  }

  @Get('runtime')
  @ApiOperation({
    summary: 'Get current application runtime state (LOCAL or AWS), active/recent operations, events, and logs',
  })
  @ApiOkResponse({ description: 'Current runtime state and metadata' })
  @ApiNotFoundResponse({ description: 'Project not found' })
  getRuntime(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Query('target') target?: string,
  ): Promise<LocalRuntimeDetailResponseDto> {
    const deployTarget =
      target?.toUpperCase() === 'AWS' ? DeployTarget.AWS : DeployTarget.LOCAL;
    return this.runtimeService.getRuntimeDetail(
      request.currentUser!.id,
      id,
      deployTarget,
    );
  }

  @Post('runtime/deploy-artifact')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Deploy an existing verified, scan-passed, smoke-tested immutable OCI image digest to the local runtime',
  })
  @ApiOkResponse({ description: 'Accepted runtime deploy operation' })
  deployExistingArtifact(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(DeployArtifactSchema)) body: DeployArtifactInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.deployExistingArtifact(
      request.currentUser!.id,
      id,
      body,
      RuntimeOperationType.DEPLOY,
    );
  }

  @Post('runtime/redeploy')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Safely redeploy an eligible verified image over the project’s stable local URL',
  })
  redeployExistingArtifact(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(DeployArtifactSchema)) body: DeployArtifactInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.deployExistingArtifact(
      request.currentUser!.id,
      id,
      body,
      RuntimeOperationType.REDEPLOY,
    );
  }

  @Post('runtime/start')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Start a stopped local application runtime using its approved artifact' })
  startRuntime(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RuntimeLifecycleActionSchema)) body: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.triggerLifecycleOperation(
      request.currentUser!.id,
      id,
      'START',
      body,
    );
  }

  @Post('runtime/stop')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Withdraw routing traffic and gracefully stop the local runtime' })
  stopRuntime(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RuntimeLifecycleActionSchema)) body: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.triggerLifecycleOperation(
      request.currentUser!.id,
      id,
      'STOP',
      body,
    );
  }

  @Post('runtime/restart')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Restart the local runtime container cleanly without rebuilding' })
  restartRuntime(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RuntimeLifecycleActionSchema)) body: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.triggerLifecycleOperation(
      request.currentUser!.id,
      id,
      'RESTART',
      body,
    );
  }

  @Post('runtime/remove')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Withdraw route and remove managed runtime containers/network while preserving build history',
  })
  removeRuntime(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RuntimeLifecycleActionSchema)) body: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.triggerLifecycleOperation(
      request.currentUser!.id,
      id,
      'REMOVE',
      body,
    );
  }

  @Post('runtime/refresh')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Refresh remote AWS runtime status, rediscover current EC2 public IP, and re-verify Nginx reachability',
  })
  refreshRuntime(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(RuntimeLifecycleActionSchema)) body: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.triggerLifecycleOperation(
      request.currentUser!.id,
      id,
      'REFRESH',
      body,
    );
  }

  @Get('releases')
  @ApiOperation({ summary: 'List immutable deployment release history for the selected target' })
  @ApiOkResponse({ description: 'Paginated chronological release history and active serving identity' })
  listReleases(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Query('target') target?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<ReleaseHistoryResponseDto> {
    const deployTarget = target?.toUpperCase() === 'AWS' ? DeployTarget.AWS : DeployTarget.LOCAL;
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    return this.runtimeService.listReleases(request.currentUser!.id, id, deployTarget, {
      cursor: cursor?.trim() || undefined,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
  }

  @Post('releases/:releaseId/rollback')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Roll back to an eligible retained release without rebuilding' })
  rollbackRelease(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('releaseId') releaseId: string,
    @Body(new ZodValidationPipe(RollbackReleaseSchema)) body: RollbackReleaseInput,
  ): Promise<RuntimeOperationResponseDto> {
    return this.runtimeService.rollbackToRelease(request.currentUser!.id, id, releaseId, body);
  }

  @Post('releases/:releaseId/retire')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Retire rollback eligibility for a non-active release to allow ECR cleanup' })
  retireRelease(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('releaseId') releaseId: string,
    @Body(new ZodValidationPipe(RetireReleaseSchema)) body: RetireReleaseInput,
  ): Promise<DeploymentReleaseDto> {
    return this.runtimeService.retireReleaseEligibility(request.currentUser!.id, id, releaseId, body);
  }

  @Get('automation')
  @ApiOperation({ summary: 'Get GitHub push auto-deploy rules and recent webhook delivery receipts' })
  getAutomation(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<ProjectAutomationDetailResponseDto> {
    return this.githubWebhookService.getAutomationDetail(request.currentUser!.id, id);
  }

  @Post('automation')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enable, configure, or disable branch push automation for LOCAL or AWS' })
  updateAutomation(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateAutomationRuleSchema)) body: UpdateAutomationRuleInput,
  ): Promise<ProjectAutomationRuleDto> {
    return this.githubWebhookService.updateAutomationRule(request.currentUser!.id, id, body);
  }

  @Post('automation/resume')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Explicitly resume paused branch push automation after review' })
  resumeAutomation(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ResumeAutomationRuleSchema)) body: ResumeAutomationRuleInput,
  ): Promise<ProjectAutomationRuleDto> {
    return this.githubWebhookService.resumeAutomationRule(request.currentUser!.id, id, body);
  }

  @Get('runtime/operations/:opId')
  @ApiOperation({ summary: 'Get persisted state of a runtime lifecycle operation' })
  getOperation(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('opId') opId: string,
  ): Promise<RuntimeOperationDto> {
    return this.runtimeService.getOperation(request.currentUser!.id, id, opId);
  }

  @Post('runtime/operations/:opId/cancel')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel an active or queued runtime operation where supported' })
  cancelOperation(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('opId') opId: string,
  ): Promise<RuntimeOperationDto> {
    return this.runtimeService.cancelOperation(request.currentUser!.id, id, opId);
  }

  @Get('runtime/logs')
  @ApiOperation({ summary: 'Retrieve persisted redacted container runtime stdout/stderr logs' })
  async getRuntimeLogs(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Query('afterSeq') afterSeq?: string,
    @Query('stream') stream?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('target') target?: string,
  ): Promise<RuntimeLogsResponseDto> {
    const parsedAfter = afterSeq ? Number.parseInt(afterSeq, 10) : 0;
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    const deployTarget =
      target?.toUpperCase() === 'AWS' ? DeployTarget.AWS : DeployTarget.LOCAL;
    const logs = await this.runtimeService.listRuntimeLogs(request.currentUser!.id, id, {
      afterSeq: Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0,
      stream: stream?.trim() || undefined,
      search: search?.trim() || undefined,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      target: deployTarget,
    });
    return { logs };
  }

  @Get('runtime/events/stream')
  @ApiOperation({
    summary: 'Stream real-time runtime state (LOCAL or AWS), operation events, and runtime logs over SSE',
  })
  @ApiProduces('text/event-stream')
  async streamRuntimeEvents(
    @Req() request: RequestWithAuth,
    @Res() response: Response,
    @Param('id') id: string,
    @Query('lastEventId') queryLastEventId?: string,
    @Query('afterSeq') queryAfterSeq?: string,
    @Query('afterLogSeq') queryAfterLogSeq?: string,
    @Query('target') target?: string,
  ): Promise<void> {
    const userId = request.currentUser!.id;
    const deployTarget =
      target?.toUpperCase() === 'AWS' ? DeployTarget.AWS : DeployTarget.LOCAL;
    await this.runtimeService.getRuntimeStreamDelta(userId, id, 0, 0, deployTarget);

    let lastSentSeq = this.parseSeqParam(
      request.headers['last-event-id'],
      queryLastEventId,
      queryAfterSeq,
    );
    let lastSentLogSeq = this.parseSeqParam(undefined, undefined, queryAfterLogSeq);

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
          const delta = await this.runtimeService.getRuntimeStreamDelta(
            userId,
            id,
            lastSentSeq,
            lastSentLogSeq,
            deployTarget,
          );

          for (const event of delta.events) {
            lastSentSeq = event.seq;
            writeFrame(
              `id: ${event.seq}\nevent: operation-event\ndata: ${JSON.stringify(event)}\n\n`,
            );
          }

          for (const logEntry of delta.logs) {
            lastSentLogSeq = logEntry.seq;
            writeFrame(
              `event: runtime-log\ndata: ${JSON.stringify(logEntry)}\n\n`,
            );
          }

          const sig = `${delta.runtime?.observedState ?? 'NONE'}:${delta.runtime?.healthStatus ?? ''}:${delta.runtime?.activeGeneration ?? 0}:${delta.runtime?.activeSlot ?? ''}:${delta.runtime?.servingReleaseId ?? ''}:${delta.runtime?.lastAttemptOutcome ?? ''}:${delta.runtime?.updatedAt ?? ''}:${delta.activeOperation?.id ?? ''}:${delta.activeOperation?.status ?? ''}:${delta.activeOperation?.phase ?? ''}`;
          if (sig !== lastStateSignature) {
            lastStateSignature = sig;
            writeFrame(
              `event: runtime-state\ndata: ${JSON.stringify({
                runtime: delta.runtime,
                activeOperation: delta.activeOperation,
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

      unsubscribe = this.queueService.subscribeToRuntimeEvents((n) => {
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
