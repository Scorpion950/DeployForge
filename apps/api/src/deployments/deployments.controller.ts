import {
  BadRequestException,
  Body,
  Controller,
  Delete,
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
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  type ApplicationConfigDto,
  type BuildArtifactDto,
  type BuildServiceStatusDto,
  type DeployTarget,
  DeployTargetSchema,
  type DeploymentRunDetailResponseDto,
  type DeploymentRunDto,
  type DeploymentRunListResponseDto,
  type DeploymentRunLogsResponseDto,
  isTerminalDeploymentRunStatus,
  type MessageResponseDto,
  type PreparedDeploymentDto,
  type PrepareDeploymentInput,
  type PreparedDeploymentListResponseDto,
  PrepareDeploymentSchema,
  type ProjectConfigWorkspaceDto,
  type ProjectVariableDto,
  type QueueDeploymentInput,
  QueueDeploymentSchema,
  type RetryDeploymentRunInput,
  RetryDeploymentRunSchema,
  type SaveAppConfigInput,
  SaveAppConfigSchema,
  type StartBuildInput,
  StartBuildSchema,
  type UpsertVariableInput,
  UpsertVariableSchema,
  type VulnerabilityScanResultDto,
} from '@deployforge/contracts';
import type { RequestWithAuth } from '../auth/auth.types';
import { CsrfGuard } from '../auth/csrf.guard';
import { SessionAuthGuard } from '../auth/session.guard';
import { RateLimitPolicy, SharedRateLimitGuard } from '../common/rate-limit.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { QueueService } from '../queue/queue.service';
import {
  ApplicationConfigDocDto,
  BuildServiceStatusDocDto,
  DeploymentRunDetailDocDto,
  DeploymentRunDocDto,
  DeploymentRunListDocDto,
  PrepareDeploymentBodyDto,
  PreparedDeploymentDocDto,
  PreparedDeploymentListDocDto,
  ProjectConfigWorkspaceDocDto,
  ProjectVariableDocDto,
  QueueDeploymentBodyDto,
  RetryDeploymentRunBodyDto,
  SaveAppConfigBodyDto,
  StartBuildBodyDto,
  UpsertVariableBodyDto,
} from './deployments.dtos';
import { DeploymentsService } from './deployments.service';

@ApiTags('Configuration, Deployment Preparation & Runs')
@Controller('projects/:id')
@UseGuards(SessionAuthGuard, SharedRateLimitGuard)
@RateLimitPolicy('read')
export class DeploymentsController {
  constructor(
    @Inject(DeploymentsService)
    private readonly deploymentsService: DeploymentsService,
    @Inject(QueueService)
    private readonly queueService: QueueService,
  ) {}

