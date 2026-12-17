import * as crypto from 'node:crypto';
import {
  type AppFramework,
  formatStructuredLog,
  type PreparedConfigSnapshotDto,
  type PreparedVariableRefDto,
  redactSensitiveText,
  type RuntimeOperationJobPayload,
} from '@deployforge/contracts';
import {
  type ApplicationRuntime,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  type BuildArtifact,
  DeploymentEventLevel,
  DeploymentReleaseSource,
  DeploymentReleaseStatus,
  DeploymentRunStatus,
  DeployTarget,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  type PrismaClient,
  RollbackEligibility,
  RuntimeDesiredState,
  RuntimeHealthStatus,
  type RuntimeOperation,
  RuntimeOperationStatus,
  RuntimeOperationType,
  RuntimeSlot,
  AppRuntimeState,
  VulnerabilityPolicyOutcome,
} from '@deployforge/database';
import type { ArtifactRegistry } from './artifact-registry';
import type { WorkerConfig } from './config';
import { decryptSecretEnvelope } from './crypto';
import type { RoutingProvider, RuntimeProvider } from './runtime-provider';
import { recordWorkerAudit, upsertWorkerNotification } from './telemetry-collector';

const MAX_RUNTIME_LOGS_PER_RUNTIME = 2000;

export interface RuntimeOrchestratorOptions {
  prisma: PrismaClient;
  runtimeProvider: RuntimeProvider;
  routingProvider: RoutingProvider;
  artifactRegistry?: ArtifactRegistry;
  config: WorkerConfig;
  notifyRunEvent?: (runId: string, seq?: number) => Promise<void> | void;
  notifyRuntimeEvent?: (payload: {
    projectId: string;
    runtimeId: string;
    operationId?: string;
    seq?: number;
    logSeq?: number;
  }) => Promise<void> | void;
  notifyUserNotification?: (userId: string, notificationId: string) => Promise<void>;
  logger?: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

export class RuntimeOrchestrator {
  private readonly prisma: PrismaClient;
  private readonly runtimeProvider: RuntimeProvider;
  private readonly routingProvider: RoutingProvider;
  private readonly artifactRegistry?: ArtifactRegistry;
  private readonly config: WorkerConfig;
  private readonly notifyRunEvent?: (runId: string, seq?: number) => Promise<void> | void;
  private readonly notifyRuntimeEvent?: RuntimeOrchestratorOptions['notifyRuntimeEvent'];
  private readonly notifyUserNotification?: RuntimeOrchestratorOptions['notifyUserNotification'];
  private readonly logger: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };

  private readonly lastLogTimestampByContainer = new Map<string, string>();
  private readonly seenKeysByContainer = new Map<string, Set<string>>();
  private collectingLogs = false;
  private reconciling = false;

  constructor(options: RuntimeOrchestratorOptions) {
    this.prisma = options.prisma;
    this.runtimeProvider = options.runtimeProvider;
    this.routingProvider = options.routingProvider;
    this.artifactRegistry = options.artifactRegistry;
    this.config = options.config;
    this.notifyRunEvent = options.notifyRunEvent;
    this.notifyRuntimeEvent = options.notifyRuntimeEvent;
    this.notifyUserNotification = options.notifyUserNotification;
    this.logger = options.logger ?? {
      log: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
    };
  }

  private emitLog(params: {
    deploymentId: string;
    runId: string;
    projectId: string;
    stage: string;
    severity: 'INFO' | 'WARN' | 'ERROR';
    message: string;
    correlationId: string;
  }): void {
    const line = JSON.stringify(
      formatStructuredLog({
        deploymentId: params.deploymentId,
        runId: params.runId,
        projectId: params.projectId,
        attemptNumber: 1,
        stage: params.stage,
        severity: params.severity,
        message: params.message,
        correlationId: params.correlationId,
      }),
    );
    if (params.severity === 'ERROR') this.logger.error(line);
    else if (params.severity === 'WARN') this.logger.warn(line);
    else this.logger.log(line);
  }

  private async isRepoAuthorized(repoFullName: string): Promise<boolean> {
    const norm = repoFullName.trim().toLowerCase();
    if (this.config.allowedRepos.some((r) => r.toLowerCase() === norm)) {
      return true;
    }
    const dbEntry = await this.prisma.trustedRepository.findFirst({
      where: {
        repoFullName: { equals: repoFullName.trim(), mode: 'insensitive' },
        enabled: true,
      },
    });
    return Boolean(dbEntry);
  }

  private async loadRuntimeEnvForSnapshot(params: {
    projectId: string;
    target: DeployTarget;
    variableRefs: PreparedVariableRefDto[];
    framework: AppFramework;
  }): Promise<{
    envVars: Record<string, string>;
    secretValues: string[];
  }> {
    const envVars: Record<string, string> = {};
    const secretValues: string[] = [];

    // Static REACT_VITE images never receive runtime secret variables at container launch.
    if (params.framework === 'REACT_VITE') {
      return { envVars, secretValues };
    }

    for (const ref of params.variableRefs) {
      const revision = await this.prisma.projectVariableRevision.findUnique({
        where: {
          projectId_target_key_version: {
            projectId: params.projectId,
            target: params.target,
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
                projectId: params.projectId,
                target: params.target,
                key: ref.key,
              },
            },
          });
      const resolved =
        revision ??
        (currentVar && currentVar.version === ref.version ? currentVar : null);
      if (!resolved) continue;

      if (ref.isSecret && resolved.encryptedValue && this.config.encryptionKey) {
        const aad = `var:${params.projectId}:${params.target}:${ref.key}`;
        const plaintext = decryptSecretEnvelope(
          resolved.encryptedValue,
          aad,
          this.config.encryptionKey,
        );
        envVars[ref.key] = plaintext;
        if (plaintext.length >= 6) {
          secretValues.push(plaintext);
        }
      } else if (!ref.isSecret && resolved.plainValue !== null) {
        envVars[ref.key] = resolved.plainValue;
      }
    }

    return { envVars, secretValues };
  }

  private async loadSecretValuesOnly(projectId: string): Promise<string[]> {
    if (!this.config.encryptionKey) return [];
    const secretVars = await this.prisma.projectVariable.findMany({
      where: {
        projectId,
        target: DeployTarget.LOCAL,
        isSecret: true,
        encryptedValue: { not: null },
      },
      select: { key: true, encryptedValue: true },
    });
    const secrets: string[] = [];
    for (const item of secretVars) {
      if (!item.encryptedValue) continue;
      try {
        const aad = `var:${projectId}:${DeployTarget.LOCAL}:${item.key}`;
        const val = decryptSecretEnvelope(item.encryptedValue, aad, this.config.encryptionKey);
        if (val && val.length >= 6) {
          secrets.push(val);
        }
      } catch {
        // Ignore undecryptable variables during log filtering
      }
    }
    return secrets;
  }

  private async recordOpEvent(params: {
    runtimeId: string;
    runtimeOperationId: string;
    projectId: string;
    type: string;
    level: DeploymentEventLevel;
    status: RuntimeOperationStatus;
    phase: string;
    message: string;
    metadata?: Record<string, unknown>;
    extraSecrets?: readonly string[];
  }): Promise<void> {
    const safeMsg = redactSensitiveText(params.message, params.extraSecrets);
    const created = await this.prisma.runtimeOperationEvent.create({
      data: {
        runtimeId: params.runtimeId,
        runtimeOperationId: params.runtimeOperationId,
        type: params.type,
        level: params.level,
        status: params.status,
        phase: params.phase,
        message: safeMsg,
        metadata: (params.metadata as Prisma.InputJsonValue | undefined) ?? undefined,
      },
    });
    if (this.notifyRuntimeEvent) {
      await this.notifyRuntimeEvent({
        projectId: params.projectId,
        runtimeId: params.runtimeId,
        operationId: params.runtimeOperationId,
        seq: created.seq,
      });
    }
  }

  private async recordRunDeploymentEvent(params: {
    deploymentRunId: string;
    type: string;
    level: DeploymentEventLevel;
    status: DeploymentRunStatus;
    attemptNumber: number;
    message: string;
    metadata?: Record<string, unknown>;
    extraSecrets?: readonly string[];
  }): Promise<void> {
    const created = await this.prisma.deploymentEvent.create({
      data: {
        deploymentRunId: params.deploymentRunId,
        type: params.type,
        level: params.level,
        status: params.status,
        attemptNumber: params.attemptNumber,
        message: redactSensitiveText(params.message, params.extraSecrets),
        metadata: (params.metadata as Prisma.InputJsonValue | undefined) ?? undefined,
      },
    });
    if (this.notifyRunEvent) {
      await this.notifyRunEvent(params.deploymentRunId, created.seq);
    }
  }

  private async rollbackCandidateGeneration(
    runtime: ApplicationRuntime,
    _candidateGeneration: number,
  ): Promise<void> {
    if (runtime.activeGeneration > 0 && runtime.currentContainerName) {
      await this.runtimeProvider
        .removeRuntime(runtime.projectId, {
          keepGeneration: runtime.activeGeneration,
          keepContainerName: runtime.currentContainerName,
        })
        .catch(() => undefined);
    } else if (runtime.activeGeneration > 0) {
      await this.runtimeProvider
        .removeRuntime(runtime.projectId, { keepGeneration: runtime.activeGeneration })
        .catch(() => undefined);
    } else {
      await this.routingProvider.deactivateRoute(runtime.projectId).catch(() => undefined);
      await this.runtimeProvider.removeRuntime(runtime.projectId).catch(() => undefined);
    }
  }

  private pickCandidateSlot(activeSlot: RuntimeSlot | null | undefined): RuntimeSlot {
    return activeSlot === RuntimeSlot.BLUE ? RuntimeSlot.GREEN : RuntimeSlot.BLUE;
  }

  private releaseMarkerFor(projectId: string, generation: number): string {
    return `df-rel-${projectId.replace(/-/g, '').slice(0, 8)}-g${generation}`;
  }

