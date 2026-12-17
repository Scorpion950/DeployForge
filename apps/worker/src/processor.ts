import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { UnrecoverableError } from 'bullmq';
import {
  AWS_RUNTIME_OPERATION_JOB_NAME,
  type AwsRuntimeOperationJobPayload,
  BUILD_STAGE_NAME_VALUES,
  type BuildStageName as ContractBuildStageName,
  DEPLOYMENT_RUN_STATUS_LABELS,
  DEPLOYMENT_VALIDATE_JOB_NAME,
  type DeploymentHandoffSummaryDto,
  type DeploymentJobPayload,
  type GitHubPushIntentJobPayload,
  type PreparedConfigSnapshotDto,
  type PreparedVariableRefDto,
  type VulnerabilityFindingSummaryDto,
  buildLocalRuntimeHostname,
  buildLocalRuntimeUrl,
  formatStructuredLog,
  isTerminalDeploymentRunStatus,
  redactSensitiveText,
  validateConfigSnapshotForTarget,
} from '@deployforge/contracts';
import {
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  AutomationTriggerStatus,
  type BuildAttempt,
  BuildLogLevel,
  BuildStageName,
  BuildStageStatus,
  DeploymentEventLevel,
  DeploymentOutboxStatus,
  DeploymentReleaseSource,
  DeploymentRunStatus,
  DeployTarget,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  RuntimeDesiredState,
  RuntimeOperationStatus,
  RuntimeOperationType,
  RuntimeSlot,
  VulnerabilityPolicyOutcome,
  type DeploymentRun,
  type PrismaClient,
} from '@deployforge/database';
import type { ArtifactRegistry } from './artifact-registry';
import { buildStagedContextPlan } from './build-templates';
import {
  readGitHubPrivateKeyPem,
  type WorkerConfig,
} from './config';
import {
  decryptSecretEnvelope,
  verifyEncryptedSecretEnvelope,
} from './crypto';
import {
  PreflightError,
  sanitizeFailureMessage,
  type WorkerGitHubClient,
} from './github-preflight.client';
import type { BuildProvider } from './jenkins-build.provider';
import type { SmokeRunner } from './smoke-runner';
import { createTarGzBuffer, sanitizeTarballBuffer } from './tar-archive';
import { recordWorkerAudit, upsertWorkerNotification } from './telemetry-collector';

export type ProcessRunResult =
  | { outcome: 'ready_for_build'; attemptNumber: number }
  | { outcome: 'image_ready'; buildAttemptNumber: number; digest: string }
  | { outcome: 'running'; buildAttemptNumber: number; digest: string }
  | { outcome: 'cancelled' }
  | { outcome: 'timed_out' }
  | { outcome: 'ignored'; reason: string };

export interface ProcessorOptions {
  prisma: PrismaClient;
  githubClient: WorkerGitHubClient;
  buildProvider?: BuildProvider;
  artifactRegistry?: ArtifactRegistry;
  smokeRunner?: SmokeRunner;
  runtimeOrchestrator?: import('./runtime-orchestrator').RuntimeOrchestrator;
  config: WorkerConfig;
  buildPollIntervalMs?: number;
  enqueueAwsRuntimeOperation?: (params: {
    jobId: string;
    jobName: string;
    payload: AwsRuntimeOperationJobPayload;
  }) => Promise<void>;
  enqueueDeploymentValidation?: (params: {
    jobId: string;
    jobName: string;
    payload: DeploymentJobPayload;
  }) => Promise<void>;
  notifyEvent?: (runId: string, seq?: number) => Promise<void> | void;
  notifyRuntimeEvent?: (payload: {
    projectId: string;
    runtimeId: string;
    operationId?: string;
  }) => Promise<void> | void;
  notifyUserNotification?: (userId: string, notificationId: string) => Promise<void>;
  logger?: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

interface JenkinsBuildResultArtifact {
  digest: string;
  imageRepository: string;
  imageTag: string;
  imageReference: string;
  buildDurationMs: number;
  trivyVersion: string;
  trivyDbUpdatedAt?: string | null;
  scanCompleted: boolean;
  scanError: string | null;
}

interface TrivyJsonReport {
  Results?: Array<{
    Target?: string;
    Vulnerabilities?: Array<{
      VulnerabilityID?: string;
      PkgName?: string;
      Severity?: string;
      InstalledVersion?: string;
      FixedVersion?: string;
      Title?: string;
    }>;
  }>;
}

const MAX_LOG_LINES_PER_BUILD = 4000;

export class DeploymentValidationProcessor {
  private readonly prisma: PrismaClient;
  private readonly githubClient: WorkerGitHubClient;
  private readonly buildProvider?: BuildProvider;
  private readonly artifactRegistry?: ArtifactRegistry;
  private readonly smokeRunner?: SmokeRunner;
  private readonly runtimeOrchestrator?: import('./runtime-orchestrator').RuntimeOrchestrator;
  private readonly config: WorkerConfig;
  private readonly buildPollIntervalMs: number;
  private readonly enqueueAwsRuntimeOperation?: ProcessorOptions['enqueueAwsRuntimeOperation'];
  private readonly enqueueDeploymentValidation?: ProcessorOptions['enqueueDeploymentValidation'];
  private readonly notifyEvent?: (runId: string, seq?: number) => Promise<void> | void;
  private readonly notifyRuntimeEvent?: ProcessorOptions['notifyRuntimeEvent'];
  private readonly notifyUserNotification?: ProcessorOptions['notifyUserNotification'];
  private readonly logger: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };

  constructor(options: ProcessorOptions) {
    this.prisma = options.prisma;
    this.githubClient = options.githubClient;
    this.buildProvider = options.buildProvider;
    this.artifactRegistry = options.artifactRegistry;
    this.smokeRunner = options.smokeRunner;
    this.runtimeOrchestrator = options.runtimeOrchestrator;
    this.config = options.config;
    this.buildPollIntervalMs = Math.max(50, options.buildPollIntervalMs ?? 750);
    this.enqueueAwsRuntimeOperation = options.enqueueAwsRuntimeOperation;
    this.enqueueDeploymentValidation = options.enqueueDeploymentValidation;
    this.notifyEvent = options.notifyEvent;
    this.notifyRuntimeEvent = options.notifyRuntimeEvent;
    this.notifyUserNotification = options.notifyUserNotification;
    this.logger = options.logger ?? {
      log: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
    };
  }

  private emitStructuredLog(params: {
    run: Pick<DeploymentRun, 'id' | 'projectId' | 'preparedDeploymentId' | 'correlationId'>;
    attemptNumber: number;
    stage: string;
    severity: 'INFO' | 'WARN' | 'ERROR';
    message: string;
  }): void {
    const line = JSON.stringify(
      formatStructuredLog({
        deploymentId: params.run.preparedDeploymentId,
        runId: params.run.id,
        projectId: params.run.projectId,
        attemptNumber: params.attemptNumber,
        stage: params.stage,
        severity: params.severity,
        message: params.message,
        correlationId: params.run.correlationId || params.run.id,
      }),
    );
    if (params.severity === 'ERROR') {
      this.logger.error(line);
    } else if (params.severity === 'WARN') {
      this.logger.warn(line);
    } else {
      this.logger.log(line);
    }
  }

  async processRunJob(payload: DeploymentJobPayload): Promise<ProcessRunResult> {
    const current = await this.prisma.deploymentRun.findUnique({
      where: { id: payload.deploymentRunId },
    });
    if (!current) {
      return { outcome: 'ignored', reason: 'run_not_found' };
    }

    if (
      payload.action === 'BUILD' ||
      current.status === DeploymentRunStatus.BUILD_QUEUED ||
      current.status === DeploymentRunStatus.BUILDING ||
      current.status === DeploymentRunStatus.SCANNING
    ) {
      return this.processBuildJob(payload.deploymentRunId);
    }

    return this.processPreflightJob(payload);
  }