  private parseTarget(rawTarget?: string): DeployTarget {
    const parsed = DeployTargetSchema.safeParse(rawTarget || 'LOCAL');
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_TARGET',
        message: 'Target must be LOCAL or AWS.',
      });
    }
    return parsed.data;
  }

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

  @Get('config')
  @ApiOperation({ summary: 'Get target-scoped application configuration and masked environment variables' })
  @ApiOkResponse({ type: ProjectConfigWorkspaceDocDto })
  @ApiNotFoundResponse({ description: 'Project not found' })
  getConfig(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Query('target') target?: string,
  ): Promise<ProjectConfigWorkspaceDto> {
    return this.deploymentsService.getConfigWorkspace(
      request.currentUser!.id,
      id,
      this.parseTarget(target),
    );
  }

  @Put('config')
  @UseGuards(CsrfGuard)
  @ApiOperation({ summary: 'Save and version framework-specific application configuration for a target' })
  @ApiBody({ type: SaveAppConfigBodyDto })
  @ApiOkResponse({ type: ApplicationConfigDocDto })
  @ApiBadRequestResponse({ description: 'Invalid application configuration' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  saveConfig(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(SaveAppConfigSchema)) body: SaveAppConfigInput,
  ): Promise<ApplicationConfigDto> {
    return this.deploymentsService.saveAppConfig(request.currentUser!.id, id, body);
  }

  @Put('variables')
  @UseGuards(CsrfGuard)
  @ApiOperation({ summary: 'Create or replace an environment variable (secret values are encrypted at rest and never returned)' })
  @ApiBody({ type: UpsertVariableBodyDto })
  @ApiOkResponse({ type: ProjectVariableDocDto })
  @ApiBadRequestResponse({ description: 'Invalid variable payload' })
  upsertVariable(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpsertVariableSchema)) body: UpsertVariableInput,
  ): Promise<ProjectVariableDto> {
    return this.deploymentsService.upsertVariable(request.currentUser!.id, id, body);
  }

  @Delete('variables/:key')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete an environment variable from a target environment' })
  @ApiOkResponse({ description: 'Variable deleted' })
  async deleteVariable(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('key') key: string,
    @Query('target') target?: string,
  ): Promise<MessageResponseDto> {
    await this.deploymentsService.deleteVariable(
      request.currentUser!.id,
      id,
      this.parseTarget(target),
      key,
    );
    return { message: 'Environment variable deleted.' };
  }

  @Get('build-status')
  @ApiOperation({ summary: 'Get Jenkins build service availability and execution authorization policy for this project' })
  @ApiOkResponse({ type: BuildServiceStatusDocDto })
  getProjectBuildStatus(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<BuildServiceStatusDto> {
    return this.deploymentsService.getBuildServiceStatus(request.currentUser!.id, id);
  }

  @Post('deployments/prepare')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Recheck GitHub access, resolve current branch SHA, and save an immutable prepared deployment request',
  })
  @ApiBody({ type: PrepareDeploymentBodyDto })
  @ApiCreatedResponse({ type: PreparedDeploymentDocDto })
  @ApiBadRequestResponse({ description: 'Configuration missing or invalid payload' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  prepareDeployment(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PrepareDeploymentSchema)) body: PrepareDeploymentInput,
  ): Promise<PreparedDeploymentDto> {
    return this.deploymentsService.prepareDeployment(
      request.currentUser!.id,
      id,
      body,
    );
  }

  @Get('deployments')
  @ApiOperation({ summary: 'List immutable prepared deployment requests for a project' })
  @ApiOkResponse({ type: PreparedDeploymentListDocDto })
  async listDeployments(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<PreparedDeploymentListResponseDto> {
    const deployments = await this.deploymentsService.listPreparedDeployments(
      request.currentUser!.id,
      id,
    );
    return { deployments };
  }

  @Post('deployments/queue')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Queue an immutable prepared deployment snapshot into a persistent run with transactional outbox dispatch',
  })
  @ApiBody({ type: QueueDeploymentBodyDto })
  @ApiCreatedResponse({ type: DeploymentRunDocDto })
  @ApiConflictResponse({ description: 'Another run is active for this project/target or idempotency key conflicts' })
  @ApiNotFoundResponse({ description: 'Project or prepared deployment not found' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  queueDeployment(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QueueDeploymentSchema)) body: QueueDeploymentInput,
  ): Promise<DeploymentRunDto> {
    return this.deploymentsService.queueDeployment(
      request.currentUser!.id,
      id,
      body,
    );
  }

  @Get('runs')
  @ApiOperation({ summary: 'List deployment and build runs for a project' })
  @ApiOkResponse({ type: DeploymentRunListDocDto })
  @ApiNotFoundResponse({ description: 'Project not found' })
  async listRuns(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
  ): Promise<DeploymentRunListResponseDto> {
    const runs = await this.deploymentsService.listRuns(request.currentUser!.id, id);
    return { runs };
  }

  @Get('runs/:runId')
  @ApiOperation({ summary: 'Get deployment run details, stages, logs, artifact metadata, and vulnerability scan results' })
  @ApiOkResponse({ type: DeploymentRunDetailDocDto })
  @ApiNotFoundResponse({ description: 'Project or deployment run not found' })
  getRunDetail(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    return this.deploymentsService.getRunDetail(
      request.currentUser!.id,
      id,
      runId,
    );
  }

  @Post('runs/:runId/build')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Start an authorized Jenkins build for an eligible Ready for build run' })
  @ApiBody({ type: StartBuildBodyDto, required: false })
  @ApiOkResponse({ type: DeploymentRunDetailDocDto })
  @ApiConflictResponse({ description: 'Run is not Ready for build or another run is active' })
  @ApiForbiddenResponse({ description: 'Repository execution is not authorized or CSRF invalid' })
  startBuild(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Body(new ZodValidationPipe(StartBuildSchema)) body: StartBuildInput,
  ): Promise<DeploymentRunDetailResponseDto> {
    return this.deploymentsService.startBuild(
      request.currentUser!.id,
      id,
      runId,
      body,
    );
  }

  @Get('runs/:runId/logs')
  @ApiOperation({ summary: 'Retrieve persisted sanitized build logs for a run' })
  @ApiOkResponse({ description: 'Ordered sanitized build log entries' })
  async getRunLogs(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Query('afterSeq') afterSeq?: string,
    @Query('stage') stage?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ): Promise<DeploymentRunLogsResponseDto> {
    const parsedAfter = afterSeq ? Number.parseInt(afterSeq, 10) : 0;
    const parsedLimit = limit ? Number.parseInt(limit, 10) : undefined;
    const logs = await this.deploymentsService.listRunLogs(
      request.currentUser!.id,
      id,
      runId,
      {
        afterSeq: Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0,
        stage: stage?.trim() || undefined,
        search: search?.trim() || undefined,
        limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      },
    );
    return { logs };
  }

  @Get('runs/:runId/artifacts')
  @ApiOperation({ summary: 'Retrieve verified OCI image artifacts produced by a run' })
  @ApiOkResponse({ description: 'List of immutable image artifacts' })
  async getRunArtifacts(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
  ): Promise<{ artifacts: BuildArtifactDto[] }> {
    const artifacts = await this.deploymentsService.listRunArtifacts(
      request.currentUser!.id,
      id,
      runId,
    );
    return { artifacts };
  }

  @Get('runs/:runId/scans')
  @ApiOperation({ summary: 'Retrieve vulnerability scan results recorded for a run' })
  @ApiOkResponse({ description: 'List of Trivy vulnerability scan results' })
  async getRunScans(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
  ): Promise<{ scans: VulnerabilityScanResultDto[] }> {
    const scans = await this.deploymentsService.listRunScans(
      request.currentUser!.id,
      id,
      runId,
    );
    return { scans };
  }

  @Post('runs/:runId/cancel')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel a queued run or request cooperative cancellation for an active validation/build run' })
  @ApiOkResponse({ type: DeploymentRunDetailDocDto })
  @ApiConflictResponse({ description: 'Run has already reached a non-cancellable terminal status' })
  @ApiNotFoundResponse({ description: 'Project or deployment run not found' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  cancelRun(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    return this.deploymentsService.cancelRun(
      request.currentUser!.id,
      id,
      runId,
    );
  }

  @Post('runs/:runId/retry')
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a linked retry run using the same immutable prepared snapshot' })
  @ApiBody({ type: RetryDeploymentRunBodyDto })
  @ApiCreatedResponse({ type: DeploymentRunDocDto })
  @ApiConflictResponse({ description: 'Run is not retryable or another run is already active for this target' })
  @ApiNotFoundResponse({ description: 'Project or deployment run not found' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  retryRun(
    @Req() request: RequestWithAuth,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Body(new ZodValidationPipe(RetryDeploymentRunSchema)) body: RetryDeploymentRunInput,
  ): Promise<DeploymentRunDto> {
    return this.deploymentsService.retryRun(
      request.currentUser!.id,
      id,
      runId,
      body,
    );
  }

  @Get('runs/:runId/events/stream')
  @ApiOperation({ summary: 'Stream persisted deployment events, build stages, and incremental build logs over SSE' })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({ description: 'SSE stream of ordered deployment run events and build logs' })
  @ApiNotFoundResponse({ description: 'Project or deployment run not found' })
  async streamRunEvents(
    @Req() request: RequestWithAuth,
    @Res() response: Response,
    @Param('id') id: string,
    @Param('runId') runId: string,
    @Query('lastEventId') queryLastEventId?: string,
    @Query('afterSeq') queryAfterSeq?: string,
    @Query('afterLogSeq') queryAfterLogSeq?: string,
  ): Promise<void> {
    const userId = request.currentUser!.id;
    await this.deploymentsService.findRunForOwner(userId, id, runId);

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
      let lastRunSignature = '';
      let lastStagesSignature = '';
      let pollTimer: NodeJS.Timeout | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = () => {
        if (closed) {
          return;
        }
        closed = true;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        if (!response.writableEnded) {
          response.end();
        }
        resolve();
      };

      const writeFrame = (chunk: string) => {
        if (!closed && !response.writableEnded) {
          response.write(chunk);
        }
      };

      const flushUpdates = async () => {
        if (closed) {
          return;
        }
        if (flushing) {
          pendingFlush = true;
          return;
        }
        flushing = true;
        try {
          const { run, events, logs, stages } =
            await this.deploymentsService.getRunStreamDelta(
              userId,
              id,
              runId,
              lastSentSeq,
              lastSentLogSeq,
            );

          for (const event of events) {
            lastSentSeq = event.seq;
            writeFrame(
              `id: ${event.seq}\nevent: deployment-event\ndata: ${JSON.stringify(event)}\n\n`,
            );
          }

          for (const logEntry of logs) {
            lastSentLogSeq = logEntry.seq;
            writeFrame(
              `event: build-log\ndata: ${JSON.stringify(logEntry)}\n\n`,
            );
          }

          const stagesSignature = stages
            .map((s) => `${s.stage}:${s.status}:${s.durationMs ?? ''}`)
            .join('|');
          if (stagesSignature && stagesSignature !== lastStagesSignature) {
            lastStagesSignature = stagesSignature;
            writeFrame(`event: build-stages\ndata: ${JSON.stringify(stages)}\n\n`);
          }

          const signature = `${run.status}:${run.attemptNumber}:${run.buildAttemptNumber}:${run.jenkinsBuildNumber ?? ''}:${run.cancelRequestedAt ?? ''}:${run.updatedAt}`;
          if (signature !== lastRunSignature) {
            lastRunSignature = signature;
            writeFrame(`event: run-state\ndata: ${JSON.stringify(run)}\n\n`);
          }

          const isPreflightTerminalOnly =
            run.status === 'READY_FOR_BUILD' && !run.autoStartBuild;

          if (isTerminalDeploymentRunStatus(run.status) || isPreflightTerminalOnly) {
            writeFrame(`event: run-terminal\ndata: ${JSON.stringify(run)}\n\n`);
            cleanup();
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

      unsubscribe = this.queueService.subscribeToRunEvents((notification) => {
        if (notification.runId === runId) {
          void flushUpdates();
        }
      });

      const pollMs = Math.max(
        200,
        Number(process.env.SSE_POLL_INTERVAL_MS || 750),
      );
      pollTimer = setInterval(() => {
        void flushUpdates();
      }, pollMs);
      pollTimer.unref();

      heartbeatTimer = setInterval(() => {
        writeFrame(': keepalive\n\n');
      }, 15_000);
      heartbeatTimer.unref();

      void flushUpdates();
    });
  }
}