  private parseGenerationFromContainerName(containerName: string | null | undefined): number | null {
    if (!containerName) return null;
    const match = /-g(\d+)$/.exec(containerName.trim());
    if (!match) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  private async launchVerifyAndRouteCandidate(params: {
    runtime: ApplicationRuntime;
    operation: RuntimeOperation;
    artifact: BuildArtifact;
    configSnapshot: PreparedConfigSnapshotDto;
    variableRefs: PreparedVariableRefDto[];
    deploymentRunId: string;
    preparedDeploymentId: string;
    repoFullName: string;
    branch: string;
    commitSha: string;
    configVersion: number;
    generation: number;
    buildAttemptNumber: number;
    sourceOverride?: DeploymentReleaseSource;
    parentReleaseIdOverride?: string | null;
  }): Promise<void> {
    const {
      runtime,
      operation,
      artifact,
      configSnapshot,
      variableRefs,
      deploymentRunId,
      preparedDeploymentId,
      repoFullName,
      branch,
      commitSha,
      configVersion,
      generation,
      buildAttemptNumber,
      sourceOverride,
      parentReleaseIdOverride,
    } = params;

    const releaseSource = sourceOverride ?? operation.triggerSource ?? DeploymentReleaseSource.MANUAL;
    const candidateSlot = operation.slot ?? this.pickCandidateSlot(runtime.activeSlot);
    const releaseMarker = this.releaseMarkerFor(runtime.projectId, generation);
    const opStartedAt = operation.startedAt?.getTime() ?? Date.now();
    let switchStarted = false;
    let routeSwitched = false;

    if (
      operation.expectedGeneration !== null &&
      operation.expectedGeneration !== undefined &&
      runtime.activeGeneration !== operation.expectedGeneration
    ) {
      throw new Error(
        `STALE_GENERATION: Active generation is now g${runtime.activeGeneration}, expected g${operation.expectedGeneration}.`,
      );
    }

    const internalPort =
      configSnapshot.framework === 'REACT_VITE'
        ? 8080
        : configSnapshot.containerPort || 3000;
    const healthCheckPath =
      configSnapshot.framework === 'REACT_VITE'
        ? '/'
        : configSnapshot.healthCheckPath || '/';

    const { envVars, secretValues } = await this.loadRuntimeEnvForSnapshot({
      projectId: runtime.projectId,
      target: DeployTarget.LOCAL,
      variableRefs,
      framework: configSnapshot.framework,
    });

    try {
      // Check cooperative cancellation before container start
      const opCheck1 = await this.prisma.runtimeOperation.findUnique({
        where: { id: operation.id },
        select: { cancelRequestedAt: true },
      });
      if (opCheck1?.cancelRequestedAt) {
        throw new Error('RUNTIME_OPERATION_CANCELLED');
      }

      // Phase: STARTING
      const hasPriorHealthy =
        runtime.activeGeneration > 0 && runtime.observedState === AppRuntimeState.RUNNING;

      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: { phase: 'STARTING', artifactId: artifact.id, slot: candidateSlot },
      });
      await this.prisma.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          candidateSlot,
          candidateGeneration: generation,
          ...(hasPriorHealthy ? {} : { observedState: AppRuntimeState.STARTING }),
        },
      });
      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'RUNTIME_STARTING',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'STARTING',
        message: `Starting isolated ${candidateSlot} slot candidate g${generation} from ${artifact.imageDigest.slice(0, 19)} on internal port ${internalPort}.`,
        extraSecrets: secretValues,
      });

      const started = await this.runtimeProvider.startRuntime({
        projectId: runtime.projectId,
        runtimeId: runtime.id,
        deploymentRunId,
        generation,
        slot: candidateSlot,
        releaseMarker,
        framework: configSnapshot.framework,
        imageRepository: artifact.imageRepository,
        imageDigest: artifact.imageDigest,
        expectedLocalImageId: artifact.localImageId,
        internalPort,
        routeHostname: runtime.routeHostname,
        envVars,
      });

      // Clear secret values from envVars object immediately after container launch
      for (const k of Object.keys(envVars)) {
        envVars[k] = '';
        delete envVars[k];
      }

      // Phase: HEALTH_CHECKING
      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: { phase: 'HEALTH_CHECKING' },
      });
      if (!hasPriorHealthy) {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: { observedState: AppRuntimeState.HEALTH_CHECKING },
        });
      }
      await this.prisma.deploymentRun.updateMany({
        where: {
          id: deploymentRunId,
          status: DeploymentRunStatus.STARTING,
        },
        data: { status: DeploymentRunStatus.HEALTH_CHECKING },
      });
      await this.recordRunDeploymentEvent({
        deploymentRunId,
        type: 'RUNTIME_HEALTH_CHECKING',
        level: DeploymentEventLevel.INFO,
        status: DeploymentRunStatus.HEALTH_CHECKING,
        attemptNumber: buildAttemptNumber,
        message: `Probing container ${started.containerName} at ${healthCheckPath} (port ${internalPort}).`,
        extraSecrets: secretValues,
      });
      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'RUNTIME_HEALTH_CHECKING',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'HEALTH_CHECKING',
        message: `Waiting for readiness check on ${healthCheckPath} (port ${internalPort}).`,
        extraSecrets: secretValues,
      });

      const probe = await this.runtimeProvider.probeDirect({
        projectId: runtime.projectId,
        generation,
        internalPort,
        healthCheckPath,
        timeoutMs: this.config.runtimeHealthTimeoutMs,
        consecutiveSuccesses: 2,
      });

      if (!probe.healthy) {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            lastHealthHttpStatus: probe.httpStatus,
            lastHealthCheckedAt: new Date(),
            lastHealthError: redactSensitiveText(
              probe.errorMessage || 'Health check failed.',
              secretValues,
            ),
          },
        });
        throw new Error(
          probe.errorMessage ||
            `Application readiness check failed on ${healthCheckPath} (HTTP ${probe.httpStatus ?? 'none'}).`,
        );
      }

      const opCheckPreSwitch = await this.prisma.runtimeOperation.findUnique({
        where: { id: operation.id },
        select: { cancelRequestedAt: true },
      });
      if (opCheckPreSwitch?.cancelRequestedAt) {
        throw new Error('RUNTIME_OPERATION_CANCELLED');
      }

      const freshRuntime = await this.prisma.applicationRuntime.findUniqueOrThrow({
        where: { id: runtime.id },
      });
      if (freshRuntime.activeGeneration !== runtime.activeGeneration) {
        throw new Error(
          `STALE_GENERATION: Active generation changed from g${runtime.activeGeneration} to g${freshRuntime.activeGeneration} during rollout.`,
        );
      }
      if (releaseSource === DeploymentReleaseSource.GITHUB_PUSH) {
        const activeRule = await this.prisma.projectAutomationRule.findUnique({
          where: { projectId_target: { projectId: runtime.projectId, target: DeployTarget.LOCAL } },
        });
        if (!activeRule || !activeRule.enabled || activeRule.paused || activeRule.branch !== branch) {
          throw new Error(
            'AUTOMATION_PAUSED_OR_CHANGED: Push automation was paused or changed before traffic switch; leaving current release intact.',
          );
        }
      }

      // Phase: SWITCHING_TRAFFIC (ROUTING)
      switchStarted = true;
      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: { phase: 'ROUTING' },
      });
      await this.prisma.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          routeObservationStatus: 'SWITCHING',
          ...(hasPriorHealthy ? {} : { observedState: AppRuntimeState.ROUTING }),
        },
      });
      await this.prisma.deploymentRun.updateMany({
        where: {
          id: deploymentRunId,
          status: DeploymentRunStatus.HEALTH_CHECKING,
        },
        data: { status: DeploymentRunStatus.ROUTING },
      });
      await this.recordRunDeploymentEvent({
        deploymentRunId,
        type: 'RUNTIME_ROUTING',
        level: DeploymentEventLevel.INFO,
        status: DeploymentRunStatus.ROUTING,
        attemptNumber: buildAttemptNumber,
        message: `Switching Nginx gateway traffic to ${candidateSlot} slot g${generation} (${runtime.applicationUrl}).`,
      });
      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'RUNTIME_ROUTING',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'ROUTING',
        message: `Validating Nginx config and switching traffic to ${candidateSlot} slot g${generation} (marker ${releaseMarker}).`,
      });

      const routeRes = await this.routingProvider.activateRoute({
        projectId: runtime.projectId,
        generation,
        slot: candidateSlot,
        releaseMarker,
        internalPort,
        healthCheckPath,
        routeHostname: runtime.routeHostname,
      });
      routeSwitched = true;

      // Phase: STABILIZING
      const stabilizeProbes = this.config.runtimeStabilizeProbes ?? 3;
      const stabilizeIntervalMs = this.config.runtimeStabilizeIntervalMs ?? 350;
      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: { phase: 'STABILIZING' },
      });
      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'RUNTIME_STABILIZING',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'STABILIZING',
        message: `Verifying live routed release marker ${releaseMarker} through Nginx across ${stabilizeProbes} consecutive probes.`,
      });

      let passedProbes = 0;
      let failedProbes = 0;
      let lastStabError: string | null = null;
      let lastStabHttpStatus: number | null = routeRes.httpStatus;

      for (let i = 0; i < stabilizeProbes; i += 1) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, stabilizeIntervalMs));
        }
        const routedProbe = this.routingProvider.probeRouted
          ? await this.routingProvider.probeRouted({
              projectId: runtime.projectId,
              routeHostname: runtime.routeHostname,
              healthCheckPath,
              expectedReleaseMarker: releaseMarker,
            })
          : {
              ok: routeRes.activated,
              httpStatus: routeRes.httpStatus,
              observedMarker: releaseMarker,
              managedBy: 'local-nginx',
              errorMessage: null,
            };
        if (routedProbe.ok) {
          passedProbes += 1;
          lastStabHttpStatus = routedProbe.httpStatus;
        } else {
          failedProbes += 1;
          lastStabError = routedProbe.errorMessage || `Routed probe failed (HTTP ${routedProbe.httpStatus ?? 'none'}).`;
        }
      }

      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          stabilizationPassed: passedProbes,
          stabilizationFailed: failedProbes,
        },
      });

      if (failedProbes > 0) {
        const failReason = lastStabError || 'Candidate failed post-switch stabilization verification.';
        const recoveryResult = await this.handlePostSwitchStabilizationFailure({
          runtime,
          failedOperation: operation,
          failedArtifact: artifact,
          failedSnapshot: configSnapshot,
          failedVariableRefs: variableRefs,
          failedDeploymentRunId: deploymentRunId,
          failedPreparedDeploymentId: preparedDeploymentId,
          repoFullName,
          branch,
          commitSha,
          configVersion,
          failedGeneration: generation,
          failedSlot: candidateSlot,
          failedReleaseMarker: releaseMarker,
          failedContainerName: started.containerName,
          internalPort,
          healthCheckPath,
          reason: failReason,
          releaseSource,
          parentReleaseId: parentReleaseIdOverride ?? runtime.servingReleaseId ?? null,
          lastHttpStatus: lastStabHttpStatus,
          durationMs: Date.now() - opStartedAt,
        });

        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'POST_SWITCH_STABILIZATION_FAILED',
          level: DeploymentEventLevel.ERROR,
          status: RuntimeOperationStatus.FAILED,
          phase: 'FAILED',
          message: recoveryResult.recovered
            ? `Candidate g${generation} failed stabilization after switch (${failReason}); automatically restored previous healthy release g${recoveryResult.restoredGeneration}.`
            : `Candidate g${generation} failed stabilization (${failReason}); automatic restoration unavailable (${recoveryResult.recoveryError}).`,
        });

        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: {
            status: RuntimeOperationStatus.FAILED,
            phase: 'FAILED',
            failureCode: 'POST_SWITCH_STABILIZATION_FAILED',
            failureMessage: failReason,
            recoveredByOperationId: recoveryResult.recoveryOperationId,
            finishedAt: new Date(),
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        await this.prisma.deploymentRun.updateMany({
          where: { id: deploymentRunId },
          data: {
            status: DeploymentRunStatus.FAILED,
            failureCode: 'POST_SWITCH_STABILIZATION_FAILED',
            failureMessage: recoveryResult.recovered
              ? `${failReason} Automatically restored previous healthy release.`
              : failReason,
            finishedAt: new Date(),
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (this.notifyRunEvent) await this.notifyRunEvent(deploymentRunId);
        if (this.notifyRuntimeEvent) {
          await this.notifyRuntimeEvent({
            projectId: runtime.projectId,
            runtimeId: runtime.id,
            operationId: operation.id,
          });
        }
        return;
      }

      // Gracefully drain and remove older containers ONLY after candidate passed stabilization
      await this.runtimeProvider
        .removeRuntime(runtime.projectId, {
          keepGeneration: generation,
          keepContainerName: started.containerName,
        })
        .catch(() => undefined);

      const now = new Date();
      const durationMs = Math.max(0, now.getTime() - opStartedAt);
      const releaseId = crypto.randomUUID();
      await this.prisma.$transaction(async (tx) => {
        if (runtime.servingReleaseId) {
          await tx.deploymentRelease.updateMany({
            where: {
              id: runtime.servingReleaseId,
              status: DeploymentReleaseStatus.ACTIVE,
            },
            data: {
              status: DeploymentReleaseStatus.RETAINED,
              supersededAt: now,
            },
          });
        } else {
          await tx.deploymentRelease.updateMany({
            where: {
              projectId: runtime.projectId,
              target: DeployTarget.LOCAL,
              status: DeploymentReleaseStatus.ACTIVE,
            },
            data: {
              status: DeploymentReleaseStatus.RETAINED,
              supersededAt: now,
            },
          });
        }

        await tx.deploymentRelease.create({
          data: {
            id: releaseId,
            projectId: runtime.projectId,
            target: DeployTarget.LOCAL,
            source: releaseSource,
            status: DeploymentReleaseStatus.ACTIVE,
            rollbackEligibility: RollbackEligibility.ELIGIBLE,
            slot: candidateSlot,
            generation,
            releaseMarker,
            preparedDeploymentId,
            deploymentRunId,
            artifactId: artifact.id,
            runtimeOperationId: operation.id,
            repoFullName,
            branch,
            commitSha,
            framework: configSnapshot.framework,
            configVersion,
            configSnapshot: configSnapshot as unknown as Prisma.InputJsonValue,
            variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
            imageRepository: artifact.imageRepository,
            imageDigest: artifact.imageDigest,
            imageReference: artifact.imageReference,
            containerName: started.containerName,
            internalPort,
            healthCheckPath,
            smokeVerified: artifact.smokeTestStatus === 'PASSED',
            scanVerified: true,
            parentReleaseId: parentReleaseIdOverride ?? runtime.servingReleaseId ?? null,
            triggerDeliveryId: operation.triggeredByDeliveryId ?? null,
            webhookIntentId: operation.webhookIntentId ?? null,
            lastHealthHttpStatus: lastStabHttpStatus ?? routeRes.httpStatus,
            lastHealthCheckedAt: now,
            activatedAt: now,
            durationMs,
            createdByUserId: operation.requestedByUserId,
          },
        });

        await tx.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            desiredState: RuntimeDesiredState.RUNNING,
            observedState: AppRuntimeState.RUNNING,
            activeSlot: candidateSlot,
            servingReleaseId: releaseId,
            previousHealthyReleaseId:
              runtime.servingReleaseId && runtime.servingReleaseId !== releaseId
                ? runtime.servingReleaseId
                : runtime.previousHealthyReleaseId,
            candidateSlot: null,
            candidateGeneration: null,
            routeGeneration: generation,
            routeVerifiedAt: now,
            routeObservationStatus: 'VERIFIED',
            autoRecoveryCount:
              releaseSource === DeploymentReleaseSource.ROLLBACK ||
              releaseSource === DeploymentReleaseSource.MANUAL ||
              releaseSource === DeploymentReleaseSource.GITHUB_PUSH
                ? 0
                : runtime.autoRecoveryCount,
            lastAttemptOutcome: 'PROMOTED',
            activeDeploymentRunId: deploymentRunId,
            activeArtifactId: artifact.id,
            activePreparedDeploymentId: preparedDeploymentId,
            activeRepoFullName: repoFullName,
            activeBranch: branch,
            activeCommitSha: commitSha,
            activeFramework: configSnapshot.framework,
            activeImageDigest: artifact.imageDigest,
            activeImageReference: artifact.imageReference,
            activeConfigVersion: configVersion,
            activeGeneration: generation,
            nextGeneration: Math.max(runtime.nextGeneration, generation),
            currentContainerId: started.containerId,
            currentContainerName: started.containerName,
            currentNetworkName: started.networkName,
            internalPort,
            healthCheckPath,
            healthStatus: RuntimeHealthStatus.HEALTHY,
            lastHealthHttpStatus: lastStabHttpStatus ?? routeRes.httpStatus,
            lastHealthCheckedAt: now,
            lastHealthError: null,
            lastDeployedAt: now,
            stoppedAt: null,
            removedAt: null,
            lastErrorCode: null,
            lastErrorMessage: null,
          },
        });

        if (operation.webhookIntentId) {
          await tx.webhookDeploymentIntent.updateMany({
            where: { id: operation.webhookIntentId },
            data: { status: 'SUCCEEDED', releaseId },
          });
        }

        await tx.runtimeOperation.update({
          where: { id: operation.id },
          data: {
            status: RuntimeOperationStatus.SUCCEEDED,
            phase: 'RUNNING',
            targetReleaseId: releaseId,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });

        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            type: 'RUNTIME_RUNNING',
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.SUCCEEDED,
            phase: 'RUNNING',
            message: `Slot ${candidateSlot} g${generation} verified and serving at ${runtime.applicationUrl} (marker ${releaseMarker}, HTTP ${lastStabHttpStatus ?? routeRes.httpStatus}).`,
            metadata: {
              releaseId,
              slot: candidateSlot,
              releaseMarker,
              containerName: started.containerName,
              imageDigest: artifact.imageDigest,
              httpStatus: lastStabHttpStatus ?? routeRes.httpStatus,
            },
          },
        });

        await tx.deploymentRun.updateMany({
          where: {
            id: deploymentRunId,
            status: DeploymentRunStatus.ROUTING,
          },
          data: {
            status: DeploymentRunStatus.RUNNING,
            runningAt: now,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
            failureCode: null,
            failureMessage: null,
            failureRetryable: null,
          },
        });

        await tx.deploymentEvent.create({
          data: {
            deploymentRunId,
            type: 'RUN_RUNNING',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.RUNNING,
            attemptNumber: buildAttemptNumber,
            message: `Local deployment succeeded on ${candidateSlot} slot g${generation}. Verified at ${runtime.applicationUrl}.`,
            metadata: {
              applicationUrl: runtime.applicationUrl,
              imageDigest: artifact.imageDigest,
              releaseId,
              releaseMarker,
              slot: candidateSlot,
              generation,
            },
          },
        });
      });

      this.emitLog({
        deploymentId: preparedDeploymentId,
        runId: deploymentRunId,
        projectId: runtime.projectId,
        stage: 'RUNNING',
        severity: 'INFO',
        message: `Local runtime candidate g${generation} verified and routed at ${runtime.applicationUrl}.`,
        correlationId: operation.correlationId,
      });

      if (this.notifyRunEvent) await this.notifyRunEvent(deploymentRunId);
      if (this.notifyRuntimeEvent) {
        await this.notifyRuntimeEvent({
          projectId: runtime.projectId,
          runtimeId: runtime.id,
          operationId: operation.id,
        });
      }

      const ownerProject = await this.prisma.project
        .findUnique({ where: { id: runtime.projectId }, select: { ownerId: true, name: true } })
        .catch(() => null);
      if (ownerProject) {
        await recordWorkerAudit(this.prisma, {
          actorUserId: operation.requestedByUserId,
          actorType:
            releaseSource === DeploymentReleaseSource.GITHUB_PUSH
              ? AuditActorType.GITHUB_WEBHOOK
              : AuditActorType.USER,
          actorLabel:
            releaseSource === DeploymentReleaseSource.GITHUB_PUSH ? 'github-push' : 'developer',
          projectId: runtime.projectId,
          projectName: ownerProject.name,
          target: DeployTarget.LOCAL,
          action:
            operation.type === RuntimeOperationType.ROLLBACK
              ? 'ROLLBACK_SUCCEEDED'
              : 'TRAFFIC_SWITCHED',
          decision: AuditDecision.ALLOW,
          outcome: AuditOutcome.SUCCEEDED,
          summary: `Promoted ${commitSha.slice(0, 7)} onto ${candidateSlot} g${generation} (${releaseMarker}).`,
          correlationId: operation.correlationId,
          metadata: { generation, slot: candidateSlot, releaseMarker, source: releaseSource },
        });
        if (operation.type === RuntimeOperationType.ROLLBACK) {
          await upsertWorkerNotification(this.prisma, {
            userId: ownerProject.ownerId,
            projectId: runtime.projectId,
            deploymentRunId,
            runtimeOperationId: operation.id,
            severity: NotificationSeverity.INFO,
            category: NotificationCategory.ROLLBACK_RESTORED,
            title: `${ownerProject.name} rolled back to ${commitSha.slice(0, 7)}`,
            message: `Restored retained release ${commitSha.slice(0, 7)} on ${candidateSlot} g${generation} without rebuilding.`,
            linkPath: `/projects/${runtime.projectId}?tab=monitoring`,
            dedupeKey: `rollback-restored:${operation.id}`,
          }, this.notifyUserNotification);
        }
      }
    } catch (err) {
      await this.rollbackCandidateGeneration(runtime, generation);
      const isCancelled = err instanceof Error && err.message === 'RUNTIME_OPERATION_CANCELLED';
      const safeMsg = redactSensitiveText(
        isCancelled
          ? 'Local runtime deployment cancelled by user request.'
          : err instanceof Error
            ? err.message
            : 'Local runtime startup or routing failed.',
        secretValues,
      );
      const now = new Date();
      const hasPriorHealthy =
        runtime.activeGeneration > 0 && runtime.observedState === AppRuntimeState.RUNNING;

      if (!isCancelled) {
        const failedReleaseStatus = routeSwitched
          ? DeploymentReleaseStatus.FAILED_AFTER_SWITCH
          : DeploymentReleaseStatus.FAILED_BEFORE_SWITCH;
        await this.prisma.deploymentRelease
          .upsert({
            where: {
              projectId_target_generation: {
                projectId: runtime.projectId,
                target: DeployTarget.LOCAL,
                generation,
              },
            },
            create: {
              projectId: runtime.projectId,
              target: DeployTarget.LOCAL,
              source: releaseSource,
              status: failedReleaseStatus,
              rollbackEligibility: RollbackEligibility.INCOMPATIBLE,
              slot: candidateSlot,
              generation,
              releaseMarker,
              preparedDeploymentId,
              deploymentRunId,
              artifactId: artifact.id,
              runtimeOperationId: operation.id,
              repoFullName,
              branch,
              commitSha,
              framework: configSnapshot.framework,
              configVersion,
              configSnapshot: configSnapshot as unknown as Prisma.InputJsonValue,
              variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
              imageRepository: artifact.imageRepository,
              imageDigest: artifact.imageDigest,
              imageReference: artifact.imageReference,
              internalPort,
              healthCheckPath,
              parentReleaseId: parentReleaseIdOverride ?? runtime.servingReleaseId ?? null,
              triggerDeliveryId: operation.triggeredByDeliveryId ?? null,
              webhookIntentId: operation.webhookIntentId ?? null,
              failureClassification: switchStarted ? 'SWITCH_FAILED' : 'PRE_SWITCH_HEALTH_FAILED',
              failureReason: safeMsg,
              durationMs: Math.max(0, now.getTime() - opStartedAt),
              createdByUserId: operation.requestedByUserId,
            },
            update: {
              status: failedReleaseStatus,
              failureReason: safeMsg,
            },
          })
          .catch(() => undefined);
      }

      if (operation.webhookIntentId) {
        await this.prisma.webhookDeploymentIntent
          .updateMany({
            where: { id: operation.webhookIntentId },
            data: { status: isCancelled ? 'CANCELLED' : 'FAILED', reason: safeMsg.slice(0, 300) },
          })
          .catch(() => undefined);
      }

      if (deploymentRunId) {
        await this.prisma.deploymentRun
          .updateMany({
            where: {
              id: deploymentRunId,
              status: {
                in: [
                  DeploymentRunStatus.STARTING,
                  DeploymentRunStatus.HEALTH_CHECKING,
                  DeploymentRunStatus.ROUTING,
                ],
              },
            },
            data: {
              status: isCancelled ? DeploymentRunStatus.CANCELLED : DeploymentRunStatus.FAILED,
              failureCode: isCancelled ? 'CANCELLED' : 'LOCAL_RUNTIME_DEPLOY_FAILED',
              failureMessage: safeMsg,
              finishedAt: now,
              ...(isCancelled ? { cancelledAt: now } : {}),
              claimToken: null,
              leaseExpiresAt: null,
            },
          })
          .catch(() => undefined);
      }

      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: isCancelled
            ? RuntimeOperationStatus.CANCELLED
            : RuntimeOperationStatus.FAILED,
          phase: isCancelled ? 'CANCELLED' : 'FAILED',
          failureCode: isCancelled
            ? 'CANCELLED'
            : safeMsg.startsWith('STALE_GENERATION')
              ? 'STALE_GENERATION'
              : 'LOCAL_RUNTIME_DEPLOY_FAILED',
          failureMessage: safeMsg,
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: isCancelled ? 'OPERATION_CANCELLED' : 'RUNTIME_FAILED',
        level: DeploymentEventLevel.ERROR,
        status: isCancelled
          ? RuntimeOperationStatus.CANCELLED
          : RuntimeOperationStatus.FAILED,
        phase: isCancelled ? 'CANCELLED' : 'FAILED',
        message:
          hasPriorHealthy && !isCancelled
            ? `Deployment failed before switch (${safeMsg}). Previous release g${runtime.activeGeneration} remains serving.`
            : safeMsg,
        extraSecrets: secretValues,
      });

      if (!hasPriorHealthy && !isCancelled) {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            observedState: AppRuntimeState.FAILED,
            healthStatus: RuntimeHealthStatus.UNHEALTHY,
            candidateSlot: null,
            candidateGeneration: null,
            lastAttemptOutcome: 'FAILED_BEFORE_SWITCH',
            lastErrorCode: 'LOCAL_RUNTIME_DEPLOY_FAILED',
            lastErrorMessage: safeMsg,
          },
        });
      } else if (hasPriorHealthy) {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            candidateSlot: null,
            candidateGeneration: null,
            routeObservationStatus: 'VERIFIED',
            lastAttemptOutcome: 'FAILED_BEFORE_SWITCH',
            lastErrorCode: 'REDEPLOY_CANDIDATE_FAILED',
            lastErrorMessage: `Candidate g${generation} failed before traffic switch (${safeMsg}); previous healthy generation g${runtime.activeGeneration} remains serving.`,
          },
        });
      }

      if (!isCancelled) {
        const ownerProject = await this.prisma.project
          .findUnique({ where: { id: runtime.projectId }, select: { ownerId: true, name: true } })
          .catch(() => null);
        if (ownerProject) {
          const isRollback = operation.type === RuntimeOperationType.ROLLBACK;
          await recordWorkerAudit(this.prisma, {
            actorUserId: operation.requestedByUserId,
            actorType: AuditActorType.SYSTEM,
            actorLabel: 'worker',
            projectId: runtime.projectId,
            projectName: ownerProject.name,
            target: DeployTarget.LOCAL,
            action: isRollback ? 'ROLLBACK_FAILED' : 'RELEASE_FAILED_BEFORE_SWITCH',
            decision: AuditDecision.SYSTEM,
            outcome: AuditOutcome.FAILED,
            reasonCode: safeMsg.startsWith('STALE_GENERATION') ? 'STALE_GENERATION' : 'RUNTIME_FAILED',
            summary: hasPriorHealthy
              ? `Candidate g${generation} failed before traffic switch; active generation g${runtime.activeGeneration} stays serving.`
              : `Deployment g${generation} failed: ${safeMsg}`,
            correlationId: operation.correlationId,
            metadata: { generation, hasPriorHealthy, deploymentRunId },
            extraSecrets: secretValues,
          });
          await upsertWorkerNotification(this.prisma, {
            userId: ownerProject.ownerId,
            projectId: runtime.projectId,
            deploymentRunId,
            runtimeOperationId: operation.id,
            severity: isRollback || !hasPriorHealthy ? NotificationSeverity.CRITICAL : NotificationSeverity.WARNING,
            category: isRollback ? NotificationCategory.ROLLBACK_FAILED : NotificationCategory.DEPLOYMENT_FAILED,
            title: isRollback
              ? `${ownerProject.name} rollback failed`
              : hasPriorHealthy
                ? `${ownerProject.name} release ${commitSha.slice(0, 7)} failed before switch`
                : `${ownerProject.name} deployment failed`,
            message: hasPriorHealthy
              ? `Candidate g${generation} (${commitSha.slice(0, 7)}) failed before taking traffic (${safeMsg}). Previous healthy release stays serving.`
              : safeMsg,
            linkPath: deploymentRunId
              ? `/projects/${runtime.projectId}/runs/${deploymentRunId}`
              : `/projects/${runtime.projectId}?tab=builds`,
            dedupeKey: `op-failed:${operation.id}`,
            extraSecrets: secretValues,
          }, this.notifyUserNotification);
        }
      }

      throw err;
    } finally {
      secretValues.fill('');
    }
  }

  private async handlePostSwitchStabilizationFailure(params: {
    runtime: ApplicationRuntime;
    failedOperation: RuntimeOperation;
    failedArtifact: BuildArtifact;
    failedSnapshot: PreparedConfigSnapshotDto;
    failedVariableRefs: PreparedVariableRefDto[];
    failedDeploymentRunId: string;
    failedPreparedDeploymentId: string;
    repoFullName: string;
    branch: string;
    commitSha: string;
    configVersion: number;
    failedGeneration: number;
    failedSlot: RuntimeSlot;
    failedReleaseMarker: string;
    failedContainerName: string;
    internalPort: number;
    healthCheckPath: string;
    reason: string;
    releaseSource: DeploymentReleaseSource;
    parentReleaseId: string | null;
    lastHttpStatus: number | null;
    durationMs: number;
  }): Promise<{
    recovered: boolean;
    recoveryOperationId: string | null;
    restoredGeneration: number | null;
    recoveryError: string | null;
  }> {
    const {
      runtime,
      failedOperation,
      failedArtifact,
      failedSnapshot,
      failedVariableRefs,
      failedDeploymentRunId,
      failedPreparedDeploymentId,
      repoFullName,
      branch,
      commitSha,
      configVersion,
      failedGeneration,
      failedSlot,
      failedReleaseMarker,
      internalPort,
      healthCheckPath,
      reason,
      releaseSource,
      parentReleaseId,
      lastHttpStatus,
      durationMs,
    } = params;

    const now = new Date();
    const failedReleaseId = crypto.randomUUID();
    await this.prisma.deploymentRelease.create({
      data: {
        id: failedReleaseId,
        projectId: runtime.projectId,
        target: DeployTarget.LOCAL,
        source: releaseSource,
        status: DeploymentReleaseStatus.FAILED_AFTER_SWITCH,
        rollbackEligibility: RollbackEligibility.INCOMPATIBLE,
        slot: failedSlot,
        generation: failedGeneration,
        releaseMarker: failedReleaseMarker,
        preparedDeploymentId: failedPreparedDeploymentId,
        deploymentRunId: failedDeploymentRunId,
        artifactId: failedArtifact.id,
        runtimeOperationId: failedOperation.id,
        repoFullName,
        branch,
        commitSha,
        framework: failedSnapshot.framework,
        configVersion,
        configSnapshot: failedSnapshot as unknown as Prisma.InputJsonValue,
        variableRefs: failedVariableRefs as unknown as Prisma.InputJsonValue,
        imageRepository: failedArtifact.imageRepository,
        imageDigest: failedArtifact.imageDigest,
        imageReference: failedArtifact.imageReference,
        containerName: params.failedContainerName,
        internalPort,
        healthCheckPath,
        parentReleaseId,
        triggerDeliveryId: failedOperation.triggeredByDeliveryId ?? null,
        webhookIntentId: failedOperation.webhookIntentId ?? null,
        failureClassification: 'POST_SWITCH_STABILIZATION_FAILED',
        failureReason: reason,
        lastHealthHttpStatus: lastHttpStatus,
        lastHealthCheckedAt: now,
        durationMs,
        createdByUserId: failedOperation.requestedByUserId,
      },
    });

    if (failedOperation.webhookIntentId) {
      await this.prisma.webhookDeploymentIntent.updateMany({
        where: { id: failedOperation.webhookIntentId },
        data: { status: 'FAILED', reason: reason.slice(0, 300), releaseId: failedReleaseId },
      });
    }

    await this.prisma.projectAutomationRule
      .updateMany({
        where: { projectId: runtime.projectId, target: DeployTarget.LOCAL, enabled: true },
        data: {
          paused: true,
          pausedAt: now,
          pauseReason: `Paused automatically after generation g${failedGeneration} failed stabilization (${reason.slice(0, 180)}).`,
        },
      })
      .catch(() => undefined);

    const priorRelease = parentReleaseId
      ? await this.prisma.deploymentRelease.findUnique({ where: { id: parentReleaseId } })
      : await this.prisma.deploymentRelease.findFirst({
          where: {
            projectId: runtime.projectId,
            target: DeployTarget.LOCAL,
            status: { in: [DeploymentReleaseStatus.ACTIVE, DeploymentReleaseStatus.RETAINED] },
            generation: { lt: failedGeneration },
          },
          orderBy: { generation: 'desc' },
        });

    const canRecover =
      failedOperation.type !== RuntimeOperationType.AUTO_RECOVER &&
      runtime.autoRecoveryCount < 3 &&
      runtime.activeGeneration > 0 &&
      Boolean(priorRelease);

    const recoveryBlockedReason = !priorRelease
      ? 'No previous healthy release exists.'
      : 'Automatic recovery cap reached; manual intervention required.';

    if (!canRecover || !priorRelease) {
      await this.routingProvider.deactivateRoute(runtime.projectId).catch(() => undefined);
      await this.rollbackCandidateGeneration(runtime, failedGeneration);
      await this.prisma.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          observedState: AppRuntimeState.UNHEALTHY,
          healthStatus: RuntimeHealthStatus.UNHEALTHY,
          candidateSlot: null,
          candidateGeneration: null,
          routeObservationStatus: 'DEGRADED',
          lastAttemptOutcome: 'FAILED_RECOVERY',
          lastErrorCode: 'POST_SWITCH_STABILIZATION_FAILED',
          lastErrorMessage: reason,
        },
      });
      const ownerProject = await this.prisma.project
        .findUnique({ where: { id: runtime.projectId }, select: { ownerId: true, name: true } })
        .catch(() => null);
      if (ownerProject) {
        await recordWorkerAudit(this.prisma, {
          actorUserId: failedOperation.requestedByUserId,
          actorType: AuditActorType.SYSTEM,
          actorLabel: 'worker',
          projectId: runtime.projectId,
          projectName: ownerProject.name,
          target: DeployTarget.LOCAL,
          action: 'AUTO_RECOVERY_FAILED',
          decision: AuditDecision.SYSTEM,
          outcome: AuditOutcome.FAILED,
          reasonCode: 'AUTO_RECOVERY_UNAVAILABLE',
          summary: `Candidate g${failedGeneration} failed stabilization and automatic rollback was blocked: ${recoveryBlockedReason}`,
          correlationId: failedOperation.correlationId,
          metadata: { failedGeneration, reason, recoveryBlockedReason },
        });
        await upsertWorkerNotification(this.prisma, {
          userId: ownerProject.ownerId,
          projectId: runtime.projectId,
          deploymentRunId: failedOperation.deploymentRunId,
          runtimeOperationId: failedOperation.id,
          severity: NotificationSeverity.CRITICAL,
          category: NotificationCategory.ROLLBACK_FAILED,
          title: `${ownerProject.name} automatic recovery unavailable`,
          message: `Release g${failedGeneration} failed stabilization after switch; automatic rollback did not run (${recoveryBlockedReason}).`,
          linkPath: `/projects/${runtime.projectId}?tab=monitoring`,
          dedupeKey: `auto-recover-unavailable:${failedOperation.id}`,
        }, this.notifyUserNotification);
      }
      return {
        recovered: false,
        recoveryOperationId: null,
        restoredGeneration: null,
        recoveryError: recoveryBlockedReason,
      };
    }

    const recoveryGen = failedGeneration + 1;
    const recoveryMarker = this.releaseMarkerFor(runtime.projectId, recoveryGen);
    const recoverySlot = priorRelease.slot ?? RuntimeSlot.BLUE;
    const recoveryOpId = crypto.randomUUID();

    // Finalize the failed operation BEFORE creating the active recovery operation so the
    // single-active-operation-per-project-target partial unique index stays strictly satisfied.
    await this.prisma.runtimeOperation.update({
      where: { id: failedOperation.id },
      data: {
        status: RuntimeOperationStatus.FAILED,
        phase: 'FAILED',
        failureCode: 'POST_SWITCH_STABILIZATION_FAILED',
        failureMessage: reason,
        recoveredByOperationId: recoveryOpId,
        finishedAt: now,
        claimToken: null,
        leaseExpiresAt: null,
      },
    });

    await this.prisma.runtimeOperation.create({
      data: {
        id: recoveryOpId,
        runtimeId: runtime.id,
        projectId: runtime.projectId,
        requestedByUserId: failedOperation.requestedByUserId,
        target: DeployTarget.LOCAL,
        type: RuntimeOperationType.AUTO_RECOVER,
        status: RuntimeOperationStatus.IN_PROGRESS,
        idempotencyKey: `auto-recover:${failedOperation.id}:${recoveryGen}`,
        correlationId: failedOperation.correlationId,
        preparedDeploymentId: priorRelease.preparedDeploymentId,
        deploymentRunId: priorRelease.deploymentRunId,
        artifactId: priorRelease.artifactId,
        targetGeneration: recoveryGen,
        slot: recoverySlot,
        expectedGeneration: failedGeneration,
        sourceReleaseId: failedReleaseId,
        targetReleaseId: priorRelease.id,
        reason: `Automatic recovery from g${failedGeneration} stabilization failure (${reason.slice(0, 180)})`,
        triggerSource: DeploymentReleaseSource.AUTO_RECOVERY,
        phase: 'RECOVERING',
        startedAt: now,
      },
    });

    await this.prisma.applicationRuntime.update({
      where: { id: runtime.id },
      data: {
        observedState: AppRuntimeState.RECOVERING,
        nextGeneration: recoveryGen,
      },
    });

    await this.recordOpEvent({
      runtimeId: runtime.id,
      runtimeOperationId: recoveryOpId,
      projectId: runtime.projectId,
      type: 'AUTO_RECOVERY_STARTED',
      level: DeploymentEventLevel.WARN,
      status: RuntimeOperationStatus.IN_PROGRESS,
      phase: 'RECOVERING',
      message: `Candidate g${failedGeneration} failed stabilization. Verifying prior release g${priorRelease.generation} (${priorRelease.commitSha.slice(0, 7)}) and restoring route on g${recoveryGen}.`,
    });

    try {
      const priorContainerName =
        priorRelease.containerName || runtime.currentContainerName || undefined;
      const priorInspect = await this.runtimeProvider.inspectRuntime(
        runtime.projectId,
        priorRelease.generation,
        priorContainerName,
      );
      if (!priorInspect.exists || !priorInspect.running) {
        throw new Error(`Previous release container (${priorContainerName || `g${priorRelease.generation}`}) is not running.`);
      }

      const priorProbe = await this.runtimeProvider.probeDirect({
        projectId: runtime.projectId,
        generation: priorRelease.generation,
        containerName: priorInspect.containerName,
        internalPort: priorRelease.internalPort,
        healthCheckPath: priorRelease.healthCheckPath,
        timeoutMs: 6000,
        consecutiveSuccesses: 1,
      });
      if (!priorProbe.healthy) {
        throw new Error(priorProbe.errorMessage || 'Previous healthy container failed pre-recovery health check.');
      }

      const switchBack = await this.routingProvider.activateRoute({
        projectId: runtime.projectId,
        generation: recoveryGen,
        upstreamGeneration: priorRelease.generation,
        slot: recoverySlot,
        releaseMarker: recoveryMarker,
        internalPort: priorRelease.internalPort,
        healthCheckPath: priorRelease.healthCheckPath,
        routeHostname: runtime.routeHostname,
      });

      const verifyRestore = this.routingProvider.probeRouted
        ? await this.routingProvider.probeRouted({
            projectId: runtime.projectId,
            routeHostname: runtime.routeHostname,
            healthCheckPath: priorRelease.healthCheckPath,
            expectedReleaseMarker: recoveryMarker,
          })
        : {
            ok: switchBack.activated,
            httpStatus: switchBack.httpStatus,
            observedMarker: recoveryMarker,
            managedBy: 'local-nginx',
            errorMessage: null,
          };
      if (!verifyRestore.ok) {
        throw new Error(verifyRestore.errorMessage || 'Routed verification failed after restoring previous release.');
      }

      await this.runtimeProvider
        .removeRuntime(runtime.projectId, {
          keepGeneration: priorRelease.generation,
          keepContainerName: priorInspect.containerName,
        })
        .catch(() => undefined);

      const recoveredAt = new Date();
      const recoveryReleaseId = crypto.randomUUID();
      await this.prisma.$transaction(async (tx) => {
        await tx.deploymentRelease.update({
          where: { id: failedReleaseId },
          data: { recoveredToReleaseId: recoveryReleaseId },
        });
        await tx.deploymentRelease.updateMany({
          where: { projectId: runtime.projectId, target: DeployTarget.LOCAL, status: DeploymentReleaseStatus.ACTIVE },
          data: { status: DeploymentReleaseStatus.ROLLED_BACK, supersededAt: recoveredAt },
        });
        await tx.deploymentRelease.create({
          data: {
            id: recoveryReleaseId,
            projectId: runtime.projectId,
            target: DeployTarget.LOCAL,
            source: DeploymentReleaseSource.AUTO_RECOVERY,
            status: DeploymentReleaseStatus.ACTIVE,
            rollbackEligibility: RollbackEligibility.ELIGIBLE,
            slot: recoverySlot,
            generation: recoveryGen,
            releaseMarker: recoveryMarker,
            preparedDeploymentId: priorRelease.preparedDeploymentId,
            deploymentRunId: priorRelease.deploymentRunId,
            artifactId: priorRelease.artifactId,
            runtimeOperationId: recoveryOpId,
            repoFullName: priorRelease.repoFullName,
            branch: priorRelease.branch,
            commitSha: priorRelease.commitSha,
            framework: priorRelease.framework,
            configVersion: priorRelease.configVersion,
            configSnapshot: priorRelease.configSnapshot as Prisma.InputJsonValue,
            variableRefs: priorRelease.variableRefs as Prisma.InputJsonValue,
            imageRepository: priorRelease.imageRepository,
            imageDigest: priorRelease.imageDigest,
            imageReference: priorRelease.imageReference,
            containerName: priorInspect.containerName,
            internalPort: priorRelease.internalPort,
            healthCheckPath: priorRelease.healthCheckPath,
            smokeVerified: priorRelease.smokeVerified,
            scanVerified: priorRelease.scanVerified,
            parentReleaseId: priorRelease.id,
            lastHealthHttpStatus: verifyRestore.httpStatus ?? switchBack.httpStatus,
            lastHealthCheckedAt: recoveredAt,
            activatedAt: recoveredAt,
            durationMs: Math.max(0, recoveredAt.getTime() - now.getTime()),
            createdByUserId: failedOperation.requestedByUserId,
          },
        });

        await tx.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            desiredState: RuntimeDesiredState.RUNNING,
            observedState: AppRuntimeState.RUNNING,
            activeSlot: recoverySlot,
            servingReleaseId: recoveryReleaseId,
            previousHealthyReleaseId: priorRelease.id,
            candidateSlot: null,
            candidateGeneration: null,
            routeGeneration: recoveryGen,
            routeVerifiedAt: recoveredAt,
            routeObservationStatus: 'VERIFIED',
            activeGeneration: recoveryGen,
            nextGeneration: recoveryGen,
            currentContainerId: priorInspect.containerId,
            currentContainerName: priorInspect.containerName,
            healthStatus: RuntimeHealthStatus.HEALTHY,
            lastHealthHttpStatus: verifyRestore.httpStatus ?? switchBack.httpStatus,
            lastHealthCheckedAt: recoveredAt,
            lastHealthError: null,
            autoRecoveryCount: { increment: 1 },
            lastRecoveryAt: recoveredAt,
            lastRecoveryReason: `Recovered to ${priorRelease.commitSha.slice(0, 7)} after g${failedGeneration} failed stabilization.`,
            lastAttemptOutcome: 'AUTO_RECOVERED',
            lastErrorCode: 'POST_SWITCH_STABILIZATION_FAILED',
            lastErrorMessage: `Attempted g${failedGeneration} failed (${reason}); automatically restored ${priorRelease.commitSha.slice(0, 7)} on g${recoveryGen}.`,
          },
        });

        await tx.runtimeOperation.update({
          where: { id: recoveryOpId },
          data: {
            status: RuntimeOperationStatus.SUCCEEDED,
            phase: 'RECOVERED',
            targetReleaseId: recoveryReleaseId,
            finishedAt: recoveredAt,
          },
        });
      });

      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: recoveryOpId,
        projectId: runtime.projectId,
        type: 'AUTO_RECOVERY_SUCCEEDED',
        level: DeploymentEventLevel.WARN,
        status: RuntimeOperationStatus.SUCCEEDED,
        phase: 'RECOVERED',
        message: `Restored previous healthy release ${priorRelease.commitSha.slice(0, 7)} on ${recoverySlot} g${recoveryGen} (marker ${recoveryMarker}). Automatic deployments paused.`,
      });

      const ownerProject = await this.prisma.project
        .findUnique({ where: { id: runtime.projectId }, select: { ownerId: true, name: true } })
        .catch(() => null);
      if (ownerProject) {
        await recordWorkerAudit(this.prisma, {
          actorUserId: failedOperation.requestedByUserId,
          actorType: AuditActorType.SYSTEM,
          actorLabel: 'worker',
          projectId: runtime.projectId,
          projectName: ownerProject.name,
          target: DeployTarget.LOCAL,
          action: 'AUTO_RECOVERY_TRIGGERED',
          decision: AuditDecision.SYSTEM,
          outcome: AuditOutcome.SUCCEEDED,
          reasonCode: 'POST_SWITCH_STABILIZATION_FAILED',
          summary: `g${failedGeneration} failed post-switch checks; restored ${priorRelease.commitSha.slice(0, 7)} on g${recoveryGen}.`,
          correlationId: failedOperation.correlationId,
          metadata: { failedGeneration, recoveryGen, recoverySlot },
        });
        await upsertWorkerNotification(this.prisma, {
          userId: ownerProject.ownerId,
          projectId: runtime.projectId,
          deploymentRunId: failedOperation.deploymentRunId,
          runtimeOperationId: recoveryOpId,
          severity: NotificationSeverity.WARNING,
          category: NotificationCategory.ROLLBACK_RESTORED,
          title: `${ownerProject.name} automatically recovered to ${priorRelease.commitSha.slice(0, 7)}`,
          message: `Release g${failedGeneration} failed verification right after switching traffic; healthy release ${priorRelease.commitSha.slice(0, 7)} was restored on g${recoveryGen}.`,
          linkPath: failedOperation.deploymentRunId
            ? `/projects/${runtime.projectId}/runs/${failedOperation.deploymentRunId}`
            : `/projects/${runtime.projectId}?tab=monitoring`,
          dedupeKey: `auto-recover:${recoveryOpId}`,
        }, this.notifyUserNotification);
      }

      return {
        recovered: true,
        recoveryOperationId: recoveryOpId,
        restoredGeneration: recoveryGen,
        recoveryError: null,
      };
    } catch (recErr) {
      const recMsg = recErr instanceof Error ? recErr.message : 'Recovery attempt failed.';
      await this.routingProvider.deactivateRoute(runtime.projectId).catch(() => undefined);
      await this.prisma.runtimeOperation.update({
        where: { id: recoveryOpId },
        data: {
          status: RuntimeOperationStatus.FAILED,
          phase: 'FAILED',
          failureCode: 'AUTO_RECOVERY_FAILED',
          failureMessage: recMsg,
          finishedAt: new Date(),
        },
      });
      await this.prisma.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          observedState: AppRuntimeState.UNHEALTHY,
          healthStatus: RuntimeHealthStatus.UNHEALTHY,
          candidateSlot: null,
          candidateGeneration: null,
          routeObservationStatus: 'DEGRADED',
          lastAttemptOutcome: 'FAILED_RECOVERY',
          lastErrorCode: 'AUTO_RECOVERY_FAILED',
          lastErrorMessage: recMsg,
        },
      });
      const ownerProject = await this.prisma.project
        .findUnique({ where: { id: runtime.projectId }, select: { ownerId: true, name: true } })
        .catch(() => null);
      if (ownerProject) {
        await recordWorkerAudit(this.prisma, {
          actorUserId: failedOperation.requestedByUserId,
          actorType: AuditActorType.SYSTEM,
          actorLabel: 'worker',
          projectId: runtime.projectId,
          projectName: ownerProject.name,
          target: DeployTarget.LOCAL,
          action: 'AUTO_RECOVERY_FAILED',
          decision: AuditDecision.SYSTEM,
          outcome: AuditOutcome.FAILED,
          reasonCode: 'AUTO_RECOVERY_FAILED',
          summary: `Automatic recovery from g${failedGeneration} stabilization failure could not restore g${runtime.activeGeneration}: ${recMsg}`,
          correlationId: failedOperation.correlationId,
          metadata: { failedGeneration, recoveryOpId },
        });
        await upsertWorkerNotification(this.prisma, {
          userId: ownerProject.ownerId,
          projectId: runtime.projectId,
          deploymentRunId: failedOperation.deploymentRunId,
          runtimeOperationId: recoveryOpId,
          severity: NotificationSeverity.CRITICAL,
          category: NotificationCategory.ROLLBACK_FAILED,
          title: `${ownerProject.name} automatic recovery failed`,
          message: `Post-switch failure on g${failedGeneration} could not restore g${runtime.activeGeneration}: ${recMsg}`,
          linkPath: `/projects/${runtime.projectId}?tab=monitoring`,
          dedupeKey: `auto-recover-failed:${recoveryOpId}`,
        }, this.notifyUserNotification);
      }
      return {
        recovered: false,
        recoveryOperationId: recoveryOpId,
        restoredGeneration: null,
        recoveryError: recMsg,
      };
    }
  }

  async deployBuildArtifactToLocalRuntime(params: {
    runId: string;
    artifactId: string;
    claimToken: string;
    buildAttemptNumber: number;
  }): Promise<void> {
    const run = await this.prisma.deploymentRun.findUniqueOrThrow({
      where: { id: params.runId },
    });
    const artifact = await this.prisma.buildArtifact.findUniqueOrThrow({
      where: { id: params.artifactId },
    });
    const runtime = await this.prisma.applicationRuntime.findUniqueOrThrow({
      where: {
        projectId_target: {
          projectId: run.projectId,
          target: DeployTarget.LOCAL,
        },
      },
    });
    const operation = await this.prisma.runtimeOperation.findFirst({
      where: {
        deploymentRunId: run.id,
        status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!operation) {
      throw new Error('Linked runtime deploy operation record missing.');
    }

    const generation = operation.targetGeneration ?? Math.max(1, runtime.nextGeneration);
    const snapshot = run.configSnapshot as unknown as PreparedConfigSnapshotDto;
    const variableRefs = Array.isArray(run.variableRefs)
      ? (run.variableRefs as unknown as PreparedVariableRefDto[])
      : [];

    await this.launchVerifyAndRouteCandidate({
      runtime,
      operation,
      artifact,
      configSnapshot: snapshot,
      variableRefs,
      deploymentRunId: run.id,
      preparedDeploymentId: run.preparedDeploymentId,
      repoFullName: run.repoFullName,
      branch: run.branch,
      commitSha: run.commitSha,
      configVersion: run.configVersion,
      generation,
      buildAttemptNumber: params.buildAttemptNumber,
    });
  }

  async syncLinkedDeployFailure(params: {
    deploymentRunId: string;
    status: 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
    failureCode: string | null;
    failureMessage: string | null;
  }): Promise<void> {
    const op = await this.prisma.runtimeOperation.findFirst({
      where: {
        deploymentRunId: params.deploymentRunId,
        status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
      },
      include: { runtime: true },
    });
    if (!op) return;

    const now = new Date();
    const opStatus =
      params.status === 'CANCELLED'
        ? RuntimeOperationStatus.CANCELLED
        : params.status === 'TIMED_OUT'
          ? RuntimeOperationStatus.TIMED_OUT
          : RuntimeOperationStatus.FAILED;

    await this.prisma.runtimeOperation.update({
      where: { id: op.id },
      data: {
        status: opStatus,
        phase: params.status,
        failureCode: params.failureCode,
        failureMessage: params.failureMessage,
        finishedAt: now,
        claimToken: null,
        leaseExpiresAt: null,
      },
    });
    await this.recordOpEvent({
      runtimeId: op.runtimeId,
      runtimeOperationId: op.id,
      projectId: op.projectId,
      type: `DEPLOY_${params.status}`,
      level: params.status === 'CANCELLED' ? DeploymentEventLevel.WARN : DeploymentEventLevel.ERROR,
      status: opStatus,
      phase: params.status,
      message: params.failureMessage || `Deployment ${params.status.toLowerCase()}.`,
    });

    if (op.runtime.activeGeneration === 0) {
      await this.prisma.applicationRuntime.update({
        where: { id: op.runtimeId },
        data: {
          observedState:
            params.status === 'CANCELLED'
              ? AppRuntimeState.NOT_DEPLOYED
              : AppRuntimeState.FAILED,
          lastErrorCode: params.failureCode,
          lastErrorMessage: params.failureMessage,
        },
      });
    } else if (op.runtime.observedState === AppRuntimeState.RUNNING) {
      // Never falsely mark an existing healthy running app as down on a failed candidate deploy
      await this.prisma.applicationRuntime.update({
        where: { id: op.runtimeId },
        data: {
          desiredState: RuntimeDesiredState.RUNNING,
          lastErrorCode: params.failureCode,
          lastErrorMessage: params.failureMessage
            ? `Latest deploy failed (${params.failureMessage}); previous healthy app remains active.`
            : null,
        },
      });
    }
  }

  async processRuntimeOperationJob(
    payload: RuntimeOperationJobPayload,
  ): Promise<{ outcome: string }> {
    const claimToken = crypto.randomUUID();
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + Math.max(45_000, this.config.leaseMs));

    const existing = await this.prisma.runtimeOperation.findUnique({
      where: { id: payload.runtimeOperationId },
    });
    if (!existing) {
      return { outcome: 'ignored_not_found' };
    }
    if (
      existing.status === RuntimeOperationStatus.SUCCEEDED ||
      existing.status === RuntimeOperationStatus.FAILED ||
      existing.status === RuntimeOperationStatus.CANCELLED ||
      existing.status === RuntimeOperationStatus.TIMED_OUT
    ) {
      return { outcome: 'ignored_terminal' };
    }

    const claimed = await this.prisma.runtimeOperation.updateMany({
      where: {
        id: existing.id,
        OR: [
          { status: RuntimeOperationStatus.QUEUED, claimToken: null },
          { status: RuntimeOperationStatus.IN_PROGRESS, leaseExpiresAt: { lt: now } },
        ],
      },
      data: {
        status: RuntimeOperationStatus.IN_PROGRESS,
        claimToken,
        leaseExpiresAt,
        startedAt: existing.startedAt ?? now,
      },
    });
    if (claimed.count !== 1) {
      return { outcome: 'ignored_already_claimed' };
    }

    const operation = await this.prisma.runtimeOperation.findUniqueOrThrow({
      where: { id: existing.id },
    });
    const runtime = await this.prisma.applicationRuntime.findUniqueOrThrow({
      where: { id: operation.runtimeId },
    });

    const leaseRenewal = setInterval(() => {
      void this.prisma.runtimeOperation
        .updateMany({
          where: { id: operation.id, claimToken },
          data: {
            leaseExpiresAt: new Date(Date.now() + Math.max(45_000, this.config.leaseMs)),
          },
        })
        .catch(() => undefined);
    }, 8_000);
    leaseRenewal.unref();

    try {
      if (operation.cancelRequestedAt) {
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: {
            status: RuntimeOperationStatus.CANCELLED,
            phase: 'CANCELLED',
            finishedAt: new Date(),
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'OPERATION_CANCELLED',
          level: DeploymentEventLevel.WARN,
          status: RuntimeOperationStatus.CANCELLED,
          phase: 'CANCELLED',
          message: 'Operation cancelled before execution.',
        });
        return { outcome: 'cancelled' };
      }

      if (operation.type === RuntimeOperationType.STOP) {
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'STOPPING' },
        });
        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_STOPPING',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.IN_PROGRESS,
          phase: 'STOPPING',
          message: `Removing route for ${runtime.routeHostname} and stopping local container.`,
        });

        await this.routingProvider.deactivateRoute(runtime.projectId);
        await this.runtimeProvider.stopRuntime(
          runtime.projectId,
          this.config.runtimeStopTimeoutSec,
        );

        const doneAt = new Date();
        await this.prisma.$transaction(async (tx) => {
          await tx.applicationRuntime.update({
            where: { id: runtime.id },
            data: {
              desiredState: RuntimeDesiredState.STOPPED,
              observedState: AppRuntimeState.STOPPED,
              healthStatus: RuntimeHealthStatus.UNKNOWN,
              stoppedAt: doneAt,
              lastErrorCode: null,
              lastErrorMessage: null,
            },
          });
          await tx.projectAutomationRule.updateMany({
            where: { projectId: runtime.projectId, target: DeployTarget.LOCAL, enabled: true },
            data: {
              paused: true,
              pausedAt: doneAt,
              pauseReason: 'Paused automatically when Local runtime was stopped.',
            },
          });
          await tx.webhookDeploymentIntent.updateMany({
            where: { projectId: runtime.projectId, target: DeployTarget.LOCAL, status: 'QUEUED' },
            data: { status: 'CANCELLED', reason: 'Superseded by manual stop action.' },
          });
          await tx.runtimeOperation.update({
            where: { id: operation.id },
            data: {
              status: RuntimeOperationStatus.SUCCEEDED,
              phase: 'STOPPED',
              finishedAt: doneAt,
              claimToken: null,
              leaseExpiresAt: null,
            },
          });
        });

        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_STOPPED',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.SUCCEEDED,
          phase: 'STOPPED',
          message: `Application stopped and route removed (${runtime.routeHostname} no longer serves traffic).`,
        });
        const stopProject = await this.prisma.project
          .findUnique({ where: { id: runtime.projectId }, select: { name: true } })
          .catch(() => null);
        await recordWorkerAudit(this.prisma, {
          actorUserId: operation.requestedByUserId,
          actorType: AuditActorType.USER,
          actorLabel: 'owner',
          projectId: runtime.projectId,
          projectName: stopProject?.name ?? null,
          target: DeployTarget.LOCAL,
          action: 'RUNTIME_STOPPED',
          decision: AuditDecision.ALLOW,
          outcome: AuditOutcome.SUCCEEDED,
          summary: `Stopped Local runtime container and withdrew route ${runtime.routeHostname}; auto-deploy paused if enabled.`,
          correlationId: operation.correlationId,
          metadata: { runtimeId: runtime.id, operationId: operation.id },
        });
        return { outcome: 'stopped' };
      }

      if (operation.type === RuntimeOperationType.REMOVE) {
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'REMOVING' },
        });
        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_REMOVING',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.IN_PROGRESS,
          phase: 'REMOVING',
          message: `Withdrawing route and deleting managed containers and network for project.`,
        });

        await this.routingProvider.deactivateRoute(runtime.projectId);
        const { removedContainers } = await this.runtimeProvider.removeRuntime(
          runtime.projectId,
        );

        const doneAt = new Date();
        await this.prisma.$transaction(async (tx) => {
          await tx.applicationRuntime.update({
            where: { id: runtime.id },
            data: {
              desiredState: RuntimeDesiredState.REMOVED,
              observedState: AppRuntimeState.REMOVED,
              healthStatus: RuntimeHealthStatus.UNKNOWN,
              currentContainerId: null,
              currentContainerName: null,
              currentNetworkName: null,
              activeGeneration: 0,
              removedAt: doneAt,
              lastErrorCode: null,
              lastErrorMessage: null,
            },
          });
          await tx.runtimeOperation.update({
            where: { id: operation.id },
            data: {
              status: RuntimeOperationStatus.SUCCEEDED,
              phase: 'REMOVED',
              finishedAt: doneAt,
              claimToken: null,
              leaseExpiresAt: null,
            },
          });
        });

        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_REMOVED',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.SUCCEEDED,
          phase: 'REMOVED',
          message: `Removed local runtime resources (${removedContainers.length} container(s) cleaned; build history preserved).`,
        });
        const removeProject = await this.prisma.project
          .findUnique({ where: { id: runtime.projectId }, select: { name: true } })
          .catch(() => null);
        await recordWorkerAudit(this.prisma, {
          actorUserId: operation.requestedByUserId,
          actorType: AuditActorType.USER,
          actorLabel: 'owner',
          projectId: runtime.projectId,
          projectName: removeProject?.name ?? null,
          target: DeployTarget.LOCAL,
          action: 'RUNTIME_REMOVED',
          decision: AuditDecision.ALLOW,
          outcome: AuditOutcome.SUCCEEDED,
          summary: `Removed ${removedContainers.length} managed Local runtime container(s) and route ${runtime.routeHostname}.`,
          correlationId: operation.correlationId,
          metadata: { removedCount: removedContainers.length, operationId: operation.id },
        });
        return { outcome: 'removed' };
      }

      if (operation.type === RuntimeOperationType.START) {
        if (!runtime.activeArtifactId || !runtime.activePreparedDeploymentId) {
          throw new Error('No verified artifact or snapshot recorded on runtime to start.');
        }
        const artifact = await this.prisma.buildArtifact.findUniqueOrThrow({
          where: { id: runtime.activeArtifactId },
          include: { scanResults: { orderBy: { createdAt: 'desc' }, take: 1 } },
        });
        const prepared = await this.prisma.preparedDeployment.findUniqueOrThrow({
          where: { id: runtime.activePreparedDeploymentId },
        });
        const scan = artifact.scanResults[0];
        if (!scan || scan.policyOutcome !== VulnerabilityPolicyOutcome.PASSED) {
          throw new Error('Artifact vulnerability scan did not pass policy.');
        }
        if (!(await this.isRepoAuthorized(artifact.repoFullName))) {
          throw new Error(`Repository "${artifact.repoFullName}" is no longer authorized.`);
        }
        if (this.artifactRegistry) {
          await this.artifactRegistry.verifyManifestAndGetSize({
            imageRepository: artifact.imageRepository,
            imageDigest: artifact.imageDigest,
          });
        }

        const gen = runtime.activeGeneration > 0 ? runtime.activeGeneration : runtime.nextGeneration;
        const inspected = await this.runtimeProvider.inspectRuntime(
          runtime.projectId,
          gen,
          runtime.currentContainerName,
        );
        const snapshot = prepared.configSnapshot as unknown as PreparedConfigSnapshotDto;
        const internalPort =
          snapshot.framework === 'REACT_VITE'
            ? 8080
            : runtime.internalPort || snapshot.containerPort || 3000;
        const healthPath =
          snapshot.framework === 'REACT_VITE'
            ? '/'
            : runtime.healthCheckPath || snapshot.healthCheckPath || '/';

        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: { observedState: AppRuntimeState.STARTING },
        });
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'STARTING' },
        });

        let startedContainerId = inspected.containerId;
        let startedContainerName = inspected.containerName;

        if (inspected.exists && (!artifact.localImageId || inspected.imageId === artifact.localImageId)) {
          const startedExisting = await this.runtimeProvider.startExistingRuntime(
            runtime.projectId,
            gen,
            inspected.containerName,
          );
          startedContainerId = startedExisting.containerId;
          startedContainerName = startedExisting.containerName;
          await this.recordOpEvent({
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            projectId: runtime.projectId,
            type: 'RUNTIME_STARTING',
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.IN_PROGRESS,
            phase: 'STARTING',
            message: `Started existing container ${startedContainerName} using pinned digest ${artifact.imageDigest.slice(0, 19)}.`,
          });
        } else {
          const variableRefs = Array.isArray(prepared.variableRefs)
            ? (prepared.variableRefs as unknown as PreparedVariableRefDto[])
            : [];
          const { envVars, secretValues } = await this.loadRuntimeEnvForSnapshot({
            projectId: runtime.projectId,
            target: DeployTarget.LOCAL,
            variableRefs,
            framework: snapshot.framework,
          });
          try {
            const started = await this.runtimeProvider.startRuntime({
              projectId: runtime.projectId,
              runtimeId: runtime.id,
              deploymentRunId: runtime.activeDeploymentRunId || artifact.deploymentRunId,
              generation: gen,
              framework: snapshot.framework,
              imageRepository: artifact.imageRepository,
              imageDigest: artifact.imageDigest,
              expectedLocalImageId: artifact.localImageId,
              internalPort,
              routeHostname: runtime.routeHostname,
              envVars,
            });
            startedContainerId = started.containerId;
            startedContainerName = started.containerName;
          } finally {
            secretValues.fill('');
          }
          await this.recordOpEvent({
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            projectId: runtime.projectId,
            type: 'RUNTIME_STARTING',
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.IN_PROGRESS,
            phase: 'STARTING',
            message: `Recreated container ${startedContainerName} from immutable digest ${artifact.imageDigest.slice(0, 19)}.`,
          });
        }

        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: { observedState: AppRuntimeState.HEALTH_CHECKING },
        });
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'HEALTH_CHECKING' },
        });

        const probe = await this.runtimeProvider.probeDirect({
          projectId: runtime.projectId,
          generation: gen,
          containerName: startedContainerName,
          internalPort,
          healthCheckPath: healthPath,
          timeoutMs: this.config.runtimeHealthTimeoutMs,
          consecutiveSuccesses: 1,
        });
        if (!probe.healthy) {
          throw new Error(probe.errorMessage || 'Health check failed during start.');
        }

        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: { observedState: AppRuntimeState.ROUTING },
        });
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'ROUTING' },
        });

        const startMarker =
          runtime.activeReleaseMarker || this.releaseMarkerFor(runtime.projectId, gen);
        const upstreamGen =
          this.parseGenerationFromContainerName(startedContainerName) ?? gen;
        const routeRes = await this.routingProvider.activateRoute({
          projectId: runtime.projectId,
          generation: gen,
          upstreamGeneration: upstreamGen,
          containerName: startedContainerName,
          slot: runtime.activeSlot ?? RuntimeSlot.BLUE,
          releaseMarker: startMarker,
          internalPort,
          healthCheckPath: healthPath,
          routeHostname: runtime.routeHostname,
        });

        const doneAt = new Date();
        await this.prisma.$transaction(async (tx) => {
          await tx.applicationRuntime.update({
            where: { id: runtime.id },
            data: {
              desiredState: RuntimeDesiredState.RUNNING,
              observedState: AppRuntimeState.RUNNING,
              activeGeneration: gen,
              activeReleaseMarker: routeRes.releaseMarker ?? startMarker,
              routeGeneration: gen,
              routeVerifiedAt: doneAt,
              routeObservationStatus: 'VERIFIED',
              currentContainerId: startedContainerId,
              currentContainerName: startedContainerName,
              healthStatus: RuntimeHealthStatus.HEALTHY,
              lastHealthHttpStatus: routeRes.httpStatus,
              lastHealthCheckedAt: doneAt,
              lastHealthError: null,
              stoppedAt: null,
              lastErrorCode: null,
              lastErrorMessage: null,
            },
          });
          await tx.runtimeOperation.update({
            where: { id: operation.id },
            data: {
              status: RuntimeOperationStatus.SUCCEEDED,
              phase: 'RUNNING',
              finishedAt: doneAt,
              claimToken: null,
              leaseExpiresAt: null,
            },
          });
        });
        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_RUNNING',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.SUCCEEDED,
          phase: 'RUNNING',
          message: `Application started and routed at ${runtime.applicationUrl} (HTTP ${routeRes.httpStatus}).`,
        });
        return { outcome: 'started' };
      }

      if (operation.type === RuntimeOperationType.RESTART) {
        const gen = runtime.activeGeneration;
        if (!gen || gen <= 0) {
          throw new Error('No active generation container exists to restart.');
        }
        const internalPort = runtime.internalPort || 3000;
        const healthPath = runtime.healthCheckPath || '/';

        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'STARTING' },
        });
        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_RESTARTING',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.IN_PROGRESS,
          phase: 'STARTING',
          message: `Restarting container g${gen} cleanly without rebuilding.`,
        });

        await this.runtimeProvider.restartRuntime(
          runtime.projectId,
          gen,
          this.config.runtimeStopTimeoutSec,
          runtime.currentContainerName,
        );

        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { phase: 'HEALTH_CHECKING' },
        });
        const probe = await this.runtimeProvider.probeDirect({
          projectId: runtime.projectId,
          generation: gen,
          containerName: runtime.currentContainerName || undefined,
          internalPort,
          healthCheckPath: healthPath,
          timeoutMs: this.config.runtimeHealthTimeoutMs,
          consecutiveSuccesses: 1,
        });
        if (!probe.healthy) {
          throw new Error(probe.errorMessage || 'Health check failed after restart.');
        }

        const restartMarker =
          runtime.activeReleaseMarker || this.releaseMarkerFor(runtime.projectId, gen);
        const restartUpstreamGen =
          this.parseGenerationFromContainerName(runtime.currentContainerName) ?? gen;
        const routeRes = await this.routingProvider.activateRoute({
          projectId: runtime.projectId,
          generation: gen,
          upstreamGeneration: restartUpstreamGen,
          containerName: runtime.currentContainerName ?? undefined,
          slot: runtime.activeSlot ?? RuntimeSlot.BLUE,
          releaseMarker: restartMarker,
          internalPort,
          healthCheckPath: healthPath,
          routeHostname: runtime.routeHostname,
        });

        const doneAt = new Date();
        await this.prisma.$transaction(async (tx) => {
          await tx.applicationRuntime.update({
            where: { id: runtime.id },
            data: {
              desiredState: RuntimeDesiredState.RUNNING,
              observedState: AppRuntimeState.RUNNING,
              activeReleaseMarker: routeRes.releaseMarker ?? restartMarker,
              routeGeneration: gen,
              routeVerifiedAt: doneAt,
              routeObservationStatus: 'VERIFIED',
              healthStatus: RuntimeHealthStatus.HEALTHY,
              lastHealthHttpStatus: routeRes.httpStatus,
              lastHealthCheckedAt: doneAt,
              lastHealthError: null,
              lastErrorCode: null,
              lastErrorMessage: null,
            },
          });
          await tx.runtimeOperation.update({
            where: { id: operation.id },
            data: {
              status: RuntimeOperationStatus.SUCCEEDED,
              phase: 'RUNNING',
              finishedAt: doneAt,
              claimToken: null,
              leaseExpiresAt: null,
            },
          });
        });

        await this.recordOpEvent({
          runtimeId: runtime.id,
          runtimeOperationId: operation.id,
          projectId: runtime.projectId,
          type: 'RUNTIME_RESTARTED',
          level: DeploymentEventLevel.INFO,
          status: RuntimeOperationStatus.SUCCEEDED,
          phase: 'RUNNING',
          message: `Container restarted and verified healthy at ${runtime.applicationUrl} (HTTP ${routeRes.httpStatus}).`,
        });
        return { outcome: 'restarted' };
      }

      if (
        operation.type === RuntimeOperationType.REDEPLOY ||
        operation.type === RuntimeOperationType.DEPLOY ||
        operation.type === RuntimeOperationType.ROLLBACK
      ) {
        const isRollback = operation.type === RuntimeOperationType.ROLLBACK;
        let targetRelease = null;
        if (isRollback) {
          if (!operation.targetReleaseId) {
            throw new Error('Target release ID is required for rollback.');
          }
          targetRelease = await this.prisma.deploymentRelease.findFirst({
            where: {
              id: operation.targetReleaseId,
              projectId: runtime.projectId,
              target: DeployTarget.LOCAL,
            },
          });
          if (!targetRelease) {
            throw new Error('Selected release for rollback does not belong to this project/target.');
          }
          if (targetRelease.rollbackEligibility !== RollbackEligibility.ELIGIBLE) {
            throw new Error(
              `Selected release g${targetRelease.generation} is not eligible for rollback (${targetRelease.rollbackEligibility}).`,
            );
          }
        }

        const artifactId = targetRelease?.artifactId ?? operation.artifactId;
        const preparedDeploymentId = targetRelease?.preparedDeploymentId ?? operation.preparedDeploymentId;
        if (!artifactId || !preparedDeploymentId) {
          throw new Error('Artifact or prepared snapshot missing on deploy/rollback operation.');
        }
        const artifact = await this.prisma.buildArtifact.findUniqueOrThrow({
          where: { id: artifactId },
          include: { scanResults: { orderBy: { createdAt: 'desc' }, take: 1 } },
        });
        const prepared = await this.prisma.preparedDeployment.findUniqueOrThrow({
          where: { id: preparedDeploymentId },
        });
        if (targetRelease && artifact.imageDigest !== targetRelease.imageDigest) {
          throw new Error('Artifact digest mismatch against immutable target release record.');
        }
        const scan = artifact.scanResults[0];
        if (!scan || scan.policyOutcome !== VulnerabilityPolicyOutcome.PASSED) {
          throw new Error('Vulnerability policy gate did not pass for selected artifact.');
        }
        if (!(await this.isRepoAuthorized(artifact.repoFullName))) {
          throw new Error(`Repository "${artifact.repoFullName}" is no longer authorized.`);
        }
        if (this.artifactRegistry) {
          await this.artifactRegistry.verifyManifestAndGetSize({
            imageRepository: artifact.imageRepository,
            imageDigest: artifact.imageDigest,
          });
        }

        const snapshot = (targetRelease?.configSnapshot ?? prepared.configSnapshot) as unknown as PreparedConfigSnapshotDto;
        const variableRefsRaw = targetRelease?.variableRefs ?? prepared.variableRefs;
        const variableRefs = Array.isArray(variableRefsRaw)
          ? (variableRefsRaw as unknown as PreparedVariableRefDto[])
          : [];
        const gen = operation.targetGeneration ?? runtime.nextGeneration;

        await this.launchVerifyAndRouteCandidate({
          runtime,
          operation,
          artifact,
          configSnapshot: snapshot,
          variableRefs,
          deploymentRunId: targetRelease?.deploymentRunId || operation.deploymentRunId || artifact.deploymentRunId,
          preparedDeploymentId: prepared.id,
          repoFullName: artifact.repoFullName,
          branch: targetRelease?.branch ?? prepared.branch,
          commitSha: artifact.commitSha,
          configVersion: targetRelease?.configVersion ?? prepared.configVersion,
          generation: gen,
          buildAttemptNumber: artifact.buildAttemptNumber,
          sourceOverride: isRollback ? DeploymentReleaseSource.ROLLBACK : undefined,
          parentReleaseIdOverride: targetRelease?.id ?? runtime.servingReleaseId ?? null,
        });
        return { outcome: isRollback ? 'rolled_back' : 'deployed' };
      }

      return { outcome: 'ignored_unknown_type' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Runtime lifecycle operation failed.';
      const nowEnd = new Date();
      await this.prisma.runtimeOperation
        .updateMany({
          where: {
            id: operation.id,
            status: RuntimeOperationStatus.IN_PROGRESS,
          },
          data: {
            status: RuntimeOperationStatus.FAILED,
            phase: 'FAILED',
            failureCode: 'RUNTIME_OPERATION_FAILED',
            failureMessage: msg,
            finishedAt: nowEnd,
            claimToken: null,
            leaseExpiresAt: null,
          },
        })
        .catch(() => undefined);

      await this.recordOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'RUNTIME_OPERATION_FAILED',
        level: DeploymentEventLevel.ERROR,
        status: RuntimeOperationStatus.FAILED,
        phase: 'FAILED',
        message: msg,
      }).catch(() => undefined);

      return { outcome: 'failed' };
    } finally {
      clearInterval(leaseRenewal);
    }
  }

  async collectRuntimeLogsTick(): Promise<void> {
    if (this.collectingLogs) return;
    this.collectingLogs = true;

    try {
      const activeRuntimes = await this.prisma.applicationRuntime.findMany({
        where: {
          activeGeneration: { gt: 0 },
          currentContainerName: { not: null },
          observedState: {
            in: [
              AppRuntimeState.RUNNING,
              AppRuntimeState.UNHEALTHY,
              AppRuntimeState.STARTING,
              AppRuntimeState.HEALTH_CHECKING,
            ],
          },
        },
        select: {
          id: true,
          projectId: true,
          activeGeneration: true,
          currentContainerName: true,
        },
      });

      for (const rt of activeRuntimes) {
        if (!rt.currentContainerName) continue;
        const containerKey = `${rt.id}:${rt.activeGeneration}`;
        const sinceIso = this.lastLogTimestampByContainer.get(containerKey);
        const rawEntries = await this.runtimeProvider
          .getLogs(rt.projectId, rt.activeGeneration, {
            containerName: rt.currentContainerName,
            since: sinceIso,
            tail: sinceIso ? 300 : 120,
          })
          .catch(() => []);

        if (rawEntries.length === 0) continue;

        let seenSet = this.seenKeysByContainer.get(containerKey);
        if (!seenSet) {
          seenSet = new Set<string>();
          this.seenKeysByContainer.set(containerKey, seenSet);
        }

        const secretValues = await this.loadSecretValuesOnly(rt.projectId);
        let maxIso = sinceIso || '';
        const newEntries: Array<{
          stream: string;
          message: string;
          loggedAt: Date;
        }> = [];

        try {
          for (const entry of rawEntries) {
            const key = `${entry.timestamp}|${entry.stream}|${entry.message}`;
            if (seenSet.has(key)) continue;
            seenSet.add(key);
            if (seenSet.size > 1200) {
              const first = seenSet.values().next().value;
              if (first !== undefined) seenSet.delete(first);
            }
            if (!maxIso || entry.timestamp > maxIso) {
              maxIso = entry.timestamp;
            }
            const cleaned = redactSensitiveText(entry.message, secretValues).slice(0, 4000);
            const loggedDate = new Date(entry.timestamp);
            newEntries.push({
              stream: entry.stream === 'stderr' ? 'stderr' : 'stdout',
              message: cleaned,
              loggedAt: Number.isNaN(loggedDate.getTime()) ? new Date() : loggedDate,
            });
          }
        } finally {
          secretValues.fill('');
        }

        if (maxIso) {
          this.lastLogTimestampByContainer.set(containerKey, maxIso);
        }

        if (newEntries.length === 0) continue;

        const existingCount = await this.prisma.runtimeLogEntry.count({
          where: { runtimeId: rt.id },
        });
        let nextLineNum = existingCount + 1;

        await this.prisma.runtimeLogEntry.createMany({
          data: newEntries.map((e) => ({
            runtimeId: rt.id,
            generation: rt.activeGeneration,
            containerName: rt.currentContainerName!,
            stream: e.stream,
            lineNumber: nextLineNum++,
            message: e.message,
            loggedAt: e.loggedAt,
          })),
        });

        // Bounded retention per runtime
        const totalNow = existingCount + newEntries.length;
        if (totalNow > MAX_RUNTIME_LOGS_PER_RUNTIME) {
          const overflow = totalNow - MAX_RUNTIME_LOGS_PER_RUNTIME;
          const oldest = await this.prisma.runtimeLogEntry.findMany({
            where: { runtimeId: rt.id },
            orderBy: { seq: 'asc' },
            take: overflow,
            select: { id: true },
          });
          if (oldest.length > 0) {
            await this.prisma.runtimeLogEntry.deleteMany({
              where: { id: { in: oldest.map((o) => o.id) } },
            });
          }
        }

        if (this.notifyRuntimeEvent) {
          await this.notifyRuntimeEvent({
            projectId: rt.projectId,
            runtimeId: rt.id,
          });
        }
      }
    } finally {
      this.collectingLogs = false;
    }
  }

  async reconcileRuntimesTick(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;

    try {
      const now = new Date();

      // Recover stalled deployment runs whose worker lease expired during local runtime startup/health/routing
      const expiredRuns = await this.prisma.deploymentRun.findMany({
        where: {
          status: {
            in: [
              DeploymentRunStatus.STARTING,
              DeploymentRunStatus.HEALTH_CHECKING,
              DeploymentRunStatus.ROUTING,
            ],
          },
          leaseExpiresAt: { lt: now },
        },
        take: 10,
      });

      for (const staleRun of expiredRuns) {
        const recovered = await this.prisma.deploymentRun.updateMany({
          where: {
            id: staleRun.id,
            status: staleRun.status,
            leaseExpiresAt: { lt: now },
          },
          data: {
            status: DeploymentRunStatus.FAILED,
            failureCode: 'RUNTIME_LEASE_EXPIRED',
            failureMessage:
              'Worker lease expired during local runtime activation. Retry deployment safely.',
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (recovered.count === 1) {
          await this.syncLinkedDeployFailure({
            deploymentRunId: staleRun.id,
            status: 'FAILED',
            failureCode: 'RUNTIME_LEASE_EXPIRED',
            failureMessage:
              'Worker lease expired during local runtime activation. Retry deployment safely.',
          });
          const ownerProject = await this.prisma.project
            .findUnique({ where: { id: staleRun.projectId }, select: { ownerId: true, name: true } })
            .catch(() => null);
          if (ownerProject) {
            await recordWorkerAudit(this.prisma, {
              actorUserId: staleRun.requestedByUserId,
              actorType: AuditActorType.SYSTEM,
              actorLabel: 'worker-reconcile',
              projectId: staleRun.projectId,
              projectName: ownerProject.name,
              target: staleRun.target,
              action: 'WORKER_INTERRUPTION_RECOVERED',
              decision: AuditDecision.SYSTEM,
              outcome: AuditOutcome.FAILED,
              reasonCode: 'RUNTIME_LEASE_EXPIRED',
              summary: `Reconciled interrupted deployment run ${staleRun.commitSha.slice(0, 7)} after worker lease expiry.`,
              correlationId: staleRun.correlationId ?? staleRun.id,
              metadata: { runId: staleRun.id },
            });
            await upsertWorkerNotification(this.prisma, {
              userId: ownerProject.ownerId,
              projectId: staleRun.projectId,
              deploymentRunId: staleRun.id,
              severity: NotificationSeverity.WARNING,
              category: NotificationCategory.DEPLOYMENT_FAILED,
              title: `${ownerProject.name} deployment interrupted (worker lease expired)`,
              message: `Worker lease expired while deploying ${staleRun.commitSha.slice(0, 7)}. Serving runtime was preserved; inspect the run and retry safely.`,
              linkPath: `/projects/${staleRun.projectId}/runs/${staleRun.id}`,
              dedupeKey: `run-lease-expired:${staleRun.id}`,
            }, this.notifyUserNotification);
          }
          if (this.notifyRunEvent) {
            await this.notifyRunEvent(staleRun.id);
          }
        }
      }

      // Recover stalled in-progress runtime operations with expired leases
      const expiredOps = await this.prisma.runtimeOperation.findMany({
        where: {
          status: RuntimeOperationStatus.IN_PROGRESS,
          leaseExpiresAt: { lt: now },
        },
        include: { runtime: true },
        take: 10,
      });

      for (const staleOp of expiredOps) {
        const updated = await this.prisma.runtimeOperation.updateMany({
          where: {
            id: staleOp.id,
            status: RuntimeOperationStatus.IN_PROGRESS,
            leaseExpiresAt: { lt: now },
          },
          data: {
            status: RuntimeOperationStatus.FAILED,
            phase: 'FAILED',
            failureCode: 'OPERATION_LEASE_EXPIRED',
            failureMessage:
              'Runtime operation lease expired after worker interruption. Retry the action.',
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (updated.count === 1) {
          if (staleOp.runtime.activeGeneration > 0) {
            await this.runtimeProvider
              .removeRuntime(staleOp.projectId, {
                keepGeneration: staleOp.runtime.activeGeneration,
                keepContainerName: staleOp.runtime.currentContainerName ?? undefined,
              })
              .catch(() => undefined);
          }
          if (staleOp.runtime.activeGeneration === 0) {
            await this.prisma.applicationRuntime.update({
              where: { id: staleOp.runtimeId },
              data: {
                observedState: AppRuntimeState.FAILED,
                lastErrorCode: 'OPERATION_LEASE_EXPIRED',
                lastErrorMessage:
                  'Runtime operation lease expired after worker interruption.',
              },
            });
          }
          const ownerProject = await this.prisma.project
            .findUnique({ where: { id: staleOp.projectId }, select: { ownerId: true, name: true } })
            .catch(() => null);
          if (ownerProject) {
            await recordWorkerAudit(this.prisma, {
              actorUserId: staleOp.requestedByUserId,
              actorType: AuditActorType.SYSTEM,
              actorLabel: 'worker-reconcile',
              projectId: staleOp.projectId,
              projectName: ownerProject.name,
              target: staleOp.target,
              action: 'WORKER_INTERRUPTION_RECOVERED',
              decision: AuditDecision.SYSTEM,
              outcome: AuditOutcome.FAILED,
              reasonCode: 'OPERATION_LEASE_EXPIRED',
              summary: `Cleaned up interrupted ${staleOp.type} operation after worker lease expiry; active generation g${staleOp.runtime.activeGeneration} preserved.`,
              correlationId: staleOp.correlationId,
              metadata: { operationId: staleOp.id, activeGeneration: staleOp.runtime.activeGeneration },
            });
            if (!staleOp.deploymentRunId) {
              const isRollback = staleOp.type === RuntimeOperationType.ROLLBACK || staleOp.type === RuntimeOperationType.AUTO_RECOVER;
              await upsertWorkerNotification(this.prisma, {
                userId: ownerProject.ownerId,
                projectId: staleOp.projectId,
                runtimeOperationId: staleOp.id,
                severity: NotificationSeverity.WARNING,
                category: isRollback ? NotificationCategory.ROLLBACK_FAILED : NotificationCategory.DEPLOYMENT_FAILED,
                title: `${ownerProject.name} ${staleOp.type.toLowerCase()} interrupted`,
                message: `Worker lease expired during ${staleOp.type.toLowerCase()}. Active serving release stays untouched.`,
                linkPath: `/projects/${staleOp.projectId}?tab=monitoring`,
                dedupeKey: `op-lease-expired:${staleOp.id}`,
              }, this.notifyUserNotification);
            }
          }
          await this.recordOpEvent({
            runtimeId: staleOp.runtimeId,
            runtimeOperationId: staleOp.id,
            projectId: staleOp.projectId,
            type: 'OPERATION_FAILED',
            level: DeploymentEventLevel.ERROR,
            status: RuntimeOperationStatus.FAILED,
            phase: 'FAILED',
            message: 'Runtime operation lease expired after worker interruption.',
          });
        }
      }

      const runtimes = await this.prisma.applicationRuntime.findMany({
        where: {
          observedState: {
            notIn: [AppRuntimeState.NOT_DEPLOYED, AppRuntimeState.REMOVED],
          },
        },
      });

      for (const rt of runtimes) {
        const activeOp = await this.prisma.runtimeOperation.findFirst({
          where: {
            runtimeId: rt.id,
            status: {
              in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS],
            },
          },
          select: { id: true },
        });
        if (activeOp) {
          continue;
        }

        if (rt.desiredState === RuntimeDesiredState.STOPPED) {
          // Enforce stopped persistence across worker/Docker/gateway restarts
          if (rt.observedState !== AppRuntimeState.STOPPED) {
            await this.routingProvider.deactivateRoute(rt.projectId).catch(() => undefined);
            await this.runtimeProvider
              .stopRuntime(rt.projectId, this.config.runtimeStopTimeoutSec)
              .catch(() => undefined);
            await this.prisma.applicationRuntime.update({
              where: { id: rt.id },
              data: {
                observedState: AppRuntimeState.STOPPED,
                healthStatus: RuntimeHealthStatus.UNKNOWN,
                stoppedAt: rt.stoppedAt ?? new Date(),
              },
            });
          } else if (rt.activeGeneration > 0) {
            const inspected = await this.runtimeProvider
              .inspectRuntime(rt.projectId, rt.activeGeneration, rt.currentContainerName)
              .catch(() => null);
            if (inspected?.running) {
              await this.routingProvider.deactivateRoute(rt.projectId).catch(() => undefined);
              await this.runtimeProvider
                .stopRuntime(rt.projectId, this.config.runtimeStopTimeoutSec)
                .catch(() => undefined);
            }
          }
          continue;
        }

        if (
          rt.desiredState === RuntimeDesiredState.RUNNING &&
          rt.activeGeneration > 0 &&
          (rt.observedState === AppRuntimeState.RUNNING ||
            rt.observedState === AppRuntimeState.UNHEALTHY)
        ) {
          const inspected = await this.runtimeProvider
            .inspectRuntime(rt.projectId, rt.activeGeneration, rt.currentContainerName)
            .catch(() => null);

          if (!inspected) continue;

          if (!inspected.exists || !inspected.running) {
            if (rt.observedState !== AppRuntimeState.UNHEALTHY) {
              await this.routingProvider.deactivateRoute(rt.projectId).catch(() => undefined);
              await this.prisma.applicationRuntime.update({
                where: { id: rt.id },
                data: {
                  observedState: AppRuntimeState.UNHEALTHY,
                  healthStatus: RuntimeHealthStatus.UNHEALTHY,
                  lastHealthCheckedAt: new Date(),
                  lastHealthError: inspected.exists
                    ? `Container exited unexpectedly (code ${inspected.exitCode ?? 'unknown'}, restarts=${inspected.restartCount}).`
                    : 'Managed container is missing.',
                },
              });
              if (this.notifyRuntimeEvent) {
                await this.notifyRuntimeEvent({
                  projectId: rt.projectId,
                  runtimeId: rt.id,
                });
              }
            }
            continue;
          }

          const internalPort = rt.internalPort || 3000;
          const healthPath = rt.healthCheckPath || '/';
          const probe = await this.runtimeProvider
            .probeDirect({
              projectId: rt.projectId,
              generation: rt.activeGeneration,
              containerName: inspected.containerName,
              internalPort,
              healthCheckPath: healthPath,
              timeoutMs: 4000,
              consecutiveSuccesses: 1,
            })
            .catch(() => ({
              healthy: false,
              httpStatus: null,
              running: false,
              exitCode: null,
              imageId: null,
              errorMessage: 'Direct probe failed.',
            }));

          if (probe.healthy) {
            const routeInfo = this.routingProvider.inspectRoute
              ? await this.routingProvider.inspectRoute(rt.projectId).catch(() => null)
              : null;
            const servingRel =
              !rt.activeReleaseMarker && rt.servingReleaseId
                ? await this.prisma.deploymentRelease
                    .findUnique({
                      where: { id: rt.servingReleaseId },
                      select: { releaseMarker: true },
                    })
                    .catch(() => null)
                : null;
            const targetMarker =
              rt.activeReleaseMarker ||
              servingRel?.releaseMarker ||
              this.releaseMarkerFor(rt.projectId, rt.activeGeneration);
            const upstreamGen =
              this.parseGenerationFromContainerName(inspected.containerName) ?? rt.activeGeneration;
            let persistedMarker = rt.activeReleaseMarker;

            if (
              !routeInfo ||
              !routeInfo.exists ||
              routeInfo.generation !== rt.activeGeneration ||
              !routeInfo.releaseMarker ||
              !routeInfo.slot
            ) {
              const activated = await this.routingProvider
                .activateRoute({
                  projectId: rt.projectId,
                  generation: rt.activeGeneration,
                  upstreamGeneration: upstreamGen,
                  containerName: inspected.containerName,
                  slot: rt.activeSlot ?? RuntimeSlot.BLUE,
                  releaseMarker: targetMarker,
                  internalPort,
                  healthCheckPath: healthPath,
                  routeHostname: rt.routeHostname,
                })
                .catch(() => null);
              if (activated?.activated) {
                persistedMarker = activated.releaseMarker ?? targetMarker;
              }
            }

            await this.prisma.applicationRuntime.update({
              where: { id: rt.id },
              data: {
                observedState: AppRuntimeState.RUNNING,
                healthStatus: RuntimeHealthStatus.HEALTHY,
                ...(persistedMarker ? { activeReleaseMarker: persistedMarker } : {}),
                routeGeneration: rt.activeGeneration,
                routeObservationStatus: 'VERIFIED',
                lastHealthHttpStatus: probe.httpStatus,
                lastHealthCheckedAt: new Date(),
                lastHealthError: null,
              },
            });
          } else {
            await this.prisma.applicationRuntime.update({
              where: { id: rt.id },
              data: {
                observedState: AppRuntimeState.UNHEALTHY,
                healthStatus: RuntimeHealthStatus.UNHEALTHY,
                lastHealthHttpStatus: probe.httpStatus,
                lastHealthCheckedAt: new Date(),
                lastHealthError: probe.errorMessage || 'Periodic health check failed.',
              },
            });
          }
        }
      }
    } catch {
      // Transient Docker/runner unavailability does not crash worker loop
    } finally {
      this.reconciling = false;
    }
  }
}