  private async processPreflightJob(
    payload: DeploymentJobPayload,
  ): Promise<ProcessRunResult> {
    const claimToken = crypto.randomUUID();
    const claimResult = await this.claimPreflightRun(
      payload.deploymentRunId,
      claimToken,
    );

    if (claimResult.kind === 'ignored') {
      return { outcome: 'ignored', reason: claimResult.reason };
    }
    if (claimResult.kind === 'cancelled') {
      await this.emitNotify(payload.deploymentRunId, claimResult.eventSeq);
      return { outcome: 'cancelled' };
    }
    if (claimResult.kind === 'exhausted') {
      await this.emitNotify(payload.deploymentRunId, claimResult.eventSeq);
      throw new UnrecoverableError(claimResult.message);
    }

    const { run, eventSeq } = claimResult;
    const preflightDeadlineMs = Date.now() + this.config.preflightTimeoutMs;
    await this.emitNotify(run.id, eventSeq);
    this.emitStructuredLog({
      run,
      attemptNumber: run.attemptNumber,
      stage: 'VALIDATING',
      severity: 'INFO',
      message: `Started preflight validation (attempt ${run.attemptNumber}/${run.maxAttempts}).`,
    });

    const heartbeat = this.startLeaseHeartbeat(run.id, claimToken);

    try {
      this.assertWithinDeadline(preflightDeadlineMs, 'PREFLIGHT_TIMEOUT', 'Preflight validation timed out.');
      const snapshot = await this.verifyPreparedSnapshot(run);
      await this.recordCheckPassed(
        run.id,
        claimToken,
        run.attemptNumber,
        'snapshot',
        `Verified immutable snapshot ${snapshot.id.slice(0, 8)} for ${run.target} (${run.repoFullName} @ ${run.commitSha.slice(0, 7)}).`,
        { check: 'snapshot', preparedDeploymentId: snapshot.id, target: run.target },
      );

      if (await this.finalizeIfCancelled(run.id, claimToken, run.attemptNumber)) {
        return { outcome: 'cancelled' };
      }

      this.assertWithinDeadline(preflightDeadlineMs, 'PREFLIGHT_TIMEOUT', 'Preflight validation timed out.');
      const parsedConfig = this.verifyFrameworkConfig(run);
      await this.recordCheckPassed(
        run.id,
        claimToken,
        run.attemptNumber,
        'config',
        `Validated ${parsedConfig.framework} configuration v${run.configVersion} (repo root: ${parsedConfig.repoRoot}).`,
        {
          check: 'config',
          framework: parsedConfig.framework,
          configVersion: run.configVersion,
        },
      );

      if (await this.finalizeIfCancelled(run.id, claimToken, run.attemptNumber)) {
        return { outcome: 'cancelled' };
      }

      this.assertWithinDeadline(preflightDeadlineMs, 'PREFLIGHT_TIMEOUT', 'Preflight validation timed out.');
      const varStats = await this.verifyVariableReferences(run);
      await this.recordCheckPassed(
        run.id,
        claimToken,
        run.attemptNumber,
        'variables',
        `Verified ${varStats.total} variable reference(s) (${varStats.secretCount} encrypted secret reference(s)); secret values withheld.`,
        {
          check: 'variables',
          variableCount: varStats.total,
          secretRefCount: varStats.secretCount,
        },
      );

      if (await this.finalizeIfCancelled(run.id, claimToken, run.attemptNumber)) {
        return { outcome: 'cancelled' };
      }

      this.assertWithinDeadline(preflightDeadlineMs, 'PREFLIGHT_TIMEOUT', 'Preflight validation timed out.');
      await this.verifyGitHubInstallationAndCommit(run);
      await this.recordCheckPassed(
        run.id,
        claimToken,
        run.attemptNumber,
        'github',
        `Verified GitHub installation ${run.installationId} access to ${run.repoFullName} and exact commit ${run.commitSha.slice(0, 7)}.`,
        {
          check: 'github',
          installationId: run.installationId,
          commitSha: run.commitSha,
        },
      );

      if (!run.autoStartBuild) {
        const commitOutcome = await this.commitReadyForBuild({
          run,
          claimToken,
          framework: parsedConfig.framework,
          variableCount: varStats.total,
          secretRefCount: varStats.secretCount,
        });
        if (commitOutcome === 'cancelled') return { outcome: 'cancelled' };
        if (commitOutcome === 'ignored') return { outcome: 'ignored', reason: 'claim_lost' };
        return { outcome: 'ready_for_build', attemptNumber: run.attemptNumber };
      }

      // Check execution authorization policy before continuing from preflight into build
      const authPolicy = await this.isRepositoryAuthorizedForBuild(run.repoFullName);
      if (!authPolicy.authorized) {
        throw new PreflightError(
          'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
          authPolicy.reason,
          false,
        );
      }

      // Atomically mark READY_FOR_BUILD handoff and advance to BUILD_QUEUED under the same active lock
      const transitioned = await this.transitionPreflightToBuildQueued({
        run,
        claimToken,
        framework: parsedConfig.framework,
        variableCount: varStats.total,
        secretRefCount: varStats.secretCount,
      });

      if (transitioned === 'cancelled') return { outcome: 'cancelled' };
      if (transitioned === 'ignored') return { outcome: 'ignored', reason: 'claim_lost' };

      clearInterval(heartbeat);
      return this.executeBuildLifecycle(run.id, claimToken);
    } catch (error) {
      if (await this.finalizeIfCancelled(run.id, claimToken, run.attemptNumber)) {
        return { outcome: 'cancelled' };
      }
      if (error instanceof PreflightError && error.code === 'PREFLIGHT_TIMEOUT') {
        await this.markRunTimedOut(run, claimToken, run.attemptNumber, error.message);
        return { outcome: 'timed_out' };
      }

      const classified = this.classifyError(error);
      const result = await this.handleValidationFailure(run, claimToken, classified);
      if (result === 'retry') {
        throw new Error(`${classified.code}: ${classified.message}`, { cause: error });
      }
      if (result === 'failed') {
        throw new UnrecoverableError(`${classified.code}: ${classified.message}`);
      }
      return { outcome: 'ignored', reason: 'claim_lost_on_error' };
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async processBuildJob(runId: string): Promise<ProcessRunResult> {
    const claimToken = crypto.randomUUID();
    const claimResult = await this.claimBuildRun(runId, claimToken);

    if (claimResult.kind === 'ignored') {
      return { outcome: 'ignored', reason: claimResult.reason };
    }
    if (claimResult.kind === 'cancelled') {
      await this.emitNotify(runId, claimResult.eventSeq);
      return { outcome: 'cancelled' };
    }

    if (claimResult.eventSeq !== null) {
      await this.emitNotify(runId, claimResult.eventSeq);
    }
    return this.executeBuildLifecycle(runId, claimToken);
  }

  private async executeBuildLifecycle(
    runId: string,
    claimToken: string,
  ): Promise<ProcessRunResult> {
    const run = await this.prisma.deploymentRun.findUnique({ where: { id: runId } });
    if (!run || run.claimToken !== claimToken) {
      return { outcome: 'ignored', reason: 'claim_lost' };
    }

    if (!this.buildProvider || !this.artifactRegistry) {
      await this.failBuildRun(
        run,
        claimToken,
        null,
        null,
        'BUILD_PROVIDER_UNAVAILABLE',
        'Jenkins build provider or artifact registry is not configured on this worker.',
        false,
      );
      throw new UnrecoverableError('BUILD_PROVIDER_UNAVAILABLE');
    }

    const authPolicy = await this.isRepositoryAuthorizedForBuild(run.repoFullName);
    if (!authPolicy.authorized) {
      await this.failBuildRun(
        run,
        claimToken,
        null,
        null,
        'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        authPolicy.reason,
        false,
      );
      throw new UnrecoverableError('REPOSITORY_EXECUTION_NOT_AUTHORIZED');
    }

    const buildAttemptNumber = Math.max(1, run.buildAttemptNumber);
    const correlationId = run.correlationId || run.id;
    const heartbeat = this.startLeaseHeartbeat(run.id, claimToken);
    let stagedBuildId: string | null = null;
    let sourceArchiveChecksum: string | null = null;
    let buildAttempt: BuildAttempt | null = null;
    let currentStage: BuildStageName | null = null;
    let logLineCounter = 0;

    try {
      buildAttempt = await this.ensureBuildAttemptAndStages(
        run,
        buildAttemptNumber,
        correlationId,
      );
      stagedBuildId = buildAttempt.stagedBuildId;

      const existingLogCount = await this.prisma.buildLogEntry.count({
        where: { buildAttemptId: buildAttempt.id },
      });
      logLineCounter = existingLogCount;

      const appendLog = async (
        stage: BuildStageName | null,
        level: BuildLogLevel,
        source: string,
        rawMsg: string,
        extraSecrets: readonly string[] = [],
      ) => {
        if (logLineCounter >= MAX_LOG_LINES_PER_BUILD) {
          return;
        }
        const message = redactSensitiveText(rawMsg, extraSecrets).trimEnd();
        if (!message) {
          return;
        }
        logLineCounter += 1;
        const entry = await this.prisma.buildLogEntry.create({
          data: {
            deploymentRunId: run.id,
            buildAttemptId: buildAttempt!.id,
            stage,
            level,
            lineNumber: logLineCounter,
            source,
            message: message.slice(0, 2000),
          },
        });
        await this.emitNotify(run.id, entry.seq);
      };

      const { plainByKey, secretValues } = await this.loadVariableValuesForBuild(run);

      try {
        // Reconcile existing Jenkins build if worker restarted mid-build!
        let queueId = buildAttempt.jenkinsQueueId;
        let buildNumber = buildAttempt.jenkinsBuildNumber;
        let buildUrl = buildAttempt.jenkinsBuildUrl;
        let logCursor = buildAttempt.logCursor;

        if (!buildNumber) {
          const reconciled = await this.buildProvider.findBuildByCorrelationId(
            this.config.jenkinsJobName,
            correlationId,
            stagedBuildId,
          );
          if (reconciled) {
            buildNumber = reconciled.buildNumber;
            buildUrl = reconciled.buildUrl;
            await this.prisma.buildAttempt.update({
              where: { id: buildAttempt.id },
              data: { jenkinsBuildNumber: buildNumber, jenkinsBuildUrl: buildUrl },
            });
            await this.prisma.deploymentRun.updateMany({
              where: { id: run.id, claimToken },
              data: { jenkinsBuildNumber: buildNumber, jenkinsBuildUrl: buildUrl },
            });
            await appendLog(
              BuildStageName.SOURCE_RETRIEVAL,
              BuildLogLevel.WARN,
              'WORKER',
              `Reconciled active Jenkins build #${buildNumber} after worker restart.`,
              secretValues,
            );
          }
        }

        if (!queueId && !buildNumber) {
          // Stage 1: Trusted GitHub Source Retrieval & Context Sanitization
          currentStage = BuildStageName.SOURCE_RETRIEVAL;
          await this.updateStage(
            buildAttempt.id,
            BuildStageName.SOURCE_RETRIEVAL,
            BuildStageStatus.RUNNING,
            `Fetching exact commit ${run.commitSha.slice(0, 7)} from ${run.repoFullName}.`,
          );
          await appendLog(
            BuildStageName.SOURCE_RETRIEVAL,
            BuildLogLevel.INFO,
            'WORKER',
            `Retrieving exact commit ${run.commitSha} from ${run.repoFullName} using short-lived installation token.`,
            secretValues,
          );

          const stageStart = Date.now();
          const { contextArchive, archiveChecksum, manifestJson, packageManager, hasRealTests } =
            await this.retrieveAndStageBuildContext({
              run,
              stagedBuildId,
              plainByKey,
            });
          sourceArchiveChecksum = archiveChecksum;

          await this.writeStagedContextFiles(stagedBuildId, contextArchive, manifestJson);
          await this.updateStage(
            buildAttempt.id,
            BuildStageName.SOURCE_RETRIEVAL,
            BuildStageStatus.SUCCEEDED,
            `Verified and sanitized context (${Math.round(contextArchive.length / 1024)} KiB; ${packageManager ?? 'DOCKERFILE'}).`,
            Date.now() - stageStart,
          );
          await appendLog(
            BuildStageName.SOURCE_RETRIEVAL,
            BuildLogLevel.INFO,
            'WORKER',
            `Staged sanitized build context ${stagedBuildId} (${contextArchive.length} bytes, tests=${hasRealTests ? 'configured' : 'not-configured'}).`,
            secretValues,
          );

          if (await this.checkAndHandleBuildCancel(run.id, claimToken, buildAttempt, queueId, buildNumber)) {
            return { outcome: 'cancelled' };
          }

          if (!this.buildProvider.isConfigured()) {
            throw new PreflightError(
              'JENKINS_NOT_CONFIGURED',
              'Jenkins service credentials are not configured on the worker.',
              false,
            );
          }

          const imageRepo = `df-${run.projectId}`;
          const imageTag = `run-${run.id.slice(0, 8)}-${run.commitSha.slice(0, 7)}-a${buildAttemptNumber}`;

          const triggered = await this.buildProvider.triggerBuild({
            jobName: this.config.jenkinsJobName,
            buildId: stagedBuildId,
            runId: run.id,
            projectId: run.projectId,
            correlationId,
            attemptNumber: buildAttemptNumber,
            framework: (run.configSnapshot as unknown as PreparedConfigSnapshotDto).framework,
            imageRepository: imageRepo,
            imageTag,
            buildTimeoutSec: this.config.buildTimeoutSec,
            scanTimeoutSec: this.config.scanTimeoutSec,
            maxImageBytes: this.config.maxImageBytes,
          });
          queueId = triggered.queueId;

          await this.prisma.buildAttempt.update({
            where: { id: buildAttempt.id },
            data: { jenkinsQueueId: queueId },
          });
          await this.prisma.deploymentRun.updateMany({
            where: { id: run.id, claimToken },
            data: {
              jenkinsJobName: this.config.jenkinsJobName,
              jenkinsQueueId: queueId,
            },
          });
          await this.recordRunEvent(
            run.id,
            'JENKINS_JOB_QUEUED',
            DeploymentEventLevel.INFO,
            DeploymentRunStatus.BUILD_QUEUED,
            buildAttemptNumber,
            `Submitted Jenkins job "${this.config.jenkinsJobName}" (queue item #${queueId}).`,
            { queueId, stagedBuildId, correlationId },
          );
        }

        const totalDeadlineMs =
          Date.now() + (this.config.buildTimeoutSec + this.config.scanTimeoutSec + 60) * 1000;

        // Wait for Jenkins queue item -> buildNumber
        while (!buildNumber) {
          if (await this.checkAndHandleBuildCancel(run.id, claimToken, buildAttempt, queueId, null)) {
            return { outcome: 'cancelled' };
          }
          if (Date.now() > totalDeadlineMs) {
            if (queueId) {
              await this.buildProvider.cancelQueueItem(queueId);
            }
            await this.markBuildTimedOut(
              run,
              claimToken,
              buildAttempt,
              currentStage,
              'Timed out waiting for Jenkins build executor.',
            );
            return { outcome: 'timed_out' };
          }

          const qItem = await this.buildProvider.getQueueItem(queueId!);
          if (qItem.state === 'cancelled') {
            throw new PreflightError(
              'JENKINS_QUEUE_CANCELLED',
              'Jenkins queue item was cancelled before starting.',
              false,
            );
          }
          if (qItem.state === 'started' && qItem.buildNumber) {
            buildNumber = qItem.buildNumber;
            buildUrl = qItem.buildUrl ?? null;
            await this.prisma.buildAttempt.update({
              where: { id: buildAttempt.id },
              data: {
                jenkinsBuildNumber: buildNumber,
                jenkinsBuildUrl: buildUrl,
                status: DeploymentRunStatus.BUILDING,
              },
            });
            await this.prisma.deploymentRun.updateMany({
              where: { id: run.id, claimToken },
              data: {
                status: DeploymentRunStatus.BUILDING,
                jenkinsBuildNumber: buildNumber,
                jenkinsBuildUrl: buildUrl,
              },
            });
            await this.recordRunEvent(
              run.id,
              'BUILD_STARTED',
              DeploymentEventLevel.INFO,
              DeploymentRunStatus.BUILDING,
              buildAttemptNumber,
              `Jenkins build #${buildNumber} started on isolated agent.`,
              { buildNumber, buildUrl, correlationId },
            );
            break;
          }

          await new Promise((r) => setTimeout(r, this.buildPollIntervalMs));
        }

        // Poll incremental Jenkins logs + build status until build finishes
        let pendingPartialLine = '';
        let buildDone = false;
        let finalBuildResult: string | null = null;
        let finalBuildDurationMs = 0;
        let pollErrors = 0;

        while (!buildDone) {
          if (await this.checkAndHandleBuildCancel(run.id, claimToken, buildAttempt, queueId, buildNumber)) {
            return { outcome: 'cancelled' };
          }
          if (Date.now() > totalDeadlineMs) {
            await this.buildProvider.stopBuild(this.config.jenkinsJobName, buildNumber);
            await this.markBuildTimedOut(
              run,
              claimToken,
              buildAttempt,
              currentStage,
              `Build exceeded timeout limit (${this.config.buildTimeoutSec}s).`,
            );
            return { outcome: 'timed_out' };
          }

          try {
            const chunk = await this.buildProvider.getProgressiveLog(
              this.config.jenkinsJobName,
              buildNumber,
              logCursor,
            );
            if (chunk.text) {
              const combined = pendingPartialLine + chunk.text;
              const split = combined.split(/\r?\n/);
              pendingPartialLine = split.pop() ?? '';
              for (const line of split) {
                const stageChange = await this.handleStageMarkerFromLog(
                  run.id,
                  claimToken,
                  buildAttempt.id,
                  buildAttemptNumber,
                  line,
                  currentStage,
                  (run.configSnapshot as unknown as PreparedConfigSnapshotDto).framework,
                );
                if (stageChange) {
                  currentStage = stageChange;
                }
                await appendLog(
                  currentStage,
                  this.inferLogLevel(line),
                  'JENKINS',
                  line,
                  secretValues,
                );
              }
            }

            if (chunk.nextOffset !== logCursor) {
              logCursor = chunk.nextOffset;
              await this.prisma.buildAttempt.update({
                where: { id: buildAttempt.id },
                data: { logCursor },
              });
            }

            const info = await this.buildProvider.getBuildInfo(
              this.config.jenkinsJobName,
              buildNumber,
            );
            pollErrors = 0;
            if (!info.building && !chunk.hasMore) {
              buildDone = true;
              finalBuildResult = info.result;
              finalBuildDurationMs = info.durationMs;
              if (pendingPartialLine.trim()) {
                await appendLog(
                  currentStage,
                  this.inferLogLevel(pendingPartialLine),
                  'JENKINS',
                  pendingPartialLine,
                  secretValues,
                );
                pendingPartialLine = '';
              }
              break;
            }
          } catch (pollErr) {
            pollErrors += 1;
            if (pollErrors >= 4) {
              throw pollErr;
            }
          }

          await new Promise((r) => setTimeout(r, this.buildPollIntervalMs));
        }

        if (await this.checkAndHandleBuildCancel(run.id, claimToken, buildAttempt, queueId, buildNumber)) {
          return { outcome: 'cancelled' };
        }

        if (finalBuildResult === 'ABORTED') {
          await this.cancelBuildRun(run.id, claimToken, buildAttempt, currentStage);
          return { outcome: 'cancelled' };
        }

        // Fetch Jenkins artifacts (build-result.json and trivy-report.json)
        const buildResultArtifact =
          await this.buildProvider.fetchArtifactJson<JenkinsBuildResultArtifact>(
            this.config.jenkinsJobName,
            buildNumber,
            'build-result.json',
          );
        const trivyReport =
          await this.buildProvider.fetchArtifactJson<TrivyJsonReport>(
            this.config.jenkinsJobName,
            buildNumber,
            'trivy-report.json',
          );

        if (finalBuildResult !== 'SUCCESS') {
          if (buildResultArtifact && !buildResultArtifact.scanCompleted) {
            await this.recordScannerInfrastructureError(
              run.id,
              buildAttempt.id,
              buildResultArtifact.trivyVersion || 'trivy',
              buildResultArtifact.scanError || 'Trivy scanner exited with error.',
            );
            await this.updateStage(
              buildAttempt.id,
              BuildStageName.VULNERABILITY_SCAN,
              BuildStageStatus.FAILED,
              buildResultArtifact.scanError || 'Vulnerability scanner failed.',
            );
          } else if (currentStage) {
            await this.updateStage(
              buildAttempt.id,
              currentStage,
              BuildStageStatus.FAILED,
              `Jenkins build #${buildNumber} failed during ${currentStage}.`,
            );
          }

          throw new PreflightError(
            'JENKINS_BUILD_FAILED',
            `Jenkins build #${buildNumber} finished with status ${finalBuildResult || 'FAILURE'}. Inspect build logs for details.`,
            false,
          );
        }

        if (
          !buildResultArtifact ||
          !buildResultArtifact.digest ||
          !buildResultArtifact.scanCompleted ||
          !trivyReport
        ) {
          await this.recordScannerInfrastructureError(
            run.id,
            buildAttempt.id,
            buildResultArtifact?.trivyVersion || 'trivy',
            'Missing build-result.json or trivy-report.json artifact from Jenkins build.',
          );
          await this.updateStage(
            buildAttempt.id,
            BuildStageName.VULNERABILITY_SCAN,
            BuildStageStatus.FAILED,
            'Vulnerability scan report artifact missing.',
          );
          throw new PreflightError(
            'SCAN_REPORT_MISSING',
            'Jenkins build succeeded without producing a valid vulnerability scan report.',
            false,
          );
        }

        // Mark build stages up to IMAGE_GENERATION as succeeded if not already finalized
        await this.finalizePreScanStagesSucceeded(buildAttempt.id);

        // Evaluate Trivy vulnerability scan policy
        const scanEval = this.evaluateTrivyReport(trivyReport, buildResultArtifact.trivyVersion);
        const parsedDbUpdatedAt =
          buildResultArtifact.trivyDbUpdatedAt &&
          !Number.isNaN(Date.parse(buildResultArtifact.trivyDbUpdatedAt))
            ? new Date(buildResultArtifact.trivyDbUpdatedAt)
            : null;
        const dbFreshnessText = parsedDbUpdatedAt
          ? `DB updated ${parsedDbUpdatedAt.toISOString()}`
          : buildResultArtifact.trivyDbUpdatedAt || 'Cached Trivy DB';
        const scanRecord = await this.prisma.vulnerabilityScanResult.create({
          data: {
            deploymentRunId: run.id,
            buildAttemptId: buildAttempt.id,
            scannerName: 'trivy',
            scannerVersion: scanEval.scannerVersion,
            dbUpdatedAt: parsedDbUpdatedAt,
            dbFreshness: dbFreshnessText,
            scannedAt: new Date(),
            criticalCount: scanEval.criticalCount,
            highCount: scanEval.highCount,
            mediumCount: scanEval.mediumCount,
            lowCount: scanEval.lowCount,
            unknownCount: scanEval.unknownCount,
            policyOutcome: scanEval.policyOutcome,
            policySummary: scanEval.policySummary,
            rawFindingsSummary: scanEval.findings as unknown as Prisma.InputJsonValue,
          },
        });

        await this.updateStage(
          buildAttempt.id,
          BuildStageName.VULNERABILITY_SCAN,
          scanEval.policyOutcome === VulnerabilityPolicyOutcome.PASSED
            ? BuildStageStatus.SUCCEEDED
            : BuildStageStatus.FAILED,
          scanEval.policySummary,
        );

        await this.recordRunEvent(
          run.id,
          'VULNERABILITY_SCAN_COMPLETED',
          scanEval.policyOutcome === VulnerabilityPolicyOutcome.PASSED
            ? DeploymentEventLevel.INFO
            : DeploymentEventLevel.ERROR,
          DeploymentRunStatus.SCANNING,
          buildAttemptNumber,
          scanEval.policySummary,
          {
            critical: scanEval.criticalCount,
            high: scanEval.highCount,
            medium: scanEval.mediumCount,
            low: scanEval.lowCount,
            policyOutcome: scanEval.policyOutcome,
          },
        );

        if (scanEval.policyOutcome !== VulnerabilityPolicyOutcome.PASSED) {
          throw new PreflightError(
            'VULNERABILITY_POLICY_FAILED',
            scanEval.policySummary,
            false,
          );
        }

        // Verify registry digest & image size before smoke test and registration
        const regStart = Date.now();
        const verified = await this.artifactRegistry.verifyManifestAndGetSize({
          imageRepository: buildResultArtifact.imageRepository,
          imageDigest: buildResultArtifact.digest,
        });

        if (verified.sizeBytes > this.config.maxImageBytes) {
          await this.updateStage(
            buildAttempt.id,
            BuildStageName.ARTIFACT_REGISTRATION,
            BuildStageStatus.FAILED,
            `Image size (${verified.sizeBytes} bytes) exceeds limit (${this.config.maxImageBytes} bytes).`,
          );
          throw new PreflightError(
            'IMAGE_SIZE_LIMIT_EXCEEDED',
            `Built image exceeds maximum allowed size (${verified.sizeBytes} > ${this.config.maxImageBytes} bytes).`,
            false,
          );
        }

        const immutableRef = `${this.config.registryPublicHost}/${buildResultArtifact.imageRepository}@${verified.imageDigest}`;
        const configSnapshot = run.configSnapshot as unknown as PreparedConfigSnapshotDto;
        const framework = configSnapshot.framework;

        // Stage 7: Bounded Isolated Smoke Container Verification
        let smokeStatus: 'PASSED' | 'FAILED' | 'SKIPPED' = 'SKIPPED';
        let smokeHttpStatus: number | null = null;
        let smokeCheckedAt: Date | null = null;
        let smokeSummary = 'Smoke runner not configured; container runtime check skipped.';
        let localImageId: string | null = verified.configDigest || null;

        if (this.smokeRunner) {
          currentStage = BuildStageName.SMOKE_TEST;
          const smokePort =
            framework === 'REACT_VITE' ? 8080 : configSnapshot.containerPort || 3000;
          const smokePath =
            framework === 'REACT_VITE'
              ? '/'
              : configSnapshot.healthCheckPath || '/';

          await this.updateStage(
            buildAttempt.id,
            BuildStageName.SMOKE_TEST,
            BuildStageStatus.RUNNING,
            `Starting isolated smoke container for HTTP GET ${smokePath} on port ${smokePort}.`,
          );
          await appendLog(
            BuildStageName.SMOKE_TEST,
            BuildLogLevel.INFO,
            'WORKER',
            `Running isolated smoke container for ${immutableRef} (port=${smokePort}, path=${smokePath}).`,
            secretValues,
          );

          const smokeOutcome = await this.smokeRunner.runSmokeTest({
            imageRepository: buildResultArtifact.imageRepository,
            imageDigest: verified.imageDigest,
            containerPort: smokePort,
            healthCheckPath: smokePath,
            timeoutMs: this.config.smokeTimeoutMs,
          });

          if (smokeOutcome.localImageId) {
            localImageId = smokeOutcome.localImageId;
          }
          smokeHttpStatus = smokeOutcome.httpStatus;
          smokeCheckedAt = new Date(smokeOutcome.checkedAt);
          smokeSummary = smokeOutcome.summary;

          if (!smokeOutcome.passed) {
            smokeStatus = 'FAILED';
            await this.updateStage(
              buildAttempt.id,
              BuildStageName.SMOKE_TEST,
              BuildStageStatus.FAILED,
              smokeOutcome.errorMessage || smokeOutcome.summary,
              smokeOutcome.durationMs,
            );
            await appendLog(
              BuildStageName.SMOKE_TEST,
              BuildLogLevel.ERROR,
              'WORKER',
              `Smoke test failed: ${smokeOutcome.errorMessage || smokeOutcome.summary}`,
              secretValues,
            );
            throw new PreflightError(
              'SMOKE_TEST_FAILED',
              smokeOutcome.errorMessage || smokeOutcome.summary,
              false,
            );
          }

          smokeStatus = 'PASSED';
          await this.updateStage(
            buildAttempt.id,
            BuildStageName.SMOKE_TEST,
            BuildStageStatus.SUCCEEDED,
            smokeOutcome.summary,
            smokeOutcome.durationMs,
          );
          await appendLog(
            BuildStageName.SMOKE_TEST,
            BuildLogLevel.INFO,
            'WORKER',
            smokeOutcome.summary,
            secretValues,
          );
        } else {
          await this.updateStage(
            buildAttempt.id,
            BuildStageName.SMOKE_TEST,
            BuildStageStatus.SKIPPED,
            smokeSummary,
          );
        }

        // Stage 8: Register verified immutable BuildArtifact
        currentStage = BuildStageName.ARTIFACT_REGISTRATION;
        await this.updateStage(
          buildAttempt.id,
          BuildStageName.ARTIFACT_REGISTRATION,
          BuildStageStatus.RUNNING,
          `Registering verified digest ${buildResultArtifact.digest.slice(0, 19)}.`,
        );

        const durationMs = buildResultArtifact.buildDurationMs || finalBuildDurationMs || 1;
        const now = new Date();

        const artifact = await this.prisma.buildArtifact.create({
          data: {
            projectId: run.projectId,
            deploymentRunId: run.id,
            buildAttemptId: buildAttempt.id,
            preparedDeploymentId: run.preparedDeploymentId,
            githubRepoId: run.githubRepoId,
            repoFullName: run.repoFullName,
            commitSha: run.commitSha,
            buildAttemptNumber,
            framework,
            registryType: 'LOCAL_REGISTRY',
            imageRepository: buildResultArtifact.imageRepository,
            imageTag: buildResultArtifact.imageTag,
            imageReference: immutableRef,
            imageDigest: verified.imageDigest,
            localImageId,
            archiveChecksum: sourceArchiveChecksum,
            sizeBytes: BigInt(verified.sizeBytes),
            jenkinsBuildNumber: buildNumber,
            buildDurationMs: durationMs,
            smokeTestStatus: smokeStatus,
            smokeTestHttpStatus: smokeHttpStatus,
            smokeTestCheckedAt: smokeCheckedAt,
            smokeTestSummary: smokeSummary,
            verifiedAt: now,
            retained: true,
          },
        });

        await this.prisma.vulnerabilityScanResult.update({
          where: { id: scanRecord.id },
          data: { artifactId: artifact.id },
        });

        await this.updateStage(
          buildAttempt.id,
          BuildStageName.ARTIFACT_REGISTRATION,
          BuildStageStatus.SUCCEEDED,
          `Registered immutable artifact ${verified.imageDigest.slice(0, 19)} (${verified.sizeBytes} bytes).`,
          Date.now() - regStart,
        );

        await appendLog(
          BuildStageName.ARTIFACT_REGISTRATION,
          BuildLogLevel.INFO,
          'WORKER',
          `Verified and registered immutable OCI artifact ${immutableRef} (${verified.sizeBytes} bytes).`,
          secretValues,
        );

        const willDeployAfterBuild = Boolean(
          run.deployAfterBuild &&
            (run.target === DeployTarget.AWS || this.runtimeOrchestrator),
        );

        let awsHandoff: {
          outboxId: string;
          jobId: string;
          jobName: string;
          payload: AwsRuntimeOperationJobPayload;
          runtimeId: string;
          operationId: string;
        } | null = null;

        // Final deterministic commit to IMAGE_READY (or STARTING when continuing into local/AWS runtime)
        const committed = await this.prisma.$transaction(async (tx) => {
          const updated = await tx.deploymentRun.updateMany({
            where: {
              id: run.id,
              claimToken,
              cancelRequestedAt: null,
            },
            data: {
              status: willDeployAfterBuild
                ? DeploymentRunStatus.STARTING
                : DeploymentRunStatus.IMAGE_READY,
              imageReadyAt: now,
              buildFinishedAt: now,
              ...(willDeployAfterBuild && run.target !== DeployTarget.AWS
                ? { deployStartedAt: now }
                : {
                    finishedAt: willDeployAfterBuild ? null : now,
                    claimToken: null,
                    leaseExpiresAt: null,
                  }),
              failureCode: null,
              failureMessage: null,
              failureRetryable: null,
            },
          });
          if (updated.count !== 1) {
            return false;
          }
          await tx.buildAttempt.update({
            where: { id: buildAttempt!.id },
            data: {
              status: DeploymentRunStatus.IMAGE_READY,
              finishedAt: now,
              durationMs: Date.now() - buildAttempt!.startedAt.getTime(),
            },
          });
          await tx.deploymentEvent.create({
            data: {
              deploymentRunId: run.id,
              type: 'RUN_IMAGE_READY',
              level: DeploymentEventLevel.INFO,
              status: DeploymentRunStatus.IMAGE_READY,
              attemptNumber: buildAttemptNumber,
              message: `Build and Trivy scan succeeded. Immutable image ready: ${immutableRef}.`,
              metadata: {
                artifactId: artifact.id,
                imageDigest: verified.imageDigest,
                imageReference: immutableRef,
                sizeBytes: verified.sizeBytes,
                jenkinsBuildNumber: buildNumber,
              },
            },
          });
          if (willDeployAfterBuild) {
            await tx.deploymentEvent.create({
              data: {
                deploymentRunId: run.id,
                type: 'RUNTIME_STARTING',
                level: DeploymentEventLevel.INFO,
                status: DeploymentRunStatus.STARTING,
                attemptNumber: buildAttemptNumber,
                message:
                  run.target === DeployTarget.AWS
                    ? `Build verified; handing off ${verified.imageDigest.slice(0, 19)} to isolated AWS runtime executor.`
                    : `Continuing automatically to launch local runtime from verified digest ${verified.imageDigest.slice(0, 19)}.`,
                metadata: {
                  artifactId: artifact.id,
                  imageDigest: verified.imageDigest,
                },
              },
            });

            if (run.target === DeployTarget.AWS) {
              const linkedOp = await tx.runtimeOperation.findFirst({
                where: {
                  deploymentRunId: run.id,
                  target: DeployTarget.AWS,
                  status: {
                    in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS],
                  },
                },
              });
              if (linkedOp) {
                await tx.runtimeOperation.update({
                  where: { id: linkedOp.id },
                  data: {
                    status: RuntimeOperationStatus.QUEUED,
                    artifactId: artifact.id,
                    phase: 'QUEUED_FOR_AWS_DEPLOY',
                    startedAt: null,
                  },
                });
                await tx.runtimeOperationEvent.create({
                  data: {
                    runtimeId: linkedOp.runtimeId,
                    runtimeOperationId: linkedOp.id,
                    type: 'BUILD_READY_FOR_AWS',
                    level: DeploymentEventLevel.INFO,
                    status: RuntimeOperationStatus.QUEUED,
                    phase: 'QUEUED_FOR_AWS_DEPLOY',
                    message: `Verified linux/amd64 image ${verified.imageDigest.slice(0, 19)} is queued for ECR publication and SSM deployment.`,
                    metadata: {
                      artifactId: artifact.id,
                      imageDigest: verified.imageDigest,
                    },
                  },
                });
                const awsPayload: AwsRuntimeOperationJobPayload = {
                  kind: 'AWS_RUNTIME_OPERATION',
                  runtimeOperationId: linkedOp.id,
                  runtimeId: linkedOp.runtimeId,
                  projectId: run.projectId,
                  type: linkedOp.type,
                };
                const jobId = `aws-op-${linkedOp.id}`;
                const outbox = await tx.deploymentOutbox.create({
                  data: {
                    runtimeOperationId: linkedOp.id,
                    jobId,
                    jobName: AWS_RUNTIME_OPERATION_JOB_NAME,
                    payload: awsPayload as unknown as Prisma.InputJsonValue,
                    status: DeploymentOutboxStatus.PENDING,
                  },
                });
                awsHandoff = {
                  outboxId: outbox.id,
                  jobId,
                  jobName: AWS_RUNTIME_OPERATION_JOB_NAME,
                  payload: awsPayload,
                  runtimeId: linkedOp.runtimeId,
                  operationId: linkedOp.id,
                };
              }
            }
          }
          return true;
        });

        if (!committed) {
          if (await this.checkAndHandleBuildCancel(run.id, claimToken, buildAttempt, queueId, buildNumber)) {
            return { outcome: 'cancelled' };
          }
          return { outcome: 'ignored', reason: 'claim_lost' };
        }

        this.emitStructuredLog({
          run,
          attemptNumber: buildAttemptNumber,
          stage: willDeployAfterBuild ? 'STARTING' : 'IMAGE_READY',
          severity: 'INFO',
          message: `Build completed; image digest ${verified.imageDigest} registered.`,
        });
        await this.emitNotify(run.id);

        if (willDeployAfterBuild && run.target === DeployTarget.AWS && awsHandoff) {
          const handoff = awsHandoff as {
            outboxId: string;
            jobId: string;
            jobName: string;
            payload: AwsRuntimeOperationJobPayload;
            runtimeId: string;
            operationId: string;
          };
          if (this.enqueueAwsRuntimeOperation) {
            try {
              await this.enqueueAwsRuntimeOperation({
                jobId: handoff.jobId,
                jobName: handoff.jobName,
                payload: handoff.payload,
              });
              await this.prisma.deploymentOutbox.updateMany({
                where: {
                  id: handoff.outboxId,
                  status: DeploymentOutboxStatus.PENDING,
                },
                data: {
                  status: DeploymentOutboxStatus.PUBLISHED,
                  publishedAt: new Date(),
                },
              });
            } catch {
              // OutboxRelayService picks up PENDING entry automatically
            }
          }
          await this.notifyRuntimeEvent?.({
            projectId: run.projectId,
            runtimeId: handoff.runtimeId,
            operationId: handoff.operationId,
          });
          return {
            outcome: 'running',
            buildAttemptNumber,
            digest: verified.imageDigest,
          };
        }

        if (willDeployAfterBuild && this.runtimeOrchestrator) {
          await this.runtimeOrchestrator.deployBuildArtifactToLocalRuntime({
            runId: run.id,
            artifactId: artifact.id,
            claimToken,
            buildAttemptNumber,
          });
          return {
            outcome: 'running',
            buildAttemptNumber,
            digest: verified.imageDigest,
          };
        }

        return {
          outcome: 'image_ready',
          buildAttemptNumber,
          digest: verified.imageDigest,
        };
      } finally {
        secretValues.fill('');
      }
    } catch (error) {
      if (await this.checkAndHandleBuildCancel(run.id, claimToken, buildAttempt, buildAttempt?.jenkinsQueueId ?? null, buildAttempt?.jenkinsBuildNumber ?? null)) {
        return { outcome: 'cancelled' };
      }

      const classified = this.classifyError(error);
      await this.failBuildRun(
        run,
        claimToken,
        buildAttempt,
        currentStage,
        classified.code,
        classified.message,
        false,
      );
      throw new UnrecoverableError(`${classified.code}: ${classified.message}`);
    } finally {
      clearInterval(heartbeat);
      if (stagedBuildId) {
        await this.cleanupStagedDir(stagedBuildId);
      }
      await this.cleanupStaleStagingDirs();
    }
  }

  private async isRepositoryAuthorizedForBuild(
    repoFullName: string,
  ): Promise<{ authorized: true } | { authorized: false; reason: string }> {
    const normalized = repoFullName.trim().toLowerCase();
    if (
      this.config.allowedRepos.some((entry) => entry.toLowerCase() === normalized)
    ) {
      return { authorized: true };
    }

    const dbEntry = await this.prisma.trustedRepository.findFirst({
      where: {
        repoFullName: { equals: repoFullName.trim(), mode: 'insensitive' },
        enabled: true,
      },
    });
    if (dbEntry) {
      return { authorized: true };
    }

    return {
      authorized: false,
      reason: `Repository "${repoFullName}" is not in the trusted execution allowlist (BUILD_ALLOWED_REPOS or operator policy). Public visibility alone does not authorize build execution.`,
    };
  }

  private async loadVariableValuesForBuild(run: DeploymentRun): Promise<{
    plainByKey: Map<string, string>;
    secretValues: string[];
  }> {
    const refs = Array.isArray(run.variableRefs)
      ? (run.variableRefs as unknown as PreparedVariableRefDto[])
      : [];
    const plainByKey = new Map<string, string>();
    const secretValues: string[] = [];

    for (const ref of refs) {
      const revision = await this.prisma.projectVariableRevision.findUnique({
        where: {
          projectId_target_key_version: {
            projectId: run.projectId,
            target: run.target,
            key: ref.key,
            version: ref.version,
          },
        },
      });
      const currentVar = revision
        ? null
        : await this.prisma.projectVariable.findUnique({
            where: {
              projectId_target_key: {
                projectId: run.projectId,
                target: run.target,
                key: ref.key,
              },
            },
          });
      const resolved =
        revision ??
        (currentVar && currentVar.version === ref.version ? currentVar : null);
      if (!resolved) continue;

      if (ref.isSecret && resolved.encryptedValue && this.config.encryptionKey) {
        try {
          const aad = `var:${run.projectId}:${run.target}:${ref.key}`;
          const val = decryptSecretEnvelope(
            resolved.encryptedValue,
            aad,
            this.config.encryptionKey,
          );
          if (val) {
            secretValues.push(val);
          }
        } catch {
          // Ignore decryption failure here; preflight already verified it
        }
      } else if (!ref.isSecret && resolved.plainValue !== null) {
        plainByKey.set(ref.key, resolved.plainValue);
      }
    }

    return { plainByKey, secretValues };
  }

  private async retrieveAndStageBuildContext(params: {
    run: DeploymentRun;
    stagedBuildId: string;
    plainByKey: Map<string, string>;
  }): Promise<{
    contextArchive: Buffer;
    archiveChecksum: string;
    manifestJson: string;
    packageManager: string | null;
    hasRealTests: boolean;
  }> {
    const { run, plainByKey } = params;
    if (!run.installationId) {
      throw new PreflightError(
        'GITHUB_INSTALLATION_MISSING',
        'No GitHub App installation ID is associated with this repository snapshot.',
        false,
      );
    }
    const privateKeyPem = readGitHubPrivateKeyPem(this.config.githubPrivateKeyPath);
    if (!this.config.githubAppId || !privateKeyPem) {
      throw new PreflightError(
        'GITHUB_APP_NOT_CONFIGURED',
        'GitHub App credentials are not configured on the worker.',
        false,
      );
    }
    const slashIndex = run.repoFullName.indexOf('/');
    const owner = run.repoFullName.slice(0, slashIndex);
    const repo = run.repoFullName.slice(slashIndex + 1);

    const token = await this.githubClient.createInstallationAccessToken({
      appId: this.config.githubAppId,
      privateKeyPem,
      installationId: run.installationId,
      repositoryId: Number(run.githubRepoId),
    });

    await this.githubClient.verifyRepositoryAndCommit({
      token,
      owner,
      repo,
      expectedRepoId: run.githubRepoId,
      commitSha: run.commitSha,
    });

    const rawTarGz = await this.githubClient.downloadCommitTarball({
      token,
      owner,
      repo,
      commitSha: run.commitSha,
      maxBytes: this.config.maxSourceBytes,
    });

    const sanitizedEntries = sanitizeTarballBuffer(rawTarGz, {
      maxExtractedBytes: this.config.maxSourceBytes,
      stripTopLevelDir: true,
    });

    const configSnapshot = run.configSnapshot as unknown as PreparedConfigSnapshotDto;
    const variableRefs = Array.isArray(run.variableRefs)
      ? (run.variableRefs as unknown as PreparedVariableRefDto[])
      : [];

    const plan = buildStagedContextPlan({
      entries: sanitizedEntries,
      config: configSnapshot,
      variableRefs,
      plainVariablesByKey: plainByKey,
    });

    const contextArchive = createTarGzBuffer(plan.contextFiles);
    const archiveChecksum = `sha256:${crypto.createHash('sha256').update(contextArchive).digest('hex')}`;
    const manifestJson = JSON.stringify({
      stagedBuildId: params.stagedBuildId,
      runId: run.id,
      projectId: run.projectId,
      commitSha: run.commitSha,
      framework: configSnapshot.framework,
      dockerfileRelativePath: plan.dockerfileRelativePath,
      contextRelativePath: plan.contextRelativePath,
      publicBuildArgs: plan.publicBuildArgs,
    });

    return {
      contextArchive,
      archiveChecksum,
      manifestJson,
      packageManager: plan.packageManager,
      hasRealTests: plan.hasRealTestScript,
    };
  }

  private async writeStagedContextFiles(
    stagedBuildId: string,
    contextArchive: Buffer,
    manifestJson: string,
  ): Promise<void> {
    const dir = path.join(this.config.stagingDir, stagedBuildId);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o755 });
    await fs.promises.writeFile(path.join(dir, 'context.tar.gz'), contextArchive, {
      mode: 0o644,
    });
    await fs.promises.writeFile(path.join(dir, 'manifest.json'), manifestJson, {
      mode: 0o644,
    });
  }

  private async cleanupStagedDir(stagedBuildId: string): Promise<void> {
    if (!stagedBuildId || !/^[0-9a-fA-F-]{36}$/.test(stagedBuildId)) {
      return;
    }
    const dir = path.join(this.config.stagingDir, stagedBuildId);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async cleanupStaleStagingDirs(): Promise<void> {
    try {
      const entries = await fs.promises.readdir(this.config.stagingDir, {
        withFileTypes: true,
      });
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = path.join(this.config.stagingDir, entry.name);
        const stat = await fs.promises.stat(full).catch(() => null);
        if (stat && stat.mtimeMs < cutoff) {
          await fs.promises.rm(full, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    } catch {
      // Staging dir may not exist in unit tests
    }
  }

  private evaluateTrivyReport(
    report: TrivyJsonReport,
    trivyVersion: string,
  ): {
    scannerVersion: string;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    unknownCount: number;
    policyOutcome: VulnerabilityPolicyOutcome;
    policySummary: string;
    findings: VulnerabilityFindingSummaryDto[];
  } {
    let criticalCount = 0;
    let highCount = 0;
    let mediumCount = 0;
    let lowCount = 0;
    let unknownCount = 0;
    const findings: VulnerabilityFindingSummaryDto[] = [];

    for (const res of report.Results ?? []) {
      for (const vuln of res.Vulnerabilities ?? []) {
        const sev = (vuln.Severity || 'UNKNOWN').toUpperCase();
        if (sev === 'CRITICAL') criticalCount += 1;
        else if (sev === 'HIGH') highCount += 1;
        else if (sev === 'MEDIUM') mediumCount += 1;
        else if (sev === 'LOW') lowCount += 1;
        else unknownCount += 1;

        if (findings.length < 50) {
          findings.push({
            vulnerabilityId: vuln.VulnerabilityID || 'UNKNOWN',
            packageName: vuln.PkgName || 'unknown',
            severity: sev,
            installedVersion: vuln.InstalledVersion || '',
            fixedVersion: vuln.FixedVersion || null,
            title: vuln.Title ? vuln.Title.slice(0, 180) : null,
          });
        }
      }
    }

    const criticalBlocked = this.config.trivyFailOnCritical && criticalCount > 0;
    const highBlocked =
      this.config.trivyMaxHigh >= 0 && highCount > this.config.trivyMaxHigh;
    const failedPolicy = criticalBlocked || highBlocked;

    const countsText = `CRITICAL=${criticalCount}, HIGH=${highCount}, MEDIUM=${mediumCount}, LOW=${lowCount}, UNKNOWN=${unknownCount}`;
    const policySummary = failedPolicy
      ? `Trivy scan failed configured policy (${countsText}).`
      : `Trivy scan passed policy (${countsText}).`;

    return {
      scannerVersion: trivyVersion || 'trivy',
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      unknownCount,
      policyOutcome: failedPolicy
        ? VulnerabilityPolicyOutcome.FAILED_POLICY
        : VulnerabilityPolicyOutcome.PASSED,
      policySummary,
      findings,
    };
  }

  private async recordScannerInfrastructureError(
    runId: string,
    buildAttemptId: string,
    scannerVersion: string,
    errorText: string,
  ): Promise<void> {
    await this.prisma.vulnerabilityScanResult.create({
      data: {
        deploymentRunId: runId,
        buildAttemptId,
        scannerName: 'trivy',
        scannerVersion,
        scannedAt: new Date(),
        policyOutcome: VulnerabilityPolicyOutcome.SCANNER_ERROR,
        policySummary: 'Vulnerability scanner failed to complete.',
        infrastructureError: sanitizeFailureMessage(errorText),
      },
    });
  }

  private inferLogLevel(line: string): BuildLogLevel {
    const upper = line.toUpperCase();
    if (upper.includes('ERROR:') || upper.includes('FATAL') || upper.includes('FAILED')) {
      return BuildLogLevel.ERROR;
    }
    if (upper.includes('WARN') || upper.includes('[SKIPPED]')) {
      return BuildLogLevel.WARN;
    }
    return BuildLogLevel.INFO;
  }

  private async handleStageMarkerFromLog(
    runId: string,
    claimToken: string,
    buildAttemptId: string,
    attemptNumber: number,
    line: string,
    previousStage: BuildStageName | null,
    framework: PreparedConfigSnapshotDto['framework'],
  ): Promise<BuildStageName | null> {
    const match = line.match(/\[DF_STAGE:([A-Z_]+)\]/);
    if (!match) {
      return null;
    }
    const marker = match[1] as ContractBuildStageName;
    if (!BUILD_STAGE_NAME_VALUES.includes(marker)) {
      return null;
    }

    const nextStage = marker as BuildStageName;
    const isSkipped = line.includes('[SKIPPED]');

    if (previousStage && previousStage !== nextStage) {
      const prevRow = await this.prisma.buildStage.findUnique({
        where: { buildAttemptId_stage: { buildAttemptId, stage: previousStage } },
      });
      if (prevRow && prevRow.status === BuildStageStatus.RUNNING) {
        const dur = prevRow.startedAt ? Date.now() - prevRow.startedAt.getTime() : null;
        await this.updateStage(
          buildAttemptId,
          previousStage,
          BuildStageStatus.SUCCEEDED,
          `${previousStage} completed.`,
          dur ?? undefined,
        );
      }
    }

    // For custom DOCKERFILE builds, mark node/vite-specific pre-packaging stages as SKIPPED
    if (framework === 'DOCKERFILE' && nextStage === BuildStageName.IMAGE_GENERATION) {
      for (const skippedStage of [
        BuildStageName.DEPENDENCY_INSTALL,
        BuildStageName.TESTS,
        BuildStageName.APP_BUILD,
      ]) {
        await this.updateStage(
          buildAttemptId,
          skippedStage,
          BuildStageStatus.SKIPPED,
          'Handled inside repository Dockerfile.',
        );
      }
    }

    if (isSkipped) {
      await this.updateStage(
        buildAttemptId,
        nextStage,
        BuildStageStatus.SKIPPED,
        line.replace(/.*\[SKIPPED\]\s*/, '').trim() || `${nextStage} skipped.`,
        0,
      );
      return nextStage;
    }

    await this.updateStage(
      buildAttemptId,
      nextStage,
      BuildStageStatus.RUNNING,
      `${nextStage} in progress.`,
    );

    if (nextStage === BuildStageName.VULNERABILITY_SCAN) {
      await this.prisma.deploymentRun.updateMany({
        where: { id: runId, claimToken, cancelRequestedAt: null },
        data: { status: DeploymentRunStatus.SCANNING },
      });
      await this.prisma.buildAttempt.update({
        where: { id: buildAttemptId },
        data: { status: DeploymentRunStatus.SCANNING },
      });
      await this.recordRunEvent(
        runId,
        'VULNERABILITY_SCAN_STARTED',
        DeploymentEventLevel.INFO,
        DeploymentRunStatus.SCANNING,
        attemptNumber,
        'Running Trivy vulnerability scan against produced OCI image.',
      );
    }

    return nextStage;
  }

  private async finalizePreScanStagesSucceeded(buildAttemptId: string): Promise<void> {
    const stages = await this.prisma.buildStage.findMany({
      where: { buildAttemptId },
    });
    for (const s of stages) {
      if (
        s.stage === BuildStageName.VULNERABILITY_SCAN ||
        s.stage === BuildStageName.ARTIFACT_REGISTRATION
      ) {
        continue;
      }
      if (s.status === BuildStageStatus.RUNNING || s.status === BuildStageStatus.PENDING) {
        const dur = s.startedAt ? Date.now() - s.startedAt.getTime() : 0;
        await this.updateStage(
          buildAttemptId,
          s.stage,
          BuildStageStatus.SUCCEEDED,
          s.summary || `${s.stage} completed.`,
          dur,
        );
      }
    }
  }

  private async ensureBuildAttemptAndStages(
    run: DeploymentRun,
    attemptNumber: number,
    correlationId: string,
  ): Promise<BuildAttempt> {
    const existing = await this.prisma.buildAttempt.findUnique({
      where: {
        deploymentRunId_attemptNumber: {
          deploymentRunId: run.id,
          attemptNumber,
        },
      },
    });
    if (existing) {
      return existing;
    }

    const stagedBuildId = crypto.randomUUID();
    return this.prisma.$transaction(async (tx) => {
      const attempt = await tx.buildAttempt.create({
        data: {
          deploymentRunId: run.id,
          attemptNumber,
          correlationId,
          status: run.status,
          jenkinsJobName: this.config.jenkinsJobName,
          stagedBuildId,
        },
      });

      const order: BuildStageName[] = [
        BuildStageName.SOURCE_RETRIEVAL,
        BuildStageName.DEPENDENCY_INSTALL,
        BuildStageName.TESTS,
        BuildStageName.APP_BUILD,
        BuildStageName.IMAGE_GENERATION,
        BuildStageName.VULNERABILITY_SCAN,
        BuildStageName.SMOKE_TEST,
        BuildStageName.ARTIFACT_REGISTRATION,
      ];

      for (let i = 0; i < order.length; i += 1) {
        await tx.buildStage.create({
          data: {
            deploymentRunId: run.id,
            buildAttemptId: attempt.id,
            stage: order[i],
            orderIndex: i + 1,
            status: BuildStageStatus.PENDING,
          },
        });
      }

      return attempt;
    });
  }

  private async updateStage(
    buildAttemptId: string,
    stage: BuildStageName,
    status: BuildStageStatus,
    summary?: string,
    durationMs?: number,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.buildStage.updateMany({
      where: { buildAttemptId, stage },
      data: {
        status,
        ...(summary !== undefined ? { summary: summary.slice(0, 400) } : {}),
        ...(status === BuildStageStatus.RUNNING ? { startedAt: now } : {}),
        ...(status !== BuildStageStatus.PENDING && status !== BuildStageStatus.RUNNING
          ? { finishedAt: now, ...(durationMs !== undefined ? { durationMs } : {}) }
          : {}),
      },
    });
  }

  private async checkAndHandleBuildCancel(
    runId: string,
    claimToken: string,
    buildAttempt: BuildAttempt | null,
    queueId: string | null,
    buildNumber: number | null,
  ): Promise<boolean> {
    const current = await this.prisma.deploymentRun.findUnique({
      where: { id: runId },
      select: { status: true, claimToken: true, cancelRequestedAt: true },
    });
    if (
      !current ||
      current.claimToken !== claimToken ||
      current.cancelRequestedAt === null
    ) {
      return false;
    }

    if (this.buildProvider) {
      if (buildNumber) {
        await this.buildProvider.stopBuild(this.config.jenkinsJobName, buildNumber);
      } else if (queueId) {
        await this.buildProvider.cancelQueueItem(queueId);
      }
    }

    await this.cancelBuildRun(runId, claimToken, buildAttempt, null);
    return true;
  }

  private async cancelBuildRun(
    runId: string,
    claimToken: string,
    buildAttempt: BuildAttempt | null,
    activeStage: BuildStageName | null,
  ): Promise<void> {
    const now = new Date();
    const seq = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deploymentRun.updateMany({
        where: { id: runId, claimToken },
        data: {
          status: DeploymentRunStatus.CANCELLED,
          cancelledAt: now,
          buildFinishedAt: now,
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      if (updated.count !== 1) return null;

      if (buildAttempt) {
        await tx.buildAttempt.update({
          where: { id: buildAttempt.id },
          data: {
            status: DeploymentRunStatus.CANCELLED,
            finishedAt: now,
            durationMs: Date.now() - buildAttempt.startedAt.getTime(),
          },
        });
        if (activeStage) {
          await tx.buildStage.updateMany({
            where: { buildAttemptId: buildAttempt.id, stage: activeStage },
            data: { status: BuildStageStatus.CANCELLED, finishedAt: now },
          });
        }
      }

      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: runId,
          type: 'RUN_CANCELLED',
          level: DeploymentEventLevel.INFO,
          status: DeploymentRunStatus.CANCELLED,
          attemptNumber: buildAttempt?.attemptNumber ?? 1,
          message: 'Build run cancelled cooperatively.',
        },
      });
      return ev.seq;
    });

    if (seq !== null) {
      await this.emitNotify(runId, seq);
      const runInfo = await this.prisma.deploymentRun
        .findUnique({
          where: { id: runId },
          select: {
            projectId: true,
            requestedByUserId: true,
            target: true,
            correlationId: true,
            commitSha: true,
            project: { select: { name: true } },
          },
        })
        .catch(() => null);
      if (runInfo) {
        await recordWorkerAudit(this.prisma, {
          actorUserId: runInfo.requestedByUserId,
          actorType: AuditActorType.SYSTEM,
          actorLabel: 'worker',
          projectId: runInfo.projectId,
          projectName: runInfo.project.name,
          target: runInfo.target,
          action: 'DEPLOYMENT_CANCELLED',
          decision: AuditDecision.SYSTEM,
          outcome: AuditOutcome.CANCELLED,
          reasonCode: 'CANCELLED',
          summary: `Build/deployment run ${runInfo.commitSha.slice(0, 7)} cancelled cleanly.`,
          correlationId: runInfo.correlationId ?? runId,
          metadata: { runId },
        });
      }
      await this.syncAnyLinkedDeployFailure({
        deploymentRunId: runId,
        status: 'CANCELLED',
        failureCode: 'CANCELLED',
        failureMessage: 'Deployment run cancelled by user request.',
      });
    }
  }

  private async markBuildTimedOut(
    run: DeploymentRun,
    claimToken: string,
    buildAttempt: BuildAttempt | null,
    activeStage: BuildStageName | null,
    message: string,
  ): Promise<void> {
    const now = new Date();
    const seq = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deploymentRun.updateMany({
        where: { id: run.id, claimToken },
        data: {
          status: DeploymentRunStatus.TIMED_OUT,
          timedOutAt: now,
          buildFinishedAt: now,
          finishedAt: now,
          failureCode: 'BUILD_TIMEOUT',
          failureMessage: message,
          failureRetryable: true,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      if (updated.count !== 1) return null;

      if (buildAttempt) {
        await tx.buildAttempt.update({
          where: { id: buildAttempt.id },
          data: {
            status: DeploymentRunStatus.TIMED_OUT,
            finishedAt: now,
            durationMs: Date.now() - buildAttempt.startedAt.getTime(),
            failureCode: 'BUILD_TIMEOUT',
            failureMessage: message,
          },
        });
        if (activeStage) {
          await tx.buildStage.updateMany({
            where: { buildAttemptId: buildAttempt.id, stage: activeStage },
            data: {
              status: BuildStageStatus.TIMED_OUT,
              summary: message,
              finishedAt: now,
            },
          });
        }
      }

      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: run.id,
          type: 'RUN_TIMED_OUT',
          level: DeploymentEventLevel.ERROR,
          status: DeploymentRunStatus.TIMED_OUT,
          attemptNumber: buildAttempt?.attemptNumber ?? run.buildAttemptNumber,
          message,
          metadata: { code: 'BUILD_TIMEOUT' },
        },
      });
      return ev.seq;
    });

    if (seq !== null) {
      await this.emitNotify(run.id, seq);
      await this.syncAnyLinkedDeployFailure({
        deploymentRunId: run.id,
        status: 'TIMED_OUT',
        failureCode: 'BUILD_TIMEOUT',
        failureMessage: message,
      });
    }
  }

  private async markRunTimedOut(
    run: DeploymentRun,
    claimToken: string,
    attemptNumber: number,
    message: string,
  ): Promise<void> {
    const now = new Date();
    const seq = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deploymentRun.updateMany({
        where: { id: run.id, claimToken },
        data: {
          status: DeploymentRunStatus.TIMED_OUT,
          timedOutAt: now,
          finishedAt: now,
          failureCode: 'PREFLIGHT_TIMEOUT',
          failureMessage: message,
          failureRetryable: true,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      if (updated.count !== 1) return null;

      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: run.id,
          type: 'RUN_TIMED_OUT',
          level: DeploymentEventLevel.ERROR,
          status: DeploymentRunStatus.TIMED_OUT,
          attemptNumber,
          message,
          metadata: { code: 'PREFLIGHT_TIMEOUT' },
        },
      });
      return ev.seq;
    });

    if (seq !== null) {
      await this.emitNotify(run.id, seq);
      await this.syncAnyLinkedDeployFailure({
        deploymentRunId: run.id,
        status: 'TIMED_OUT',
        failureCode: 'PREFLIGHT_TIMEOUT',
        failureMessage: message,
      });
    }
  }

  private async failBuildRun(
    run: DeploymentRun,
    claimToken: string,
    buildAttempt: BuildAttempt | null,
    activeStage: BuildStageName | null,
    code: string,
    rawMessage: string,
    retryable: boolean,
  ): Promise<void> {
    const safeMessage = sanitizeFailureMessage(rawMessage);
    const now = new Date();
    const seq = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deploymentRun.updateMany({
        where: { id: run.id, claimToken },
        data: {
          status: DeploymentRunStatus.FAILED,
          failureCode: code,
          failureMessage: safeMessage,
          failureRetryable: retryable,
          buildFinishedAt: now,
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      if (updated.count !== 1) return null;

      if (buildAttempt && buildAttempt.status !== DeploymentRunStatus.IMAGE_READY) {
        await tx.buildAttempt.updateMany({
          where: {
            id: buildAttempt.id,
            status: { not: DeploymentRunStatus.IMAGE_READY },
          },
          data: {
            status: DeploymentRunStatus.FAILED,
            finishedAt: now,
            durationMs: Date.now() - buildAttempt.startedAt.getTime(),
            failureCode: code,
            failureMessage: safeMessage,
          },
        });
        if (activeStage) {
          await tx.buildStage.updateMany({
            where: {
              buildAttemptId: buildAttempt.id,
              stage: activeStage,
              status: BuildStageStatus.RUNNING,
            },
            data: {
              status: BuildStageStatus.FAILED,
              summary: safeMessage.slice(0, 400),
              finishedAt: now,
            },
          });
        }
      }

      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: run.id,
          type: 'RUN_FAILED',
          level: DeploymentEventLevel.ERROR,
          status: DeploymentRunStatus.FAILED,
          attemptNumber: buildAttempt?.attemptNumber ?? run.buildAttemptNumber,
          message: safeMessage,
          metadata: { code, retryable },
        },
      });
      return ev.seq;
    });

    this.emitStructuredLog({
      run,
      attemptNumber: buildAttempt?.attemptNumber ?? run.buildAttemptNumber,
      stage: activeStage ?? 'BUILD',
      severity: 'ERROR',
      message: `${code}: ${safeMessage}`,
    });

    if (seq !== null) {
      await this.emitNotify(run.id, seq);
      const projectRow = await this.prisma.project
        .findUnique({ where: { id: run.projectId }, select: { ownerId: true, name: true } })
        .catch(() => null);
      if (projectRow) {
        const activeRuntime = await this.prisma.applicationRuntime
          .findFirst({
            where: { projectId: run.projectId, target: run.target, observedState: AppRuntimeState.RUNNING },
            select: { activeCommitSha: true },
          })
          .catch(() => null);
        await recordWorkerAudit(this.prisma, {
          actorUserId: run.requestedByUserId,
          actorType: AuditActorType.SYSTEM,
          actorLabel: 'worker',
          projectId: run.projectId,
          projectName: projectRow.name,
          target: run.target,
          action: 'BUILD_RUN_FAILED',
          decision: AuditDecision.SYSTEM,
          outcome: AuditOutcome.FAILED,
          reasonCode: code,
          summary: safeMessage,
          correlationId: run.correlationId ?? run.id,
          metadata: { runId: run.id, stage: activeStage ?? null },
        });
        await upsertWorkerNotification(this.prisma, {
          userId: projectRow.ownerId,
          projectId: run.projectId,
          deploymentRunId: run.id,
          severity: activeRuntime ? NotificationSeverity.WARNING : NotificationSeverity.CRITICAL,
          category: NotificationCategory.DEPLOYMENT_FAILED,
          title: activeRuntime
            ? `${projectRow.name} release build failed (${activeRuntime.activeCommitSha?.slice(0, 7) ?? 'active'} stays serving)`
            : `${projectRow.name} release build failed`,
          message: activeRuntime
            ? `${safeMessage} Existing active release ${activeRuntime.activeCommitSha?.slice(0, 7) ?? ''} remains healthy and serving.`
            : safeMessage,
          linkPath: `/projects/${run.projectId}/runs/${run.id}`,
          dedupeKey: `run-failed:${run.id}`,
        }, this.notifyUserNotification);
      }
      await this.syncAnyLinkedDeployFailure({
        deploymentRunId: run.id,
        status: 'FAILED',
        failureCode: code,
        failureMessage: safeMessage,
      });
    }
  }

  private async syncAnyLinkedDeployFailure(params: {
    deploymentRunId: string;
    status: 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
    failureCode: string;
    failureMessage: string;
  }): Promise<void> {
    if (this.runtimeOrchestrator) {
      await this.runtimeOrchestrator.syncLinkedDeployFailure(params).catch(() => undefined);
    }
    const op = await this.prisma.runtimeOperation.findFirst({
      where: {
        deploymentRunId: params.deploymentRunId,
        status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
      },
      include: { runtime: true },
    });
    if (!op) return;

    const now = new Date();
    const nextOpStatus =
      params.status === 'CANCELLED'
        ? RuntimeOperationStatus.CANCELLED
        : params.status === 'TIMED_OUT'
          ? RuntimeOperationStatus.TIMED_OUT
          : RuntimeOperationStatus.FAILED;

    await this.prisma.$transaction(async (tx) => {
      await tx.runtimeOperation.updateMany({
        where: {
          id: op.id,
          status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
        },
        data: {
          status: nextOpStatus,
          phase: nextOpStatus,
          failureCode: params.failureCode,
          failureMessage: params.failureMessage,
          finishedAt: now,
        },
      });
      await tx.runtimeOperationEvent.create({
        data: {
          runtimeId: op.runtimeId,
          runtimeOperationId: op.id,
          type: `DEPLOY_${nextOpStatus}`,
          level: DeploymentEventLevel.ERROR,
          status: nextOpStatus,
          phase: nextOpStatus,
          message: params.failureMessage,
          metadata: { code: params.failureCode },
        },
      });
      await tx.applicationRuntime.updateMany({
        where: { id: op.runtimeId },
        data: {
          lastErrorCode: params.failureCode,
          lastErrorMessage: params.failureMessage,
          ...(op.runtime.activeGeneration === 0
            ? { observedState: AppRuntimeState.FAILED }
            : {}),
        },
      });
    });

    await this.notifyRuntimeEvent?.({
      projectId: op.projectId,
      runtimeId: op.runtimeId,
      operationId: op.id,
    });
  }

  private async recordRunEvent(
    runId: string,
    type: string,
    level: DeploymentEventLevel,
    status: DeploymentRunStatus,
    attemptNumber: number,
    message: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const ev = await this.prisma.deploymentEvent.create({
      data: {
        deploymentRunId: runId,
        type,
        level,
        status,
        attemptNumber,
        message,
        ...(metadata ? { metadata: metadata as Prisma.InputJsonValue } : {}),
      },
    });
    await this.emitNotify(runId, ev.seq);
  }

  private assertWithinDeadline(
    deadlineMs: number,
    code: string,
    message: string,
  ): void {
    if (Date.now() > deadlineMs) {
      throw new PreflightError(code, message, false);
    }
  }

  private startLeaseHeartbeat(runId: string, claimToken: string): NodeJS.Timeout {
    const heartbeatIntervalMs = Math.max(500, Math.floor(this.config.leaseMs / 2));
    const heartbeat = setInterval(() => {
      void this.prisma.deploymentRun
        .updateMany({
          where: {
            id: runId,
            claimToken,
          },
          data: {
            leaseExpiresAt: new Date(Date.now() + this.config.leaseMs),
          },
        })
        .catch(() => undefined);
    }, heartbeatIntervalMs);
    heartbeat.unref();
    return heartbeat;
  }

  private async claimPreflightRun(
    runId: string,
    claimToken: string,
  ): Promise<
    | { kind: 'claimed'; run: DeploymentRun; eventSeq: number }
    | { kind: 'cancelled'; eventSeq: number }
    | { kind: 'exhausted'; eventSeq: number; message: string }
    | { kind: 'ignored'; reason: string }
  > {
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.deploymentRun.findUnique({ where: { id: runId } });
      if (!run) {
        return { kind: 'ignored', reason: 'run_not_found' };
      }

      if (
        isTerminalDeploymentRunStatus(run.status) ||
        run.status === DeploymentRunStatus.READY_FOR_BUILD
      ) {
        return {
          kind: 'ignored',
          reason: `already_${run.status.toLowerCase()}`,
        };
      }

      const now = new Date();
      const leaseExpiresAt = new Date(now.getTime() + this.config.leaseMs);

      if (run.status === DeploymentRunStatus.QUEUED) {
        if (run.cancelRequestedAt !== null) {
          const cancelled = await tx.deploymentRun.updateMany({
            where: {
              id: run.id,
              status: DeploymentRunStatus.QUEUED,
            },
            data: {
              status: DeploymentRunStatus.CANCELLED,
              cancelledAt: now,
              finishedAt: now,
              claimToken: null,
              leaseExpiresAt: null,
            },
          });
          if (cancelled.count !== 1) {
            return { kind: 'ignored', reason: 'claim_race' };
          }
          const ev = await tx.deploymentEvent.create({
            data: {
              deploymentRunId: run.id,
              type: 'RUN_CANCELLED',
              level: DeploymentEventLevel.INFO,
              status: DeploymentRunStatus.CANCELLED,
              attemptNumber: run.attemptNumber,
              message: 'Deployment run cancelled before validation started.',
            },
          });
          return { kind: 'cancelled', eventSeq: ev.seq };
        }

        const nextAttempt = run.attemptNumber + 1;
        const claimed = await tx.deploymentRun.updateMany({
          where: {
            id: run.id,
            status: DeploymentRunStatus.QUEUED,
            cancelRequestedAt: null,
          },
          data: {
            status: DeploymentRunStatus.VALIDATING,
            claimToken,
            leaseExpiresAt,
            attemptNumber: nextAttempt,
            startedAt: run.startedAt ?? now,
            failureCode: null,
            failureMessage: null,
            failureRetryable: null,
          },
        });

        if (claimed.count !== 1) {
          return { kind: 'ignored', reason: 'queued_claim_race' };
        }

        const updatedRun = await tx.deploymentRun.findUniqueOrThrow({
          where: { id: run.id },
        });
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'PREFLIGHT_STARTED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.VALIDATING,
            attemptNumber: nextAttempt,
            message: `Starting preflight validation (attempt ${nextAttempt} of ${run.maxAttempts}).`,
            metadata: { attemptNumber: nextAttempt, maxAttempts: run.maxAttempts },
          },
        });
        return { kind: 'claimed', run: updatedRun, eventSeq: ev.seq };
      }

      if (run.leaseExpiresAt && run.leaseExpiresAt.getTime() > now.getTime()) {
        return { kind: 'ignored', reason: 'duplicate_delivery_active_lease' };
      }

      if (run.cancelRequestedAt !== null) {
        const cancelled = await tx.deploymentRun.updateMany({
          where: {
            id: run.id,
            status: DeploymentRunStatus.VALIDATING,
            OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
          },
          data: {
            status: DeploymentRunStatus.CANCELLED,
            cancelledAt: now,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (cancelled.count !== 1) {
          return { kind: 'ignored', reason: 'expired_cancel_race' };
        }
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_CANCELLED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.CANCELLED,
            attemptNumber: run.attemptNumber,
            message: 'Deployment run cancelled while recovering interrupted worker.',
          },
        });
        return { kind: 'cancelled', eventSeq: ev.seq };
      }

      const nextAttempt = run.attemptNumber + 1;
      if (nextAttempt > run.maxAttempts) {
        const message = `Exceeded maximum automatic recovery attempts (${run.maxAttempts}) after worker interruption.`;
        const failed = await tx.deploymentRun.updateMany({
          where: {
            id: run.id,
            status: DeploymentRunStatus.VALIDATING,
            OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
          },
          data: {
            status: DeploymentRunStatus.FAILED,
            failureCode: 'WORKER_RECOVERY_EXHAUSTED',
            failureMessage: message,
            failureRetryable: true,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (failed.count !== 1) {
          return { kind: 'ignored', reason: 'recovery_exhaust_race' };
        }
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_FAILED',
            level: DeploymentEventLevel.ERROR,
            status: DeploymentRunStatus.FAILED,
            attemptNumber: run.attemptNumber,
            message,
            metadata: { code: 'WORKER_RECOVERY_EXHAUSTED', retryable: true },
          },
        });
        return { kind: 'exhausted', eventSeq: ev.seq, message };
      }

      const recovered = await tx.deploymentRun.updateMany({
        where: {
          id: run.id,
          status: DeploymentRunStatus.VALIDATING,
          OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
        },
        data: {
          claimToken,
          leaseExpiresAt,
          attemptNumber: nextAttempt,
        },
      });

      if (recovered.count !== 1) {
        return { kind: 'ignored', reason: 'recovery_claim_race' };
      }

      const updatedRun = await tx.deploymentRun.findUniqueOrThrow({
        where: { id: run.id },
      });
      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: run.id,
          type: 'PREFLIGHT_RECOVERED',
          level: DeploymentEventLevel.WARN,
          status: DeploymentRunStatus.VALIDATING,
          attemptNumber: nextAttempt,
          message: `Recovered interrupted preflight validation (attempt ${nextAttempt} of ${run.maxAttempts}).`,
          metadata: { attemptNumber: nextAttempt, maxAttempts: run.maxAttempts },
        },
      });
      return { kind: 'claimed', run: updatedRun, eventSeq: ev.seq };
    });
  }

  private async claimBuildRun(
    runId: string,
    claimToken: string,
  ): Promise<
    | { kind: 'claimed'; run: DeploymentRun; eventSeq: number | null }
    | { kind: 'cancelled'; eventSeq: number }
    | { kind: 'ignored'; reason: string }
  > {
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.deploymentRun.findUnique({ where: { id: runId } });
      if (!run) {
        return { kind: 'ignored', reason: 'run_not_found' };
      }

      if (isTerminalDeploymentRunStatus(run.status)) {
        return { kind: 'ignored', reason: `already_${run.status.toLowerCase()}` };
      }

      if (
        run.status !== DeploymentRunStatus.BUILD_QUEUED &&
        run.status !== DeploymentRunStatus.BUILDING &&
        run.status !== DeploymentRunStatus.SCANNING
      ) {
        return { kind: 'ignored', reason: `unexpected_status_${run.status.toLowerCase()}` };
      }

      const now = new Date();
      const leaseExpiresAt = new Date(now.getTime() + this.config.leaseMs);

      if (run.cancelRequestedAt !== null) {
        const cancelled = await tx.deploymentRun.updateMany({
          where: {
            id: run.id,
            status: run.status,
            OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
          },
          data: {
            status: DeploymentRunStatus.CANCELLED,
            cancelledAt: now,
            buildFinishedAt: now,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (cancelled.count !== 1) {
          return { kind: 'ignored', reason: 'build_cancel_race' };
        }
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_CANCELLED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.CANCELLED,
            attemptNumber: Math.max(1, run.buildAttemptNumber),
            message: 'Build run cancelled before execution.',
          },
        });
        return { kind: 'cancelled', eventSeq: ev.seq };
      }

      if (
        run.claimToken &&
        run.leaseExpiresAt &&
        run.leaseExpiresAt.getTime() > now.getTime()
      ) {
        return { kind: 'ignored', reason: 'duplicate_delivery_active_lease' };
      }

      const nextBuildAttempt = Math.max(1, run.buildAttemptNumber);
      const claimed = await tx.deploymentRun.updateMany({
        where: {
          id: run.id,
          status: run.status,
          OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
        },
        data: {
          claimToken,
          leaseExpiresAt,
          buildAttemptNumber: nextBuildAttempt,
          buildStartedAt: run.buildStartedAt ?? now,
        },
      });
      if (claimed.count !== 1) {
        return { kind: 'ignored', reason: 'build_claim_race' };
      }

      const updated = await tx.deploymentRun.findUniqueOrThrow({ where: { id: run.id } });
      let eventSeq: number | null = null;
      if (run.status === DeploymentRunStatus.BUILDING || run.status === DeploymentRunStatus.SCANNING) {
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'BUILD_RECOVERED',
            level: DeploymentEventLevel.WARN,
            status: run.status,
            attemptNumber: nextBuildAttempt,
            message: `Worker recovered in-progress build tracking after interruption.`,
          },
        });
        eventSeq = ev.seq;
      }

      return { kind: 'claimed', run: updated, eventSeq };
    });
  }

  private async transitionPreflightToBuildQueued(params: {
    run: DeploymentRun;
    claimToken: string;
    framework: PreparedConfigSnapshotDto['framework'];
    variableCount: number;
    secretRefCount: number;
  }): Promise<'build_queued' | 'cancelled' | 'ignored'> {
    const { run, claimToken, framework, variableCount, secretRefCount } = params;
    const now = new Date();
    const handoffSummary: DeploymentHandoffSummaryDto = {
      handoffStatus: 'READY_FOR_BUILD',
      target: run.target,
      framework,
      repoFullName: run.repoFullName,
      branch: run.branch,
      commitSha: run.commitSha,
      configVersion: run.configVersion,
      variableCount,
      secretRefCount,
      installationVerified: true,
      commitVerified: true,
      validatedAt: now.toISOString(),
    };

    const outcome = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deploymentRun.updateMany({
        where: {
          id: run.id,
          status: DeploymentRunStatus.VALIDATING,
          claimToken,
          cancelRequestedAt: null,
        },
        data: {
          status: DeploymentRunStatus.BUILD_QUEUED,
          readyForBuildAt: now,
          buildAttemptNumber: 1,
          buildStartedAt: now,
          leaseExpiresAt: new Date(now.getTime() + this.config.leaseMs),
          handoffSummary: handoffSummary as unknown as Prisma.InputJsonValue,
        },
      });

      if (updated.count === 1) {
        await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_READY_FOR_BUILD',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.READY_FOR_BUILD,
            attemptNumber: run.attemptNumber,
            message: `Preflight checks passed. Advancing authorized revision to Jenkins build queue.`,
            metadata: {
              handoffStatus: 'READY_FOR_BUILD',
              commitSha: run.commitSha,
              configVersion: run.configVersion,
            },
          },
        });
        const ev2 = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'BUILD_QUEUED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.BUILD_QUEUED,
            attemptNumber: 1,
            message: `Queued Jenkins application build for ${run.repoFullName} @ ${run.commitSha.slice(0, 7)}.`,
          },
        });
        return { kind: 'build_queued' as const, seq: ev2.seq };
      }

      const current = await tx.deploymentRun.findUnique({
        where: { id: run.id },
        select: { status: true, claimToken: true, cancelRequestedAt: true },
      });
      if (
        current &&
        current.status === DeploymentRunStatus.VALIDATING &&
        current.claimToken === claimToken &&
        current.cancelRequestedAt !== null
      ) {
        await tx.deploymentRun.updateMany({
          where: { id: run.id, claimToken },
          data: {
            status: DeploymentRunStatus.CANCELLED,
            cancelledAt: now,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_CANCELLED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.CANCELLED,
            attemptNumber: run.attemptNumber,
            message: 'Deployment run cancelled cooperatively before starting build.',
          },
        });
        return { kind: 'cancelled' as const, seq: ev.seq };
      }

      return { kind: 'ignored' as const, seq: null };
    });

    if (outcome.seq !== null) {
      await this.emitNotify(run.id, outcome.seq);
    }
    return outcome.kind;
  }

  private async verifyPreparedSnapshot(run: DeploymentRun) {
    const snapshot = await this.prisma.preparedDeployment.findUnique({
      where: { id: run.preparedDeploymentId },
    });

    if (!snapshot) {
      throw new PreflightError(
        'PREPARED_SNAPSHOT_MISSING',
        'Prepared deployment snapshot no longer exists.',
        false,
      );
    }

    if (
      snapshot.projectId !== run.projectId ||
      snapshot.target !== run.target ||
      snapshot.githubRepoId !== run.githubRepoId ||
      snapshot.commitSha !== run.commitSha ||
      snapshot.configVersion !== run.configVersion
    ) {
      throw new PreflightError(
        'PREPARED_SNAPSHOT_MISMATCH',
        'Prepared deployment snapshot does not match the queued run metadata.',
        false,
      );
    }

    return snapshot;
  }

  private verifyFrameworkConfig(run: DeploymentRun): PreparedConfigSnapshotDto {
    const rawSnapshot = run.configSnapshot as unknown as PreparedConfigSnapshotDto;
    const parsed = validateConfigSnapshotForTarget(run.target, rawSnapshot);
    if (!parsed.success) {
      const detail = parsed.error.issues[0]?.message || 'Invalid application configuration.';
      throw new PreflightError(
        'INVALID_CONFIG_SNAPSHOT',
        `Saved ${run.target} configuration v${run.configVersion} failed validation: ${detail}`,
        false,
      );
    }
    return rawSnapshot;
  }

  private async verifyVariableReferences(run: DeploymentRun): Promise<{
    total: number;
    secretCount: number;
  }> {
    const refs = Array.isArray(run.variableRefs)
      ? (run.variableRefs as unknown as PreparedVariableRefDto[])
      : [];

    let secretCount = 0;

    for (const ref of refs) {
      if (ref.isSecret) {
        secretCount += 1;
      }

      const revision = await this.prisma.projectVariableRevision.findUnique({
        where: {
          projectId_target_key_version: {
            projectId: run.projectId,
            target: run.target,
            key: ref.key,
            version: ref.version,
          },
        },
      });

      const currentVar = revision
        ? null
        : await this.prisma.projectVariable.findUnique({
            where: {
              projectId_target_key: {
                projectId: run.projectId,
                target: run.target,
                key: ref.key,
              },
            },
          });

      const resolved =
        revision ??
        (currentVar && currentVar.version === ref.version ? currentVar : null);

      if (!resolved || resolved.isSecret !== ref.isSecret) {
        throw new PreflightError(
          'MISSING_VARIABLE_REFERENCE',
          `Required ${ref.isSecret ? 'secret' : 'variable'} reference "${ref.key}" (v${ref.version}) is missing for target ${run.target}.`,
          false,
        );
      }

      if (ref.isSecret) {
        if (!resolved.encryptedValue) {
          throw new PreflightError(
            'SECRET_CIPHERTEXT_MISSING',
            `Encrypted payload missing for secret reference "${ref.key}" (v${ref.version}).`,
            false,
          );
        }
        if (!this.config.encryptionKey) {
          throw new PreflightError(
            'ENCRYPTION_NOT_CONFIGURED',
            'Worker encryption key (APP_ENCRYPTION_KEY) is not configured to verify secret references.',
            false,
          );
        }
        try {
          const aad = `var:${run.projectId}:${run.target}:${ref.key}`;
          verifyEncryptedSecretEnvelope(
            resolved.encryptedValue,
            aad,
            this.config.encryptionKey,
          );
        } catch {
          throw new PreflightError(
            'SECRET_VERIFICATION_FAILED',
            `Encrypted secret "${ref.key}" (v${ref.version}) could not be verified with the active encryption key.`,
            false,
          );
        }
      } else if (resolved.plainValue === null) {
        throw new PreflightError(
          'VARIABLE_VALUE_MISSING',
          `Plain value missing for variable reference "${ref.key}" (v${ref.version}).`,
          false,
        );
      }
    }

    return { total: refs.length, secretCount };
  }

  private async verifyGitHubInstallationAndCommit(run: DeploymentRun): Promise<void> {
    if (!run.installationId) {
      throw new PreflightError(
        'GITHUB_INSTALLATION_MISSING',
        'No GitHub App installation ID is associated with this repository snapshot.',
        false,
      );
    }

    const privateKeyPem = readGitHubPrivateKeyPem(this.config.githubPrivateKeyPath);
    if (!this.config.githubAppId || !privateKeyPem) {
      throw new PreflightError(
        'GITHUB_APP_NOT_CONFIGURED',
        'GitHub App credentials (GITHUB_APP_ID / private key PEM) are not configured on the worker.',
        false,
      );
    }

    const slashIndex = run.repoFullName.indexOf('/');
    if (slashIndex <= 0 || slashIndex === run.repoFullName.length - 1) {
      throw new PreflightError(
        'INVALID_REPOSITORY_NAME',
        `Invalid repository name "${run.repoFullName}".`,
        false,
      );
    }

    const owner = run.repoFullName.slice(0, slashIndex);
    const repo = run.repoFullName.slice(slashIndex + 1);
    const repoIdNum = Number(run.githubRepoId);
    if (!Number.isSafeInteger(repoIdNum) || repoIdNum <= 0) {
      throw new PreflightError(
        'INVALID_GITHUB_REPO_ID',
        'Recorded GitHub repository ID is invalid.',
        false,
      );
    }

    const installationToken =
      await this.githubClient.createInstallationAccessToken({
        appId: this.config.githubAppId,
        privateKeyPem,
        installationId: run.installationId,
        repositoryId: repoIdNum,
      });

    await this.githubClient.verifyRepositoryAndCommit({
      token: installationToken,
      owner,
      repo,
      expectedRepoId: run.githubRepoId,
      commitSha: run.commitSha,
    });
  }

  private async recordCheckPassed(
    runId: string,
    claimToken: string,
    attemptNumber: number,
    checkName: string,
    message: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const seq = await this.prisma.$transaction(async (tx) => {
      const current = await tx.deploymentRun.findUnique({
        where: { id: runId },
        select: { status: true, claimToken: true },
      });
      if (
        !current ||
        current.status !== DeploymentRunStatus.VALIDATING ||
        current.claimToken !== claimToken
      ) {
        return null;
      }
      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: runId,
          type: 'PREFLIGHT_CHECK_PASSED',
          level: DeploymentEventLevel.INFO,
          status: DeploymentRunStatus.VALIDATING,
          attemptNumber,
          message,
          metadata: { ...metadata, check: checkName } as Prisma.InputJsonValue,
        },
      });
      return ev.seq;
    });

    if (seq !== null) {
      await this.emitNotify(runId, seq);
    }
  }

  private async finalizeIfCancelled(
    runId: string,
    claimToken: string,
    attemptNumber: number,
  ): Promise<boolean> {
    const seq = await this.prisma.$transaction(async (tx) => {
      const current = await tx.deploymentRun.findUnique({
        where: { id: runId },
        select: { status: true, claimToken: true, cancelRequestedAt: true },
      });
      if (
        !current ||
        current.status !== DeploymentRunStatus.VALIDATING ||
        current.claimToken !== claimToken ||
        current.cancelRequestedAt === null
      ) {
        return null;
      }

      const now = new Date();
      const updated = await tx.deploymentRun.updateMany({
        where: {
          id: runId,
          status: DeploymentRunStatus.VALIDATING,
          claimToken,
          cancelRequestedAt: { not: null },
        },
        data: {
          status: DeploymentRunStatus.CANCELLED,
          cancelledAt: now,
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });

      if (updated.count !== 1) {
        return null;
      }

      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: runId,
          type: 'RUN_CANCELLED',
          level: DeploymentEventLevel.INFO,
          status: DeploymentRunStatus.CANCELLED,
          attemptNumber,
          message: 'Deployment run cancelled cooperatively during preflight validation.',
        },
      });
      return ev.seq;
    });

    if (seq !== null) {
      await this.emitNotify(runId, seq);
      if (this.runtimeOrchestrator) {
        await this.runtimeOrchestrator
          .syncLinkedDeployFailure({
            deploymentRunId: runId,
            status: 'CANCELLED',
            failureCode: 'CANCELLED',
            failureMessage: 'Deployment run cancelled by user request.',
          })
          .catch(() => undefined);
      }
      return true;
    }
    return false;
  }

  private async commitReadyForBuild(params: {
    run: DeploymentRun;
    claimToken: string;
    framework: PreparedConfigSnapshotDto['framework'];
    variableCount: number;
    secretRefCount: number;
  }): Promise<'ready_for_build' | 'cancelled' | 'ignored'> {
    const { run, claimToken, framework, variableCount, secretRefCount } = params;
    const now = new Date();

    const handoffSummary: DeploymentHandoffSummaryDto = {
      handoffStatus: 'READY_FOR_BUILD',
      target: run.target,
      framework,
      repoFullName: run.repoFullName,
      branch: run.branch,
      commitSha: run.commitSha,
      configVersion: run.configVersion,
      variableCount,
      secretRefCount,
      installationVerified: true,
      commitVerified: true,
      validatedAt: now.toISOString(),
    };

    const outcome = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.deploymentRun.updateMany({
        where: {
          id: run.id,
          status: DeploymentRunStatus.VALIDATING,
          claimToken,
          cancelRequestedAt: null,
        },
        data: {
          status: DeploymentRunStatus.READY_FOR_BUILD,
          readyForBuildAt: now,
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
          failureCode: null,
          failureMessage: null,
          failureRetryable: null,
          handoffSummary: handoffSummary as unknown as Prisma.InputJsonValue,
        },
      });

      if (updated.count === 1) {
        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_READY_FOR_BUILD',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.READY_FOR_BUILD,
            attemptNumber: run.attemptNumber,
            message: `Preflight checks passed. Run is ${DEPLOYMENT_RUN_STATUS_LABELS.READY_FOR_BUILD} (handoff ready for Jenkins integration).`,
            metadata: {
              handoffStatus: 'READY_FOR_BUILD',
              commitSha: run.commitSha,
              configVersion: run.configVersion,
            },
          },
        });
        return { kind: 'ready_for_build' as const, seq: ev.seq };
      }

      const current = await tx.deploymentRun.findUnique({
        where: { id: run.id },
        select: { status: true, claimToken: true, cancelRequestedAt: true },
      });
      if (
        current &&
        current.status === DeploymentRunStatus.VALIDATING &&
        current.claimToken === claimToken &&
        current.cancelRequestedAt !== null
      ) {
        const cancelled = await tx.deploymentRun.updateMany({
          where: {
            id: run.id,
            status: DeploymentRunStatus.VALIDATING,
            claimToken,
          },
          data: {
            status: DeploymentRunStatus.CANCELLED,
            cancelledAt: now,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (cancelled.count === 1) {
          const ev = await tx.deploymentEvent.create({
            data: {
              deploymentRunId: run.id,
              type: 'RUN_CANCELLED',
              level: DeploymentEventLevel.INFO,
              status: DeploymentRunStatus.CANCELLED,
              attemptNumber: run.attemptNumber,
              message: 'Deployment run cancelled cooperatively before completion.',
            },
          });
          return { kind: 'cancelled' as const, seq: ev.seq };
        }
      }

      return { kind: 'ignored' as const, seq: null };
    });

    if (outcome.seq !== null) {
      await this.emitNotify(run.id, outcome.seq);
    }

    return outcome.kind;
  }

  private async handleValidationFailure(
    run: DeploymentRun,
    claimToken: string,
    err: PreflightError,
  ): Promise<'retry' | 'failed' | 'ignored'> {
    const safeMessage = sanitizeFailureMessage(err.message);
    const shouldRetry = err.retryable && run.attemptNumber < run.maxAttempts;
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      if (shouldRetry) {
        const updated = await tx.deploymentRun.updateMany({
          where: {
            id: run.id,
            status: DeploymentRunStatus.VALIDATING,
            claimToken,
            cancelRequestedAt: null,
          },
          data: {
            status: DeploymentRunStatus.QUEUED,
            failureCode: err.code,
            failureMessage: safeMessage,
            failureRetryable: true,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });

        if (updated.count !== 1) {
          return { outcome: 'ignored' as const, seq: null };
        }

        const ev = await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'PREFLIGHT_RETRY_SCHEDULED',
            level: DeploymentEventLevel.WARN,
            status: DeploymentRunStatus.QUEUED,
            attemptNumber: run.attemptNumber,
            message: `${safeMessage} Scheduling retry (${run.attemptNumber}/${run.maxAttempts} attempts used).`,
            metadata: {
              code: err.code,
              retryable: true,
              attemptNumber: run.attemptNumber,
              maxAttempts: run.maxAttempts,
            },
          },
        });
        return { outcome: 'retry' as const, seq: ev.seq };
      }

      const finalMessage = err.retryable
        ? `${safeMessage} Exhausted ${run.maxAttempts} automatic attempt(s).`
        : safeMessage;

      const updated = await tx.deploymentRun.updateMany({
        where: {
          id: run.id,
          status: DeploymentRunStatus.VALIDATING,
          claimToken,
        },
        data: {
          status: DeploymentRunStatus.FAILED,
          failureCode: err.code,
          failureMessage: finalMessage,
          failureRetryable: err.retryable,
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });

      if (updated.count !== 1) {
        return { outcome: 'ignored' as const, seq: null };
      }

      const ev = await tx.deploymentEvent.create({
        data: {
          deploymentRunId: run.id,
          type: 'RUN_FAILED',
          level: DeploymentEventLevel.ERROR,
          status: DeploymentRunStatus.FAILED,
          attemptNumber: run.attemptNumber,
          message: finalMessage,
          metadata: {
            code: err.code,
            retryable: err.retryable,
            attemptNumber: run.attemptNumber,
          },
        },
      });
      return { outcome: 'failed' as const, seq: ev.seq };
    });

    if (result.seq !== null) {
      await this.emitNotify(run.id, result.seq);
      if (result.outcome === 'failed') {
        const projectRow = await this.prisma.project
          .findUnique({ where: { id: run.projectId }, select: { ownerId: true, name: true } })
          .catch(() => null);
        if (projectRow) {
          const activeRuntime = await this.prisma.applicationRuntime
            .findFirst({
              where: { projectId: run.projectId, target: run.target, observedState: AppRuntimeState.RUNNING },
              select: { activeCommitSha: true },
            })
            .catch(() => null);
          await upsertWorkerNotification(this.prisma, {
            userId: projectRow.ownerId,
            projectId: run.projectId,
            deploymentRunId: run.id,
            severity: activeRuntime ? NotificationSeverity.WARNING : NotificationSeverity.CRITICAL,
            category: NotificationCategory.DEPLOYMENT_FAILED,
            title: activeRuntime
              ? `${projectRow.name} deployment validation failed (${activeRuntime.activeCommitSha?.slice(0, 7) ?? 'active'} stays serving)`
              : `${projectRow.name} deployment validation failed`,
            message: sanitizeFailureMessage(err.message),
            linkPath: `/projects/${run.projectId}/runs/${run.id}`,
            dedupeKey: `run-failed:${run.id}`,
          }, this.notifyUserNotification);
        }
      }
      if (result.outcome === 'failed' && this.runtimeOrchestrator) {
        await this.runtimeOrchestrator
          .syncLinkedDeployFailure({
            deploymentRunId: run.id,
            status: 'FAILED',
            failureCode: err.code,
            failureMessage: sanitizeFailureMessage(err.message),
          })
          .catch(() => undefined);
      }
    }

    return result.outcome;
  }

  private classifyError(error: unknown): PreflightError {
    if (error instanceof PreflightError) {
      return error;
    }
    const rawMsg = error instanceof Error ? error.message : 'Unexpected preflight failure.';
    this.logger.warn(`Unexpected worker error: ${sanitizeFailureMessage(rawMsg)}`);
    return new PreflightError(
      'PREFLIGHT_UNEXPECTED_ERROR',
      sanitizeFailureMessage(rawMsg),
      true,
    );
  }

  private async emitNotify(runId: string, seq?: number): Promise<void> {
    if (!this.notifyEvent) {
      return;
    }
    try {
      await this.notifyEvent(runId, seq);
    } catch {
      // Best-effort notification only
    }
  }

  async processGitHubPushIntent(
    payload: GitHubPushIntentJobPayload,
  ): Promise<{ outcome: string; reason?: string; runId?: string }> {
    const intent = await this.prisma.webhookDeploymentIntent.findUnique({
      where: { id: payload.webhookIntentId },
      include: {
        rule: true,
        project: {
          include: {
            repository: true,
            appConfigs: true,
            variables: true,
            infraEnvironment: true,
          },
        },
      },
    });
    if (!intent) {
      return { outcome: 'ignored_not_found' };
    }
    if (intent.status !== AutomationTriggerStatus.QUEUED) {
      return { outcome: 'ignored_non_queued', reason: intent.status };
    }

    const markBlocked = async (reason: string) => {
      await this.prisma.webhookDeploymentIntent.updateMany({
        where: { id: intent.id, status: AutomationTriggerStatus.QUEUED },
        data: { status: AutomationTriggerStatus.BLOCKED, reason: reason.slice(0, 300) },
      });
      await recordWorkerAudit(this.prisma, {
        actorUserId: intent.project.ownerId,
        actorType: AuditActorType.GITHUB_WEBHOOK,
        actorLabel: 'github-push',
        projectId: intent.projectId,
        projectName: intent.project.name,
        target: intent.target,
        action: 'GITHUB_PUSH_BLOCKED',
        decision: AuditDecision.DENY,
        outcome: AuditOutcome.BLOCKED,
        reasonCode: 'PUSH_INTENT_BLOCKED',
        summary: reason.slice(0, 450),
        correlationId: intent.deliveryId,
        metadata: { intentId: intent.id, commitSha: intent.commitSha.slice(0, 12), branch: intent.branch },
      });
      return { outcome: 'blocked', reason };
    };

    const markSuperseded = async (reason: string) => {
      await this.prisma.webhookDeploymentIntent.updateMany({
        where: { id: intent.id, status: AutomationTriggerStatus.QUEUED },
        data: { status: AutomationTriggerStatus.SUPERSEDED, reason: reason.slice(0, 300) },
      });
      await recordWorkerAudit(this.prisma, {
        actorUserId: intent.project.ownerId,
        actorType: AuditActorType.GITHUB_WEBHOOK,
        actorLabel: 'github-push',
        projectId: intent.projectId,
        projectName: intent.project.name,
        target: intent.target,
        action: 'GITHUB_PUSH_SUPERSEDED',
        decision: AuditDecision.SYSTEM,
        outcome: AuditOutcome.CANCELLED,
        reasonCode: 'PUSH_INTENT_SUPERSEDED',
        summary: reason.slice(0, 450),
        correlationId: intent.deliveryId,
        metadata: { intentId: intent.id, commitSha: intent.commitSha.slice(0, 12), branch: intent.branch },
      });
      return { outcome: 'superseded', reason };
    };

    // Coalesce rapid pushes: if a newer QUEUED intent exists for this rule, supersede this older one
    const newerQueued = await this.prisma.webhookDeploymentIntent.findFirst({
      where: {
        ruleId: intent.ruleId,
        status: AutomationTriggerStatus.QUEUED,
        createdAt: { gt: intent.createdAt },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, commitSha: true },
    });
    if (newerQueued) {
      return markSuperseded(`Superseded by newer push ${newerQueued.commitSha.slice(0, 7)}.`);
    }

    const { rule, project } = intent;
    if (!rule.enabled || rule.paused) {
      return markBlocked(rule.pauseReason || 'Automation rule is disabled or paused.');
    }
    if (
      !project.repository ||
      project.repository.githubRepoId !== intent.githubRepoId ||
      project.repository.installationId !== intent.installationId
    ) {
      return markBlocked('Project repository binding or installation changed.');
    }
    const appConfig = project.appConfigs.find((c) => c.target === intent.target) ?? null;
    if (!appConfig || appConfig.version !== intent.configVersion) {
      await this.prisma.projectAutomationRule.update({
        where: { id: rule.id },
        data: {
          paused: true,
          pausedAt: new Date(),
          pauseReason: 'Application configuration changed after automation consent.',
        },
      });
      return markBlocked('Application configuration version changed since consent.');
    }

    const trustedCheck = await this.isRepositoryAuthorizedForBuild(intent.repoFullName);
    if (!trustedCheck.authorized) {
      return markBlocked(trustedCheck.reason);
    }

    // Re-check GitHub App installation access & current branch head freshness
    const pem = readGitHubPrivateKeyPem(this.config.githubPrivateKeyPath);
    if (!this.config.githubAppId || !pem) {
      return markBlocked('GitHub App credentials missing on worker.');
    }
    const [owner, repoName] = intent.repoFullName.split('/');
    if (!owner || !repoName) {
      return markBlocked('Invalid repository full name.');
    }

    const token = await this.githubClient.createInstallationAccessToken({
      appId: this.config.githubAppId,
      privateKeyPem: pem,
      installationId: intent.installationId,
      repositoryId: Number(intent.githubRepoId),
    });
    if (this.githubClient.getBranchHeadSha) {
      const currentHead = await this.githubClient.getBranchHeadSha({
        token,
        owner,
        repo: repoName,
        branch: intent.branch,
      });
      if (currentHead.toLowerCase() !== intent.commitSha.toLowerCase()) {
        // Check if another intent arrived for the newer head; never rewrite this intent's pinned SHA!
        return markSuperseded(
          `Remote branch "${intent.branch}" moved to ${currentHead.slice(0, 7)}; pinned push ${intent.commitSha.slice(0, 7)} superseded cleanly.`,
        );
      }
    }

    // Guard against cancelling any active manual deployment or operation
    const [activeRun, activeOp, activeInfraOp] = await Promise.all([
      this.prisma.deploymentRun.findFirst({
        where: {
          projectId: project.id,
          status: {
            in: [
              DeploymentRunStatus.QUEUED,
              DeploymentRunStatus.VALIDATING,
              DeploymentRunStatus.BUILD_QUEUED,
              DeploymentRunStatus.BUILDING,
              DeploymentRunStatus.SCANNING,
              DeploymentRunStatus.STARTING,
              DeploymentRunStatus.HEALTH_CHECKING,
              DeploymentRunStatus.ROUTING,
            ],
          },
        },
        select: { id: true },
      }),
      this.prisma.runtimeOperation.findFirst({
        where: {
          projectId: project.id,
          target: intent.target,
          status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
        },
        select: { id: true },
      }),
      this.prisma.infraOperation.findFirst({
        where: {
          projectId: project.id,
          status: { in: ['QUEUED', 'IN_PROGRESS'] },
        },
        select: { id: true },
      }),
    ]);
    if (activeRun || activeOp || activeInfraOp) {
      return markBlocked('Active deployment, runtime operation, or infrastructure mutation in progress.');
    }

    if (intent.target === DeployTarget.AWS) {
      const env = project.infraEnvironment;
      const obs = env?.observedResources as {
        bootstrapVerified?: boolean;
        instanceState?: string;
        ssmPingStatus?: string;
      } | null;
      if (
        !rule.awsOperatorOptIn ||
        !env ||
        env.status !== 'READY' ||
        obs?.bootstrapVerified !== true ||
        obs.instanceState !== 'running' ||
        obs.ssmPingStatus !== 'Online'
      ) {
        return markBlocked('AWS EC2 host is not READY, running, and SSM Online.');
      }
    }

    const configSnapshot: PreparedConfigSnapshotDto = {
      framework: appConfig.framework,
      repoRoot: appConfig.repoRoot,
      buildCommand: appConfig.buildCommand,
      outputDirectory: appConfig.outputDirectory,
      startCommand: appConfig.startCommand,
      containerPort: appConfig.containerPort,
      dockerfilePath: appConfig.dockerfilePath,
      healthCheckPath: appConfig.healthCheckPath,
    };
    const targetVars = project.variables.filter((v) => v.target === intent.target);
    const variableRefs: PreparedVariableRefDto[] = targetVars.map((v) => ({
      variableId: v.id,
      key: v.key,
      isSecret: v.isSecret,
      version: v.version,
    }));

    const preparedId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const correlationId = crypto.randomUUID();
    const opId = crypto.randomUUID();

    const created = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.webhookDeploymentIntent.updateMany({
        where: { id: intent.id, status: AutomationTriggerStatus.QUEUED },
        data: { status: AutomationTriggerStatus.RUNNING, reason: 'Launching automated deployment.' },
      });
      if (claimed.count !== 1) {
        return null;
      }

      await tx.preparedDeployment.create({
        data: {
          id: preparedId,
          projectId: project.id,
          requestedByUserId: project.ownerId,
          idempotencyKey: `push-prep:${intent.id}`,
          target: intent.target,
          triggerSource: DeploymentReleaseSource.GITHUB_PUSH,
          webhookIntentId: intent.id,
          installationId: intent.installationId,
          githubRepoId: intent.githubRepoId,
          repoFullName: intent.repoFullName,
          branch: intent.branch,
          commitSha: intent.commitSha,
          configVersion: intent.configVersion,
          configSnapshot: configSnapshot as unknown as Prisma.InputJsonValue,
          variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
        },
      });

      await tx.deploymentRun.create({
        data: {
          id: runId,
          projectId: project.id,
          preparedDeploymentId: preparedId,
          requestedByUserId: project.ownerId,
          idempotencyKey: `push-run:${intent.id}`,
          correlationId,
          autoStartBuild: true,
          deployAfterBuild: true,
          target: intent.target,
          triggerSource: DeploymentReleaseSource.GITHUB_PUSH,
          webhookIntentId: intent.id,
          status: DeploymentRunStatus.QUEUED,
          installationId: intent.installationId,
          githubRepoId: intent.githubRepoId,
          repoFullName: intent.repoFullName,
          branch: intent.branch,
          commitSha: intent.commitSha,
          configVersion: intent.configVersion,
          configSnapshot: configSnapshot as unknown as Prisma.InputJsonValue,
          variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
        },
      });

      await tx.deploymentEvent.create({
        data: {
          deploymentRunId: runId,
          type: 'RUN_QUEUED',
          level: DeploymentEventLevel.INFO,
          status: DeploymentRunStatus.QUEUED,
          attemptNumber: 0,
          message: `Queued automatic ${intent.target} deployment for push ${intent.commitSha.slice(0, 7)} on branch "${intent.branch}".`,
        },
      });

      const isAws = intent.target === DeployTarget.AWS;
      const hostname = isAws
        ? `aws-${project.id.replace(/-/g, '').slice(0, 12)}.ec2.invalid`
        : buildLocalRuntimeHostname(project.slug, project.id);
      const appUrl = isAws ? '' : buildLocalRuntimeUrl(hostname, this.config.appGatewayPort);
      const existingRt = await tx.applicationRuntime.findUnique({
        where: { projectId_target: { projectId: project.id, target: intent.target } },
      });
      const nextGen = existingRt
        ? Math.max(existingRt.activeGeneration, existingRt.nextGeneration) + 1
        : 1;
      const runtime = existingRt
        ? await tx.applicationRuntime.update({
            where: { id: existingRt.id },
            data: { desiredState: RuntimeDesiredState.RUNNING, nextGeneration: nextGen },
          })
        : await tx.applicationRuntime.create({
            data: {
              projectId: project.id,
              target: intent.target,
              routeHostname: hostname,
              routePort: isAws ? 80 : this.config.appGatewayPort,
              applicationUrl: appUrl,
              desiredState: RuntimeDesiredState.RUNNING,
              observedState: AppRuntimeState.DEPLOYING,
              nextGeneration: nextGen,
              ...(isAws && project.infraEnvironment ? { infraEnvironmentId: project.infraEnvironment.id } : {}),
            },
          });

      await tx.runtimeOperation.create({
        data: {
          id: opId,
          runtimeId: runtime.id,
          projectId: project.id,
          requestedByUserId: project.ownerId,
          target: intent.target,
          type:
            existingRt && existingRt.activeGeneration > 0
              ? RuntimeOperationType.REDEPLOY
              : RuntimeOperationType.DEPLOY,
          status: RuntimeOperationStatus.QUEUED,
          idempotencyKey: `push-op:${intent.id}`,
          correlationId,
          preparedDeploymentId: preparedId,
          deploymentRunId: runId,
          targetGeneration: nextGen,
          slot: runtime.activeSlot === RuntimeSlot.BLUE ? RuntimeSlot.GREEN : RuntimeSlot.BLUE,
          expectedGeneration: existingRt?.activeGeneration ?? 0,
          triggerSource: DeploymentReleaseSource.GITHUB_PUSH,
          triggeredByDeliveryId: intent.deliveryId,
          webhookIntentId: intent.id,
          reason: `GitHub push to ${intent.branch} (${intent.commitSha.slice(0, 7)})`,
          phase: 'QUEUED',
        },
      });

      await tx.webhookDeploymentIntent.update({
        where: { id: intent.id },
        data: {
          preparedDeploymentId: preparedId,
          deploymentRunId: runId,
          runtimeOperationId: opId,
        },
      });

      const jobPayload: DeploymentJobPayload = {
        deploymentRunId: runId,
        projectId: project.id,
        preparedDeploymentId: preparedId,
        target: intent.target,
      };
      await tx.deploymentOutbox.create({
        data: {
          deploymentRunId: runId,
          jobId: `run-${runId}`,
          jobName: DEPLOYMENT_VALIDATE_JOB_NAME,
          payload: jobPayload as unknown as Prisma.InputJsonValue,
          status: DeploymentOutboxStatus.PENDING,
        },
      });

      return jobPayload;
    });

    if (!created) {
      return { outcome: 'ignored_race' };
    }

    if (this.enqueueDeploymentValidation) {
      await this.enqueueDeploymentValidation({
        jobId: `run-${runId}`,
        jobName: DEPLOYMENT_VALIDATE_JOB_NAME,
        payload: created,
      }).catch(() => undefined);
    }

    await recordWorkerAudit(this.prisma, {
      actorUserId: project.ownerId,
      actorType: AuditActorType.GITHUB_WEBHOOK,
      actorLabel: 'github-push',
      projectId: intent.projectId,
      projectName: project.name,
      target: intent.target,
      action: 'GITHUB_PUSH_ACCEPTED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Queued automated ${intent.target} deployment for ${intent.branch} @ ${intent.commitSha.slice(0, 7)}.`,
      correlationId,
      metadata: {
        intentId: intent.id,
        runId,
        deliveryId: intent.deliveryId,
        commitSha: intent.commitSha.slice(0, 12),
        branch: intent.branch,
      },
    });

    return { outcome: 'queued_run', runId };
  }
}
