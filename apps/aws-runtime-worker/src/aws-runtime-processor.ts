import * as crypto from 'node:crypto';
import {
  type PreparedConfigSnapshotDto,
  type PreparedVariableRefDto,
  redactSensitiveText,
  type AwsRuntimeOperationJobPayload,
} from '@deployforge/contracts';
import {
  type ApplicationRuntime,
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  DeploymentEventLevel,
  type DeploymentRelease,
  DeploymentReleaseSource,
  DeploymentReleaseStatus,
  DeploymentRunStatus,
  DeployTarget,
  InfraEnvironmentStatus,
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
  VulnerabilityPolicyOutcome,
} from '@deployforge/database';
import { recordAwsAudit, upsertAwsNotification } from './aws-observability-events';
import { verifyAwsRuntimeSession } from './aws-session';
import type { CommandRunner } from './command-runner';
import {
  type AwsRuntimeWorkerConfig,
  decryptSecretEnvelope,
  redactAwsRuntimeOutput,
} from './config';
import { publishVerifiedArtifactToEcr } from './ecr-publisher';
import { probePublicNginxEndpoint } from './reachability-prober';
import {
  AwsHostCheckError,
  deleteReleaseEnvParameter,
  inspectAwsHostState,
  isSsmAgentVersionSupported,
  observeExistingSsmCommand,
  putReleaseEnvParameter,
  sendAndObserveRuntimeSsmCommand,
} from './ssm-runtime-client';

const MAX_RUNTIME_LOGS_PER_RUNTIME = 2000;

export interface AwsRuntimeProcessorOptions {
  prisma: PrismaClient;
  runner: CommandRunner;
  config: AwsRuntimeWorkerConfig;
  notifyRunEvent?: (runId: string, seq?: number) => Promise<void> | void;
  notifyRuntimeEvent?: (payload: {
    projectId: string;
    runtimeId: string;
    operationId?: string;
    seq?: number;
    logSeq?: number;
  }) => Promise<void> | void;
  notifyUserNotification?: (userId: string, notificationId: string) => Promise<void>;
}

export class AwsRuntimeProcessor {
  private readonly prisma: PrismaClient;
  private readonly runner: CommandRunner;
  private readonly config: AwsRuntimeWorkerConfig;
  private readonly notifyRunEvent?: AwsRuntimeProcessorOptions['notifyRunEvent'];
  private readonly notifyRuntimeEvent?: AwsRuntimeProcessorOptions['notifyRuntimeEvent'];
  private readonly notifyUserNotification?: AwsRuntimeProcessorOptions['notifyUserNotification'];
  private readonly seenLogsByRuntime = new Map<string, Set<string>>();
  private reconciling = false;

  constructor(options: AwsRuntimeProcessorOptions) {
    this.prisma = options.prisma;
    this.runner = options.runner;
    this.config = options.config;
    this.notifyRunEvent = options.notifyRunEvent;
    this.notifyRuntimeEvent = options.notifyRuntimeEvent;
    this.notifyUserNotification = options.notifyUserNotification;
  }

  private async findProjectOwner(
    projectId: string,
  ): Promise<{ ownerId: string; name: string } | null> {
    try {
      const delegate = (this.prisma as unknown as {
        project?: {
          findUnique?: (args: unknown) => Promise<{ ownerId: string; name: string } | null>;
        };
      }).project;
      if (!delegate?.findUnique) return null;
      return await delegate.findUnique({
        where: { id: projectId },
        select: { ownerId: true, name: true },
      });
    } catch {
      return null;
    }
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

  private async loadAwsRuntimeVars(params: {
    projectId: string;
    variableRefs: PreparedVariableRefDto[];
    framework: PreparedConfigSnapshotDto['framework'];
  }): Promise<{ envVars: Record<string, string>; secretValues: string[] }> {
    const envVars: Record<string, string> = {};
    const secretValues: string[] = [];

    // Static REACT_VITE images never receive runtime secret variables
    if (params.framework === 'REACT_VITE') {
      return { envVars, secretValues };
    }

    for (const ref of params.variableRefs) {
      const revision = await this.prisma.projectVariableRevision.findUnique({
        where: {
          projectId_target_key_version: {
            projectId: params.projectId,
            target: DeployTarget.AWS,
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
                target: DeployTarget.AWS,
                key: ref.key,
              },
            },
          });
      const resolved =
        revision ??
        (currentVar && currentVar.version === ref.version ? currentVar : null);
      if (!resolved) continue;

      if (ref.isSecret && resolved.encryptedValue && this.config.encryptionKey) {
        const aad = `var:${params.projectId}:${DeployTarget.AWS}:${ref.key}`;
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

  private async loadAwsSecretValuesOnly(projectId: string): Promise<string[]> {
    if (!this.config.encryptionKey) return [];
    const secretVars = await this.prisma.projectVariable.findMany({
      where: {
        projectId,
        target: DeployTarget.AWS,
        isSecret: true,
        encryptedValue: { not: null },
      },
      select: { key: true, encryptedValue: true },
    });
    const secrets: string[] = [];
    for (const item of secretVars) {
      if (!item.encryptedValue) continue;
      try {
        const aad = `var:${projectId}:${DeployTarget.AWS}:${item.key}`;
        const val = decryptSecretEnvelope(item.encryptedValue, aad, this.config.encryptionKey);
        if (val && val.length >= 6) secrets.push(val);
      } catch {
        // Ignore undecryptable values during log filtering
      }
    }
    return secrets;
  }

  private async emitOpEvent(params: {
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
    const safeMsg = redactAwsRuntimeOutput(params.message, params.extraSecrets);
    const created = await this.prisma.runtimeOperationEvent.create({
      data: {
        runtimeId: params.runtimeId,
        runtimeOperationId: params.runtimeOperationId,
        type: params.type,
        level: params.level,
        status: params.status,
        phase: params.phase,
        message: safeMsg.slice(0, 1000),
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

  private async emitRunEvent(params: {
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
        message: redactAwsRuntimeOutput(params.message, params.extraSecrets).slice(0, 1000),
        metadata: (params.metadata as Prisma.InputJsonValue | undefined) ?? undefined,
      },
    });
    if (this.notifyRunEvent) {
      await this.notifyRunEvent(params.deploymentRunId, created.seq);
    }
  }

  private async persistContainerLogLines(params: {
    runtime: ApplicationRuntime;
    containerName: string;
    entries: string[];
    extraSecrets: string[];
  }): Promise<void> {
    if (params.entries.length === 0) return;
    let seen = this.seenLogsByRuntime.get(params.runtime.id);
    if (!seen) {
      seen = new Set<string>();
      this.seenLogsByRuntime.set(params.runtime.id, seen);
    }

    const lastLine = await this.prisma.runtimeLogEntry.findFirst({
      where: { runtimeId: params.runtime.id, generation: params.runtime.activeGeneration },
      orderBy: { lineNumber: 'desc' },
      select: { lineNumber: true },
    });
    let nextLineNumber = (lastLine?.lineNumber ?? 0) + 1;

    const toCreate: Prisma.RuntimeLogEntryCreateManyInput[] = [];
    for (const rawLine of params.entries) {
      const spaceIdx = rawLine.indexOf(' ');
      const tsCandidate = spaceIdx > 0 ? rawLine.slice(0, spaceIdx) : '';
      const parsedDate = Date.parse(tsCandidate);
      const loggedAt = Number.isFinite(parsedDate) ? new Date(parsedDate) : new Date();
      const rawMsg = Number.isFinite(parsedDate) ? rawLine.slice(spaceIdx + 1) : rawLine;
      const sanitized = redactAwsRuntimeOutput(rawMsg, params.extraSecrets).slice(0, 2000);
      const dedupeKey = `${params.runtime.activeGeneration}:${tsCandidate}:${sanitized}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (seen.size > 1200) {
        const first = seen.values().next().value;
        if (first) seen.delete(first);
      }

      toCreate.push({
        runtimeId: params.runtime.id,
        generation: params.runtime.activeGeneration,
        containerName: params.containerName,
        stream: 'stdout',
        lineNumber: nextLineNumber,
        message: sanitized,
        loggedAt,
      });
      nextLineNumber += 1;
    }

    if (toCreate.length > 0) {
      await this.prisma.runtimeLogEntry.createMany({ data: toCreate });
      const count = await this.prisma.runtimeLogEntry.count({
        where: { runtimeId: params.runtime.id },
      });
      if (count > MAX_RUNTIME_LOGS_PER_RUNTIME) {
        const overflow = count - MAX_RUNTIME_LOGS_PER_RUNTIME;
        const oldest = await this.prisma.runtimeLogEntry.findMany({
          where: { runtimeId: params.runtime.id },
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
          projectId: params.runtime.projectId,
          runtimeId: params.runtime.id,
        });
      }
    }
  }

  async recoverAbandonedOperations(): Promise<void> {
    const now = new Date();
    const expired = await this.prisma.runtimeOperation.findMany({
      where: {
        target: DeployTarget.AWS,
        status: RuntimeOperationStatus.IN_PROGRESS,
        leaseExpiresAt: { lt: now },
      },
      include: { runtime: true },
    });

    for (const op of expired) {
      // If SSM command was already dispatched, reconcile from SSM evidence before deciding
      if (
        op.ssmCommandId &&
        op.ec2InstanceId &&
        this.config.awsRuntimeEnabled &&
        op.commandDeadlineAt &&
        op.commandDeadlineAt.getTime() > now.getTime()
      ) {
        try {
          const env = op.infraEnvironmentId
            ? await this.prisma.infraEnvironment.findUnique({ where: { id: op.infraEnvironmentId } })
            : null;
          const session = await verifyAwsRuntimeSession({
            runner: this.runner,
            config: this.config,
            region: env?.verifiedRegion || env?.region || this.config.defaultRegion,
            expectedAccountId: env?.verifiedAccountId || env?.accountId,
          });
          const observed = await observeExistingSsmCommand({
            config: this.config,
            runner: this.runner,
            session,
            commandId: op.ssmCommandId,
            instanceId: op.ec2InstanceId,
            deadline: op.commandDeadlineAt,
            secretsToRedact: session.secretsToRedact,
          });
          if (observed.status === 'Success' && observed.parsedJson?.ok === true) {
            await this.prisma.runtimeOperation.updateMany({
              where: { id: op.id, status: RuntimeOperationStatus.IN_PROGRESS },
              data: {
                status: RuntimeOperationStatus.SUCCEEDED,
                ssmInvocationStatus: observed.status,
                phase: 'COMPLETED',
                finishedAt: new Date(),
                claimToken: null,
                leaseExpiresAt: null,
              },
            });
            await this.emitOpEvent({
              runtimeId: op.runtimeId,
              runtimeOperationId: op.id,
              projectId: op.projectId,
              type: 'SSM_COMMAND_RECONCILED',
              level: DeploymentEventLevel.INFO,
              status: RuntimeOperationStatus.SUCCEEDED,
              phase: 'COMPLETED',
              message: `Recovered and verified completed SSM command ${op.ssmCommandId} after worker restart.`,
            });
            continue;
          }
        } catch {
          // Fall through to mark lease expired cleanly
        }
      }

      await this.prisma.runtimeOperation.updateMany({
        where: { id: op.id, status: RuntimeOperationStatus.IN_PROGRESS },
        data: {
          status: RuntimeOperationStatus.FAILED,
          failureCode: 'AWS_WORKER_LEASE_EXPIRED',
          failureMessage:
            'AWS runtime worker lease expired before completion. Refresh status to inspect actual EC2/container state before retrying.',
          phase: 'FAILED',
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });

      if (op.deploymentRunId) {
        await this.prisma.deploymentRun.updateMany({
          where: {
            id: op.deploymentRunId,
            status: {
              in: [
                DeploymentRunStatus.STARTING,
                DeploymentRunStatus.HEALTH_CHECKING,
                DeploymentRunStatus.ROUTING,
              ],
            },
          },
          data: {
            status: DeploymentRunStatus.FAILED,
            failureCode: 'AWS_WORKER_LEASE_EXPIRED',
            failureMessage: 'AWS runtime worker lease expired during execution.',
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
      }

      await this.emitOpEvent({
        runtimeId: op.runtimeId,
        runtimeOperationId: op.id,
        projectId: op.projectId,
        type: 'LEASE_RECOVERED',
        level: DeploymentEventLevel.WARN,
        status: RuntimeOperationStatus.FAILED,
        phase: 'FAILED',
        message:
          'Recovered expired AWS runtime worker lease; inspect runtime status before retrying.',
      });

      const ownerProject = await this.findProjectOwner(op.projectId);
      if (ownerProject) {
        await recordAwsAudit(this.prisma, {
          actorUserId: op.requestedByUserId,
          actorType: AuditActorType.SYSTEM,
          actorLabel: 'aws-runtime-reconcile',
          projectId: op.projectId,
          projectName: ownerProject.name,
          target: DeployTarget.AWS,
          environmentId: op.infraEnvironmentId,
          action: 'WORKER_INTERRUPTION_RECOVERED',
          decision: AuditDecision.SYSTEM,
          outcome: AuditOutcome.FAILED,
          reasonCode: 'AWS_WORKER_LEASE_EXPIRED',
          summary: `Recovered expired AWS runtime worker lease for ${op.type}; inspect EC2 status before retrying.`,
          correlationId: op.correlationId,
          metadata: { operationId: op.id, type: op.type },
        });
        await upsertAwsNotification(
          this.prisma,
          {
            userId: ownerProject.ownerId,
            projectId: op.projectId,
            deploymentRunId: op.deploymentRunId,
            runtimeOperationId: op.id,
            severity: NotificationSeverity.WARNING,
            category:
              op.type === RuntimeOperationType.ROLLBACK || op.type === RuntimeOperationType.AUTO_RECOVER
                ? NotificationCategory.ROLLBACK_FAILED
                : NotificationCategory.DEPLOYMENT_FAILED,
            title: `${ownerProject.name} AWS operation interrupted (worker lease expired)`,
            message: `Worker lease expired during AWS ${op.type.toLowerCase()}. Active EC2 serving state was left untouched; inspect status before retrying.`,
            linkPath: op.deploymentRunId
              ? `/projects/${op.projectId}/runs/${op.deploymentRunId}`
              : `/projects/${op.projectId}?tab=monitoring`,
            dedupeKey: `aws-op-lease-expired:${op.id}`,
          },
          this.notifyUserNotification,
        );
      }
    }
  }

  async processRuntimeOperationJob(
    payload: AwsRuntimeOperationJobPayload,
  ): Promise<{ outcome: string }> {
    if (!this.config.awsInfraEnabled || !this.config.awsRuntimeEnabled) {
      throw new Error(
        'AWS runtime execution is disabled (requires INFRA_AWS_ENABLED=true and AWS_RUNTIME_ENABLED=true).',
      );
    }

    const claimToken = crypto.randomUUID();
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + this.config.leaseMs);

    const existing = await this.prisma.runtimeOperation.findUnique({
      where: { id: payload.runtimeOperationId },
    });
    if (!existing || existing.target !== DeployTarget.AWS) {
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

    const leaseTimer = setInterval(() => {
      void this.prisma.runtimeOperation
        .updateMany({
          where: { id: operation.id, claimToken },
          data: {
            leaseExpiresAt: new Date(Date.now() + this.config.leaseMs),
          },
        })
        .catch(() => undefined);
    }, Math.max(8_000, Math.floor(this.config.leaseMs / 3)));
    leaseTimer.unref();

    const secretsToRedact: string[] = [];
    let createdEnvParamPath: string | null = null;
    let activeSession: Awaited<ReturnType<typeof verifyAwsRuntimeSession>> | null = null;

    try {
      if (operation.cancelRequestedAt) {
        await this.markOperationCancelled(runtime, operation);
        return { outcome: 'cancelled' };
      }

      const infraEnv = await this.prisma.infraEnvironment.findUnique({
        where: { projectId: runtime.projectId },
      });
      if (!infraEnv || infraEnv.status !== InfraEnvironmentStatus.READY) {
        throw new AwsHostCheckError(
          'AWS_INFRA_NOT_READY',
          `AWS infrastructure environment is ${infraEnv?.status ?? 'NOT_CONFIGURED'}; it must be READY before running AWS runtime operations.`,
        );
      }

      const observed = infraEnv.observedResources as {
        accountId?: string;
        region?: string;
        securityGroupId?: string | null;
        instanceId?: string | null;
        instanceProfileName?: string | null;
        ecrRepositoryName?: string | null;
        ecrRepositoryUrl?: string | null;
        ssmDocumentName?: string | null;
      } | null;

      if (
        !observed?.instanceId ||
        !observed.securityGroupId ||
        !observed.ssmDocumentName
      ) {
        throw new AwsHostCheckError(
          'AWS_HOST_METADATA_INCOMPLETE',
          'Infrastructure outputs are missing EC2 instance, security group, or SSM document metadata. Run Verify / Reconcile first.',
        );
      }

      activeSession = await verifyAwsRuntimeSession({
        runner: this.runner,
        config: this.config,
        region: infraEnv.verifiedRegion || infraEnv.region,
        expectedAccountId: infraEnv.verifiedAccountId || infraEnv.accountId,
      });
      secretsToRedact.push(...activeSession.secretsToRedact);

      await this.emitOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'AWS_HOST_PREFLIGHT',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'HOST_PREFLIGHT',
        message: `Verifying EC2 host ${observed.instanceId}, SSM status, security group, and ECR identity in ${activeSession.region}.`,
        extraSecrets: secretsToRedact,
      });

      const hostState = await inspectAwsHostState({
        config: this.config,
        runner: this.runner,
        session: activeSession,
        projectId: runtime.projectId,
        stackId: infraEnv.stackId,
        instanceId: observed.instanceId,
        securityGroupId: observed.securityGroupId,
        expectedInstanceProfileName: observed.instanceProfileName ?? null,
        ecrRepositoryName: observed.ecrRepositoryName ?? null,
        secretsToRedact,
      });

      if (operation.type === RuntimeOperationType.REFRESH) {
        return await this.handleRefreshOperation({
          runtime,
          operation,
          infraEnvId: infraEnv.id,
          ssmDocumentName: observed.ssmDocumentName,
          ecrRepositoryUrl: observed.ecrRepositoryUrl ?? null,
          session: activeSession,
          hostState,
          secretsToRedact,
        });
      }

      if (hostState.instanceState !== 'running') {
        throw new AwsHostCheckError(
          'AWS_EC2_NOT_RUNNING',
          `EC2 instance ${hostState.instanceId} is currently "${hostState.instanceState}". DeployForge never starts stopped EC2 compute implicitly; start/reconcile infrastructure first.`,
        );
      }

      if (hostState.ssmPingStatus !== 'Online') {
        throw new AwsHostCheckError(
          'AWS_SSM_OFFLINE',
          `EC2 instance ${hostState.instanceId} SSM agent status is "${hostState.ssmPingStatus}" (requires Online).`,
        );
      }

      if (!isSsmAgentVersionSupported(hostState.ssmAgentVersion)) {
        throw new AwsHostCheckError(
          'AWS_SSM_AGENT_UNSUPPORTED',
          `EC2 SSM Agent version ${hostState.ssmAgentVersion} is older than required 3.3.2746.0 for ENV_VAR parameter isolation.`,
        );
      }

      if (operation.type === RuntimeOperationType.STOP) {
        return await this.handleStopOperation({
          runtime,
          operation,
          ssmDocumentName: observed.ssmDocumentName,
          session: activeSession,
          hostState,
          secretsToRedact,
        });
      }

      if (operation.type === RuntimeOperationType.REMOVE) {
        return await this.handleRemoveOperation({
          runtime,
          operation,
          ssmDocumentName: observed.ssmDocumentName,
          session: activeSession,
          hostState,
          secretsToRedact,
        });
      }

      if (
        operation.type === RuntimeOperationType.START ||
        operation.type === RuntimeOperationType.RESTART
      ) {
        return await this.handleStartOrRestartOperation({
          runtime,
          operation,
          ssmDocumentName: observed.ssmDocumentName,
          session: activeSession,
          hostState,
          secretsToRedact,
        });
      }

      if (
        operation.expectedGeneration !== null &&
        operation.expectedGeneration !== undefined &&
        runtime.activeGeneration !== operation.expectedGeneration
      ) {
        throw new AwsHostCheckError(
          'STALE_GENERATION',
          `Active AWS generation is now g${runtime.activeGeneration}, expected g${operation.expectedGeneration}.`,
        );
      }

      const isRollback = operation.type === RuntimeOperationType.ROLLBACK;
      let targetRelease: DeploymentRelease | null = null;
      if (isRollback) {
        if (!operation.targetReleaseId) {
          throw new AwsHostCheckError('MISSING_TARGET_RELEASE', 'Target release ID is required for AWS rollback.');
        }
        targetRelease = await this.prisma.deploymentRelease.findFirst({
          where: {
            id: operation.targetReleaseId,
            projectId: runtime.projectId,
            target: DeployTarget.AWS,
          },
        });
        if (!targetRelease) {
          throw new AwsHostCheckError('RELEASE_NOT_FOUND', 'Selected release does not belong to this project AWS target.');
        }
        if (targetRelease.rollbackEligibility !== RollbackEligibility.ELIGIBLE) {
          throw new AwsHostCheckError(
            'RELEASE_NOT_ELIGIBLE',
            `Release g${targetRelease.generation} is not eligible for rollback (${targetRelease.rollbackEligibility}).`,
          );
        }
      }

      // DEPLOY, REDEPLOY, or ROLLBACK
      if (!observed.ecrRepositoryName || !observed.ecrRepositoryUrl) {
        throw new AwsHostCheckError(
          'AWS_ECR_NOT_ENABLED',
          'Private ECR repository is required for AWS application deployment. Enable ECR in Infrastructure and apply.',
        );
      }

      const artifactId = targetRelease?.artifactId ?? operation.artifactId;
      const preparedDeploymentId = targetRelease?.preparedDeploymentId ?? operation.preparedDeploymentId;
      if (!artifactId || !preparedDeploymentId) {
        throw new AwsHostCheckError(
          'MISSING_ARTIFACT_OR_SNAPSHOT',
          'AWS deployment operation is missing its verified artifact or prepared snapshot reference.',
        );
      }

      const [artifact, prepared] = await Promise.all([
        this.prisma.buildArtifact.findFirst({
          where: { id: artifactId, projectId: runtime.projectId },
          include: { scanResults: { orderBy: { createdAt: 'desc' }, take: 1 } },
        }),
        this.prisma.preparedDeployment.findFirst({
          where: { id: preparedDeploymentId, projectId: runtime.projectId },
        }),
      ]);

      if (!artifact || !prepared) {
        throw new AwsHostCheckError(
          'ARTIFACT_OR_SNAPSHOT_NOT_FOUND',
          'Verified build artifact or prepared deployment snapshot could not be found.',
        );
      }
      if (targetRelease && artifact.imageDigest !== targetRelease.imageDigest) {
        throw new AwsHostCheckError(
          'ARTIFACT_DIGEST_MISMATCH',
          'Retained artifact digest no longer matches the immutable release record.',
        );
      }
      if (!artifact.retained) {
        throw new AwsHostCheckError(
          'ARTIFACT_NOT_RETAINED',
          'Build artifact is no longer retained for deployment.',
        );
      }
      const latestScan = artifact.scanResults[0];
      if (!latestScan || latestScan.policyOutcome !== VulnerabilityPolicyOutcome.PASSED) {
        throw new AwsHostCheckError(
          'VULNERABILITY_POLICY_NOT_PASSED',
          'Image failed or has not passed Trivy vulnerability policy.',
        );
      }
      if (artifact.smokeTestStatus !== 'PASSED') {
        throw new AwsHostCheckError(
          'SMOKE_TEST_NOT_PASSED',
          'Image has not passed isolated container smoke verification.',
        );
      }
      if (!(await this.isRepoAuthorized(prepared.repoFullName))) {
        throw new AwsHostCheckError(
          'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
          `Repository "${prepared.repoFullName}" is no longer in the trusted execution allowlist.`,
        );
      }

      const snapshot = (targetRelease?.configSnapshot ?? prepared.configSnapshot) as unknown as PreparedConfigSnapshotDto;
      const variableRefsRaw = targetRelease?.variableRefs ?? prepared.variableRefs;
      const variableRefs = Array.isArray(variableRefsRaw)
        ? (variableRefsRaw as unknown as PreparedVariableRefDto[])
        : [];
      const internalPort =
        snapshot.framework === 'REACT_VITE' ? 8080 : snapshot.containerPort || 3000;
      const healthCheckPath =
        snapshot.framework === 'REACT_VITE' ? '/' : snapshot.healthCheckPath || '/';
      const generation =
        operation.targetGeneration ??
        Math.max(runtime.activeGeneration + 1, runtime.nextGeneration, 1);
      const candidateSlot = operation.slot ?? (runtime.activeSlot === RuntimeSlot.BLUE ? RuntimeSlot.GREEN : RuntimeSlot.BLUE);
      const releaseMarker = `df-rel-${runtime.projectId.replace(/-/g, '').slice(0, 8)}-g${generation}`;
      const releaseSource = isRollback
        ? DeploymentReleaseSource.ROLLBACK
        : (operation.triggerSource ?? DeploymentReleaseSource.MANUAL);
      const opStartedMs = operation.startedAt?.getTime() ?? Date.now();

      // Verify host bootstrap completeness before publishing/deploying
      const bootCheck = await sendAndObserveRuntimeSsmCommand({
        config: this.config,
        runner: this.runner,
        session: activeSession,
        documentName: observed.ssmDocumentName,
        instanceId: hostState.instanceId,
        parameters: {
          Action: 'bootstrap_check',
          OperationId: 'none',
          ProjectId: runtime.projectId,
          Generation: String(generation),
        },
        secretsToRedact,
        timeoutMs: 60_000,
      });
      if (bootCheck.status !== 'Success' || bootCheck.parsedJson?.bootstrapVerified !== true) {
        const reason =
          (bootCheck.parsedJson?.message as string | undefined) ||
          bootCheck.stderr ||
          `bootstrap_check exited ${bootCheck.status}`;
        throw new AwsHostCheckError(
          'AWS_HOST_BOOTSTRAP_INCOMPLETE',
          `EC2 host bootstrap check failed (${reason}). Reconcile or replace the host through Infrastructure before deploying.`,
        );
      }

      // Phase: PUBLISHING_TO_ECR
      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          phase: 'PUBLISHING_TO_ECR',
          infraEnvironmentId: infraEnv.id,
          ec2InstanceId: hostState.instanceId,
          ssmDocumentName: observed.ssmDocumentName,
        },
      });
      await this.emitOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'ECR_PUBLISHING',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'PUBLISHING_TO_ECR',
        message: `Inspecting linux/amd64 platform manifest and publishing ${artifact.imageDigest.slice(0, 19)} to private ECR.`,
      });
      if (operation.deploymentRunId) {
        await this.emitRunEvent({
          deploymentRunId: operation.deploymentRunId,
          type: 'ECR_PUBLISHING',
          level: DeploymentEventLevel.INFO,
          status: DeploymentRunStatus.STARTING,
          attemptNumber: 1,
          message: `Publishing verified artifact ${artifact.imageDigest.slice(0, 19)} to private ECR (${observed.ecrRepositoryName}).`,
        });
      }

      const published = await publishVerifiedArtifactToEcr({
        config: this.config,
        runner: this.runner,
        session: activeSession,
        sourceRepository: artifact.imageRepository,
        sourceDigest: artifact.imageDigest,
        commitSha: artifact.commitSha,
        artifactId: artifact.id,
        ecrRepositoryName: observed.ecrRepositoryName,
        ecrRepositoryUrl: observed.ecrRepositoryUrl,
        secretsToRedact,
      });

      const pubRecord = await this.prisma.awsArtifactPublication.upsert({
        where: {
          infraEnvironmentId_destinationTag: {
            infraEnvironmentId: infraEnv.id,
            destinationTag: published.destinationTag,
          },
        },
        create: {
          projectId: runtime.projectId,
          artifactId: artifact.id,
          infraEnvironmentId: infraEnv.id,
          sourceRegistry: this.config.registryUrl,
          sourceImageRef: artifact.imageReference,
          sourceImageDigest: artifact.imageDigest,
          ecrRegistry: published.ecrRegistry,
          ecrRepositoryName: published.ecrRepositoryName,
          ecrRepositoryUrl: published.ecrRepositoryUrl,
          destinationTag: published.destinationTag,
          destinationDigest: published.destinationDigest,
          destinationImageRef: published.destinationImageRef,
          sourcePlatformDigest: published.sourcePlatformDigest,
          configDigest: published.configDigest,
          architecture: published.architecture,
          os: published.os,
          mediaType: published.mediaType,
          sizeBytes: BigInt(published.sizeBytes),
          reusedExisting: published.reusedExisting,
          status: 'PUBLISHED',
          verifiedAt: new Date(),
        },
        update: {
          destinationDigest: published.destinationDigest,
          destinationImageRef: published.destinationImageRef,
          reusedExisting: published.reusedExisting,
          status: 'PUBLISHED',
          verifiedAt: new Date(),
        },
      });

      await this.emitOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'ECR_PUBLISHED',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'PUBLISHING_TO_ECR',
        message: published.reusedExisting
          ? `Reused verified ECR image ${published.destinationImageRef}.`
          : `Published and verified linux/amd64 image ${published.destinationImageRef} in private ECR.`,
        metadata: {
          publicationId: pubRecord.id,
          destinationDigest: published.destinationDigest,
          reusedExisting: published.reusedExisting,
        },
      });

      // Deliver AWS-scoped variables just-in-time via ephemeral SSM Parameter Store SecureString
      const { envVars, secretValues } = await this.loadAwsRuntimeVars({
        projectId: runtime.projectId,
        variableRefs,
        framework: snapshot.framework,
      });
      secretsToRedact.push(...secretValues);

      let envParamPath = 'none';
      if (snapshot.framework !== 'REACT_VITE' && Object.keys(envVars).length > 0) {
        envParamPath = await putReleaseEnvParameter({
          config: this.config,
          runner: this.runner,
          session: activeSession,
          projectId: runtime.projectId,
          operationId: operation.id,
          envVars,
          secretsToRedact,
        });
        createdEnvParamPath = envParamPath;
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: {
            ssmParameterPaths: [envParamPath] as Prisma.InputJsonValue,
          },
        });
      }
      for (const k of Object.keys(envVars)) {
        envVars[k] = '';
        delete envVars[k];
      }

      // Check cooperative cancellation before SSM Run Command dispatch
      const cancelPre = await this.prisma.runtimeOperation.findUnique({
        where: { id: operation.id },
        select: { cancelRequestedAt: true },
      });
      if (cancelPre?.cancelRequestedAt) {
        await this.markOperationCancelled(runtime, operation);
        return { outcome: 'cancelled' };
      }

      const hasPriorHealthy =
        runtime.activeGeneration > 0 && runtime.observedState === AppRuntimeState.RUNNING;

      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          phase: 'SSM_DEPLOYING',
          awsArtifactPublicationId: pubRecord.id,
        },
      });
      if (!hasPriorHealthy) {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: { observedState: AppRuntimeState.STARTING },
        });
      }
      if (operation.deploymentRunId) {
        await this.prisma.deploymentRun.updateMany({
          where: { id: operation.deploymentRunId, status: DeploymentRunStatus.STARTING },
          data: { status: DeploymentRunStatus.HEALTH_CHECKING },
        });
        await this.emitRunEvent({
          deploymentRunId: operation.deploymentRunId,
          type: 'SSM_DEPLOY_STARTED',
          level: DeploymentEventLevel.INFO,
          status: DeploymentRunStatus.HEALTH_CHECKING,
          attemptNumber: 1,
          message: `Deploying ${published.destinationImageRef} onto EC2 ${hostState.instanceId} via SSM document ${observed.ssmDocumentName}.`,
        });
      }
      await this.emitOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'SSM_DEPLOY_STARTED',
        level: DeploymentEventLevel.INFO,
        status: RuntimeOperationStatus.IN_PROGRESS,
        phase: 'SSM_DEPLOYING',
        message: `Dispatching generation g${generation} to EC2 ${hostState.instanceId} via Systems Manager.`,
      });

      const ssmResult = await sendAndObserveRuntimeSsmCommand({
        config: this.config,
        runner: this.runner,
        session: activeSession,
        documentName: observed.ssmDocumentName,
        instanceId: hostState.instanceId,
        parameters: {
          Action: 'deploy',
          OperationId: operation.id,
          ProjectId: runtime.projectId,
          Generation: String(generation),
          ImageRef: published.destinationImageRef,
          InternalPort: String(internalPort),
          HealthPath: healthCheckPath,
          ReleaseMarker: releaseMarker,
          EnvParamPath: envParamPath,
          AppFramework: snapshot.framework,
        },
        secretsToRedact,
        onDispatched: async (commandId, deadline) => {
          await this.prisma.runtimeOperation.update({
            where: { id: operation.id },
            data: {
              ssmCommandId: commandId,
              ssmInvocationStatus: 'Pending',
              commandDeadlineAt: deadline,
            },
          });
        },
        shouldCancel: async () => {
          const r = await this.prisma.runtimeOperation.findUnique({
            where: { id: operation.id },
            select: { cancelRequestedAt: true },
          });
          return Boolean(r?.cancelRequestedAt);
        },
      });

      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: { ssmInvocationStatus: ssmResult.status },
      });

      if (ssmResult.status === 'Cancelled') {
        await this.markOperationCancelled(runtime, operation);
        return { outcome: 'cancelled' };
      }

      if (releaseSource === DeploymentReleaseSource.GITHUB_PUSH) {
        const activeRule = await this.prisma.projectAutomationRule.findUnique({
          where: { projectId_target: { projectId: runtime.projectId, target: DeployTarget.AWS } },
        });
        if (
          !activeRule ||
          !activeRule.enabled ||
          activeRule.paused ||
          !activeRule.awsOperatorOptIn ||
          activeRule.branch !== prepared.branch
        ) {
          throw new AwsHostCheckError(
            'AUTOMATION_PAUSED_OR_CHANGED',
            'AWS push automation was paused, revoked, or changed before rollout.',
          );
        }
      }

      if (ssmResult.status !== 'Success' || ssmResult.parsedJson?.ok !== true) {
        const helperCode = String(ssmResult.parsedJson?.code || 'AWS_SSM_DEPLOY_FAILED');
        const errDetail =
          (ssmResult.parsedJson?.message as string | undefined) ||
          ssmResult.stderr ||
          ssmResult.stdout ||
          `SSM command exited with status ${ssmResult.status} (${ssmResult.statusDetails || 'no details'}).`;

        if (helperCode === 'POST_SWITCH_STABILIZATION_FAILED') {
          const failedReleaseId = crypto.randomUUID();
          const nowFail = new Date();
          await this.prisma.deploymentRelease.create({
            data: {
              id: failedReleaseId,
              projectId: runtime.projectId,
              target: DeployTarget.AWS,
              source: releaseSource,
              status: DeploymentReleaseStatus.FAILED_AFTER_SWITCH,
              rollbackEligibility: RollbackEligibility.INCOMPATIBLE,
              slot: candidateSlot,
              generation,
              releaseMarker,
              preparedDeploymentId: prepared.id,
              deploymentRunId: targetRelease?.deploymentRunId ?? operation.deploymentRunId,
              artifactId: artifact.id,
              runtimeOperationId: operation.id,
              awsPublicationId: pubRecord.id,
              infraEnvironmentId: infraEnv.id,
              repoFullName: prepared.repoFullName,
              branch: targetRelease?.branch ?? prepared.branch,
              commitSha: prepared.commitSha,
              framework: snapshot.framework,
              configVersion: targetRelease?.configVersion ?? prepared.configVersion,
              configSnapshot: snapshot as unknown as Prisma.InputJsonValue,
              variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
              imageRepository: published.ecrRepositoryUrl,
              imageDigest: published.destinationDigest,
              imageReference: published.destinationImageRef,
              internalPort,
              healthCheckPath,
              parentReleaseId: targetRelease?.id ?? runtime.servingReleaseId ?? null,
              triggerDeliveryId: operation.triggeredByDeliveryId ?? null,
              webhookIntentId: operation.webhookIntentId ?? null,
              failureClassification: 'POST_SWITCH_STABILIZATION_FAILED',
              failureReason: errDetail.slice(0, 450),
              durationMs: Math.max(0, nowFail.getTime() - opStartedMs),
              createdByUserId: operation.requestedByUserId,
            },
          });
          await this.prisma.projectAutomationRule
            .updateMany({
              where: { projectId: runtime.projectId, target: DeployTarget.AWS, enabled: true },
              data: {
                paused: true,
                pausedAt: nowFail,
                pauseReason: `Paused automatically after AWS generation g${generation} failed stabilization after switch.`,
              },
            })
            .catch(() => undefined);

          const priorHealthy = runtime.servingReleaseId
            ? await this.prisma.deploymentRelease.findUnique({ where: { id: runtime.servingReleaseId } })
            : null;
          const ownerProject = await this.findProjectOwner(runtime.projectId);
          let autoRecoveredOk = false;
          if (priorHealthy && runtime.autoRecoveryCount < 3) {
            const recoveryOpId = crypto.randomUUID();
            const recoveryGen = generation + 1;
            const recoveryMarker = `df-rel-${runtime.projectId.replace(/-/g, '').slice(0, 8)}-g${recoveryGen}`;
            const recoveryReleaseId = crypto.randomUUID();
            const startRecoveryStatus = await sendAndObserveRuntimeSsmCommand({
              config: this.config,
              runner: this.runner,
              session: activeSession,
              documentName: observed.ssmDocumentName,
              instanceId: hostState.instanceId,
              parameters: {
                Action: 'start',
                OperationId: recoveryOpId,
                ProjectId: runtime.projectId,
                Generation: String(priorHealthy.generation),
              },
              secretsToRedact,
              timeoutMs: 90_000,
            }).catch(() => null);

            if (startRecoveryStatus?.status === 'Success' && startRecoveryStatus.parsedJson?.ok === true) {
              autoRecoveredOk = true;
              await this.prisma.$transaction(async (tx) => {
                await tx.deploymentRelease.updateMany({
                  where: { projectId: runtime.projectId, target: DeployTarget.AWS, status: DeploymentReleaseStatus.ACTIVE },
                  data: { status: DeploymentReleaseStatus.ROLLED_BACK, supersededAt: nowFail },
                });
                await tx.runtimeOperation.updateMany({
                  where: { id: operation.id },
                  data: { recoveredByOperationId: recoveryOpId },
                });
                await tx.runtimeOperation.create({
                  data: {
                    id: recoveryOpId,
                    runtimeId: runtime.id,
                    projectId: runtime.projectId,
                    requestedByUserId: operation.requestedByUserId,
                    target: DeployTarget.AWS,
                    type: RuntimeOperationType.AUTO_RECOVER,
                    status: RuntimeOperationStatus.SUCCEEDED,
                    phase: 'RECOVERED',
                    idempotencyKey: `aws-auto-recover:${operation.id}:${recoveryGen}`,
                    correlationId: operation.correlationId,
                    preparedDeploymentId: priorHealthy.preparedDeploymentId,
                    artifactId: priorHealthy.artifactId,
                    targetGeneration: recoveryGen,
                    expectedGeneration: generation,
                    sourceReleaseId: failedReleaseId,
                    targetReleaseId: recoveryReleaseId,
                    reason: `Automatic recovery after host Nginx switch failed stabilization (${errDetail.slice(0, 180)}).`,
                    triggerSource: DeploymentReleaseSource.AUTO_RECOVERY,
                    infraEnvironmentId: infraEnv.id,
                    ec2InstanceId: hostState.instanceId,
                    ssmCommandId: startRecoveryStatus.commandId,
                    finishedAt: nowFail,
                  },
                });
                await tx.deploymentRelease.create({
                  data: {
                    id: recoveryReleaseId,
                    projectId: runtime.projectId,
                    target: DeployTarget.AWS,
                    source: DeploymentReleaseSource.AUTO_RECOVERY,
                    status: DeploymentReleaseStatus.ACTIVE,
                    rollbackEligibility: RollbackEligibility.ELIGIBLE,
                    slot: priorHealthy.slot ?? RuntimeSlot.BLUE,
                    generation: recoveryGen,
                    releaseMarker: recoveryMarker,
                    preparedDeploymentId: priorHealthy.preparedDeploymentId,
                    deploymentRunId: priorHealthy.deploymentRunId,
                    artifactId: priorHealthy.artifactId,
                    runtimeOperationId: recoveryOpId,
                    infraEnvironmentId: infraEnv.id,
                    repoFullName: priorHealthy.repoFullName,
                    branch: priorHealthy.branch,
                    commitSha: priorHealthy.commitSha,
                    framework: priorHealthy.framework,
                    configVersion: priorHealthy.configVersion,
                    configSnapshot: priorHealthy.configSnapshot as Prisma.InputJsonValue,
                    variableRefs: priorHealthy.variableRefs as Prisma.InputJsonValue,
                    imageRepository: priorHealthy.imageRepository,
                    imageDigest: priorHealthy.imageDigest,
                    imageReference: priorHealthy.imageReference,
                    containerName: priorHealthy.containerName,
                    internalPort: priorHealthy.internalPort,
                    healthCheckPath: priorHealthy.healthCheckPath,
                    parentReleaseId: priorHealthy.id,
                    activatedAt: nowFail,
                    createdByUserId: operation.requestedByUserId,
                  },
                });
                await tx.deploymentRelease.update({
                  where: { id: failedReleaseId },
                  data: { recoveredToReleaseId: recoveryReleaseId },
                });
                await tx.applicationRuntime.update({
                  where: { id: runtime.id },
                  data: {
                    servingReleaseId: recoveryReleaseId,
                    activeGeneration: recoveryGen,
                    nextGeneration: recoveryGen,
                    autoRecoveryCount: { increment: 1 },
                    lastRecoveryAt: nowFail,
                    lastRecoveryReason: `Recovered to ${priorHealthy.commitSha.slice(0, 7)} after g${generation} failed stabilization.`,
                    lastAttemptOutcome: 'AUTO_RECOVERED',
                    lastErrorCode: 'POST_SWITCH_STABILIZATION_FAILED',
                    lastErrorMessage: errDetail.slice(0, 450),
                  },
                });
              });
              if (ownerProject) {
                await recordAwsAudit(this.prisma, {
                  actorUserId: operation.requestedByUserId,
                  actorType: AuditActorType.SYSTEM,
                  actorLabel: 'aws-runtime-worker',
                  projectId: runtime.projectId,
                  projectName: ownerProject.name,
                  target: DeployTarget.AWS,
                  environmentId: infraEnv.id,
                  action: 'AUTO_RECOVERY_TRIGGERED',
                  decision: AuditDecision.SYSTEM,
                  outcome: AuditOutcome.SUCCEEDED,
                  reasonCode: 'POST_SWITCH_STABILIZATION_FAILED',
                  summary: `AWS g${generation} failed post-switch checks; restored ${priorHealthy.commitSha.slice(0, 7)} on g${recoveryGen}.`,
                  correlationId: operation.correlationId,
                  metadata: { generation, recoveryGen },
                  extraSecrets: secretsToRedact,
                });
                await upsertAwsNotification(
                  this.prisma,
                  {
                    userId: ownerProject.ownerId,
                    projectId: runtime.projectId,
                    deploymentRunId: operation.deploymentRunId,
                    runtimeOperationId: recoveryOpId,
                    severity: NotificationSeverity.WARNING,
                    category: NotificationCategory.ROLLBACK_RESTORED,
                    title: `${ownerProject.name} AWS release automatically recovered to ${priorHealthy.commitSha.slice(0, 7)}`,
                    message: `AWS release g${generation} failed post-switch stabilization; healthy release ${priorHealthy.commitSha.slice(0, 7)} was restored on g${recoveryGen}.`,
                    linkPath: operation.deploymentRunId
                      ? `/projects/${runtime.projectId}/runs/${operation.deploymentRunId}`
                      : `/projects/${runtime.projectId}?tab=monitoring`,
                    dedupeKey: `aws-auto-recover:${recoveryOpId}`,
                    extraSecrets: secretsToRedact,
                  },
                  this.notifyUserNotification,
                );
              }
            }
          }
          if (!autoRecoveredOk && ownerProject) {
            await recordAwsAudit(this.prisma, {
              actorUserId: operation.requestedByUserId,
              actorType: AuditActorType.SYSTEM,
              actorLabel: 'aws-runtime-worker',
              projectId: runtime.projectId,
              projectName: ownerProject.name,
              target: DeployTarget.AWS,
              environmentId: infraEnv.id,
              action: 'AUTO_RECOVERY_FAILED',
              decision: AuditDecision.SYSTEM,
              outcome: AuditOutcome.FAILED,
              reasonCode: 'POST_SWITCH_STABILIZATION_FAILED',
              summary: `AWS release g${generation} failed post-switch stabilization and could not auto-restore prior healthy release.`,
              correlationId: operation.correlationId,
              metadata: { generation },
              extraSecrets: secretsToRedact,
            });
            await upsertAwsNotification(
              this.prisma,
              {
                userId: ownerProject.ownerId,
                projectId: runtime.projectId,
                deploymentRunId: operation.deploymentRunId,
                runtimeOperationId: operation.id,
                severity: NotificationSeverity.CRITICAL,
                category: NotificationCategory.ROLLBACK_FAILED,
                title: `${ownerProject.name} AWS automatic recovery failed`,
                message: `AWS release g${generation} failed stabilization and automatic restoration did not complete.`,
                linkPath: `/projects/${runtime.projectId}?tab=monitoring`,
                dedupeKey: `aws-auto-recover-failed:${operation.id}`,
                extraSecrets: secretsToRedact,
              },
              this.notifyUserNotification,
            );
          }
        }

        throw new AwsHostCheckError(helperCode, errDetail.slice(0, 450));
      }

      const containerId = String(ssmResult.parsedJson.containerId || '');
      const containerName = String(
        ssmResult.parsedJson.containerName ||
          `df-app-${runtime.projectId.replace(/-/g, '').slice(0, 12)}-g${generation}`,
      );
      const localNginxStatus = Number(ssmResult.parsedJson.httpStatus || 200);

      // Phase: EXTERNAL_REACHABILITY
      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: { phase: 'ROUTING' },
      });
      if (operation.deploymentRunId) {
        await this.prisma.deploymentRun.updateMany({
          where: {
            id: operation.deploymentRunId,
            status: DeploymentRunStatus.HEALTH_CHECKING,
          },
          data: { status: DeploymentRunStatus.ROUTING },
        });
      }

      const publicIp = hostState.publicIp;
      const appUrl = publicIp ? `http://${publicIp}` : '';
      const reachability = publicIp
        ? await probePublicNginxEndpoint({
            publicIp,
            healthCheckPath,
            expectedReleaseMarker: releaseMarker,
            allowedIngressCidr: hostState.allowedIngressCidr,
          })
        : {
            reachabilityStatus: 'CLOSED_INGRESS' as const,
            httpStatus: null,
            releaseMarkerMatched: false,
            errorMessage: 'EC2 host has no public IPv4 assigned.',
          };

      const doneAt = new Date();
      const awsReleaseId = crypto.randomUUID();
      const resolvedSlot = (ssmResult.parsedJson?.slot === 'GREEN' ? RuntimeSlot.GREEN : candidateSlot);
      await this.prisma.$transaction(async (tx) => {
        if (runtime.servingReleaseId) {
          await tx.deploymentRelease.updateMany({
            where: { id: runtime.servingReleaseId, status: DeploymentReleaseStatus.ACTIVE },
            data: { status: DeploymentReleaseStatus.RETAINED, supersededAt: doneAt },
          });
        } else {
          await tx.deploymentRelease.updateMany({
            where: { projectId: runtime.projectId, target: DeployTarget.AWS, status: DeploymentReleaseStatus.ACTIVE },
            data: { status: DeploymentReleaseStatus.RETAINED, supersededAt: doneAt },
          });
        }

        await tx.deploymentRelease.create({
          data: {
            id: awsReleaseId,
            projectId: runtime.projectId,
            target: DeployTarget.AWS,
            source: releaseSource,
            status: DeploymentReleaseStatus.ACTIVE,
            rollbackEligibility: RollbackEligibility.ELIGIBLE,
            slot: resolvedSlot,
            generation,
            releaseMarker,
            preparedDeploymentId: prepared.id,
            deploymentRunId: targetRelease?.deploymentRunId ?? operation.deploymentRunId,
            artifactId: artifact.id,
            runtimeOperationId: operation.id,
            awsPublicationId: pubRecord.id,
            infraEnvironmentId: infraEnv.id,
            repoFullName: prepared.repoFullName,
            branch: targetRelease?.branch ?? prepared.branch,
            commitSha: prepared.commitSha,
            framework: snapshot.framework,
            configVersion: targetRelease?.configVersion ?? prepared.configVersion,
            configSnapshot: snapshot as unknown as Prisma.InputJsonValue,
            variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
            imageRepository: published.ecrRepositoryUrl,
            imageDigest: published.destinationDigest,
            imageReference: published.destinationImageRef,
            containerName,
            internalPort,
            healthCheckPath,
            smokeVerified: artifact.smokeTestStatus === 'PASSED',
            scanVerified: true,
            parentReleaseId: targetRelease?.id ?? runtime.servingReleaseId ?? null,
            triggerDeliveryId: operation.triggeredByDeliveryId ?? null,
            webhookIntentId: operation.webhookIntentId ?? null,
            lastHealthHttpStatus: reachability.httpStatus ?? localNginxStatus,
            lastHealthCheckedAt: doneAt,
            activatedAt: doneAt,
            durationMs: Math.max(0, doneAt.getTime() - opStartedMs),
            createdByUserId: operation.requestedByUserId,
          },
        });

        await tx.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            applicationUrl: appUrl,
            desiredState: RuntimeDesiredState.RUNNING,
            observedState: AppRuntimeState.RUNNING,
            activeSlot: resolvedSlot,
            servingReleaseId: awsReleaseId,
            previousHealthyReleaseId:
              runtime.servingReleaseId && runtime.servingReleaseId !== awsReleaseId
                ? runtime.servingReleaseId
                : runtime.previousHealthyReleaseId,
            candidateSlot: null,
            candidateGeneration: null,
            routeGeneration: generation,
            routeVerifiedAt: doneAt,
            routeObservationStatus:
              reachability.reachabilityStatus === 'VERIFIED' ? 'VERIFIED' : 'HOST_LOCAL_ONLY',
            autoRecoveryCount:
              releaseSource !== DeploymentReleaseSource.AUTO_RECOVERY ? 0 : runtime.autoRecoveryCount,
            lastAttemptOutcome: 'PROMOTED',
            activeDeploymentRunId:
              targetRelease?.deploymentRunId ?? operation.deploymentRunId ?? runtime.activeDeploymentRunId,
            activeArtifactId: artifact.id,
            activePreparedDeploymentId: prepared.id,
            activeRepoFullName: prepared.repoFullName,
            activeBranch: targetRelease?.branch ?? prepared.branch,
            activeCommitSha: prepared.commitSha,
            activeFramework: snapshot.framework,
            activeImageDigest: published.destinationDigest,
            activeImageReference: published.destinationImageRef,
            activeConfigVersion: targetRelease?.configVersion ?? prepared.configVersion,
            activeGeneration: generation,
            nextGeneration: Math.max(runtime.nextGeneration, generation),
            currentContainerId: containerId || null,
            currentContainerName: containerName,
            currentNetworkName: 'df_app_net',
            internalPort,
            healthCheckPath,
            healthStatus: RuntimeHealthStatus.HEALTHY,
            lastHealthHttpStatus: reachability.httpStatus ?? localNginxStatus,
            lastHealthCheckedAt: doneAt,
            lastHealthError:
              reachability.reachabilityStatus === 'VERIFIED'
                ? null
                : reachability.errorMessage,
            lastDeployedAt: doneAt,
            stoppedAt: null,
            removedAt: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            infraEnvironmentId: infraEnv.id,
            awsAccountId: activeSession!.accountId,
            awsRegion: activeSession!.region,
            ec2InstanceId: hostState.instanceId,
            publicIp,
            ecrRepositoryUrl: observed.ecrRepositoryUrl ?? null,
            activeReleaseMarker: releaseMarker,
            reachabilityStatus: reachability.reachabilityStatus,
            reachabilityCheckedAt: doneAt,
            reachabilityError: reachability.errorMessage,
            allowedIngressCidr: hostState.allowedIngressCidr,
            ssmDocumentName: observed.ssmDocumentName,
            lastCommandId: ssmResult.commandId,
          },
        });

        if (operation.webhookIntentId) {
          await tx.webhookDeploymentIntent.updateMany({
            where: { id: operation.webhookIntentId },
            data: { status: 'SUCCEEDED', releaseId: awsReleaseId },
          });
        }

        await tx.runtimeOperation.update({
          where: { id: operation.id },
          data: {
            status: RuntimeOperationStatus.SUCCEEDED,
            phase: 'RUNNING',
            targetReleaseId: awsReleaseId,
            finishedAt: doneAt,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });

        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            type: 'AWS_RUNTIME_RUNNING',
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.SUCCEEDED,
            phase: 'RUNNING',
            message:
              reachability.reachabilityStatus === 'VERIFIED'
                ? `Application running on EC2 ${hostState.instanceId} and externally verified at ${appUrl} (HTTP ${reachability.httpStatus}).`
                : `Application container & host Nginx verified healthy on EC2 ${hostState.instanceId} via SSM (reachability: ${reachability.reachabilityStatus}).`,
            metadata: {
              ec2InstanceId: hostState.instanceId,
              ssmCommandId: ssmResult.commandId,
              destinationImageRef: published.destinationImageRef,
              reachabilityStatus: reachability.reachabilityStatus,
              applicationUrl: appUrl || null,
            },
          },
        });

        if (operation.deploymentRunId) {
          await tx.deploymentRun.updateMany({
            where: {
              id: operation.deploymentRunId,
              status: {
                in: [
                  DeploymentRunStatus.STARTING,
                  DeploymentRunStatus.HEALTH_CHECKING,
                  DeploymentRunStatus.ROUTING,
                ],
              },
            },
            data: {
              status: DeploymentRunStatus.RUNNING,
              runningAt: doneAt,
              finishedAt: doneAt,
              claimToken: null,
              leaseExpiresAt: null,
              failureCode: null,
              failureMessage: null,
              failureRetryable: null,
            },
          });
          await tx.deploymentEvent.create({
            data: {
              deploymentRunId: operation.deploymentRunId,
              type: 'RUN_RUNNING',
              level: DeploymentEventLevel.INFO,
              status: DeploymentRunStatus.RUNNING,
              attemptNumber: 1,
              message:
                reachability.reachabilityStatus === 'VERIFIED'
                  ? `AWS deployment succeeded. Verified reachable at ${appUrl}.`
                  : `AWS deployment succeeded on EC2 ${hostState.instanceId} (reachability: ${reachability.reachabilityStatus}).`,
              metadata: {
                applicationUrl: appUrl || null,
                destinationImageRef: published.destinationImageRef,
                reachabilityStatus: reachability.reachabilityStatus,
              },
            },
          });
        }
      });

      if (this.notifyRunEvent && operation.deploymentRunId) {
        await this.notifyRunEvent(operation.deploymentRunId);
      }
      if (this.notifyRuntimeEvent) {
        await this.notifyRuntimeEvent({
          projectId: runtime.projectId,
          runtimeId: runtime.id,
          operationId: operation.id,
        });
      }

      const okProject = await this.findProjectOwner(runtime.projectId);
      if (okProject) {
        await recordAwsAudit(this.prisma, {
          actorUserId: operation.requestedByUserId,
          actorType:
            releaseSource === DeploymentReleaseSource.GITHUB_PUSH
              ? AuditActorType.GITHUB_WEBHOOK
              : AuditActorType.USER,
          actorLabel: releaseSource === DeploymentReleaseSource.GITHUB_PUSH ? 'github-push' : 'owner',
          projectId: runtime.projectId,
          projectName: okProject.name,
          target: DeployTarget.AWS,
          environmentId: infraEnv.id,
          action: isRollback ? 'ROLLBACK_SUCCEEDED' : 'TRAFFIC_SWITCHED',
          decision: AuditDecision.ALLOW,
          outcome: AuditOutcome.SUCCEEDED,
          summary: `Promoted ${prepared.commitSha.slice(0, 7)} to AWS ${resolvedSlot} g${generation} on EC2 ${hostState.instanceId} (${reachability.reachabilityStatus}).`,
          correlationId: operation.correlationId,
          metadata: { generation, slot: resolvedSlot, releaseMarker, reachabilityStatus: reachability.reachabilityStatus },
          extraSecrets: secretsToRedact,
        });
        if (isRollback) {
          await upsertAwsNotification(
            this.prisma,
            {
              userId: okProject.ownerId,
              projectId: runtime.projectId,
              deploymentRunId: targetRelease?.deploymentRunId ?? operation.deploymentRunId,
              runtimeOperationId: operation.id,
              severity: NotificationSeverity.INFO,
              category: NotificationCategory.ROLLBACK_RESTORED,
              title: `${okProject.name} AWS rolled back to ${prepared.commitSha.slice(0, 7)}`,
              message: `Restored retained AWS release ${prepared.commitSha.slice(0, 7)} on ${resolvedSlot} g${generation} without rebuilding.`,
              linkPath: `/projects/${runtime.projectId}?tab=monitoring`,
              dedupeKey: `aws-rollback-restored:${operation.id}`,
              extraSecrets: secretsToRedact,
            },
            this.notifyUserNotification,
          );
        }
      }

      return { outcome: 'succeeded' };
    } catch (err) {
      const code = (err as { code?: string })?.code || 'AWS_RUNTIME_OPERATION_FAILED';
      const safeMsg = redactAwsRuntimeOutput(
        err instanceof Error ? err.message : 'AWS runtime operation failed.',
        secretsToRedact,
      ).slice(0, 600);
      const nowEnd = new Date();
      const hasPriorHealthy =
        runtime.activeGeneration > 0 && runtime.observedState === AppRuntimeState.RUNNING;

      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: RuntimeOperationStatus.FAILED,
          phase: 'FAILED',
          failureCode: code,
          failureMessage: safeMsg,
          finishedAt: nowEnd,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      await this.emitOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'AWS_RUNTIME_FAILED',
        level: DeploymentEventLevel.ERROR,
        status: RuntimeOperationStatus.FAILED,
        phase: 'FAILED',
        message: safeMsg,
        extraSecrets: secretsToRedact,
      });

      if (operation.deploymentRunId) {
        await this.prisma.deploymentRun.updateMany({
          where: {
            id: operation.deploymentRunId,
            status: {
              in: [
                DeploymentRunStatus.STARTING,
                DeploymentRunStatus.HEALTH_CHECKING,
                DeploymentRunStatus.ROUTING,
              ],
            },
          },
          data: {
            status: DeploymentRunStatus.FAILED,
            failureCode: code,
            failureMessage: safeMsg,
            finishedAt: nowEnd,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        await this.emitRunEvent({
          deploymentRunId: operation.deploymentRunId,
          type: 'RUN_FAILED',
          level: DeploymentEventLevel.ERROR,
          status: DeploymentRunStatus.FAILED,
          attemptNumber: 1,
          message: safeMsg,
          extraSecrets: secretsToRedact,
        });
      }

      if (!hasPriorHealthy) {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            observedState: AppRuntimeState.FAILED,
            healthStatus: RuntimeHealthStatus.UNHEALTHY,
            lastErrorCode: code,
            lastErrorMessage: safeMsg,
          },
        });
      } else {
        await this.prisma.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            lastErrorCode: 'AWS_REDEPLOY_CANDIDATE_FAILED',
            lastErrorMessage: `Candidate failed (${safeMsg}); previous healthy generation g${runtime.activeGeneration} remains active.`,
          },
        });
      }

      if (this.notifyRuntimeEvent) {
        await this.notifyRuntimeEvent({
          projectId: runtime.projectId,
          runtimeId: runtime.id,
          operationId: operation.id,
        });
      }

      if (code !== 'POST_SWITCH_STABILIZATION_FAILED') {
        const failProject = await this.findProjectOwner(runtime.projectId);
        if (failProject) {
          const isRollback = operation.type === RuntimeOperationType.ROLLBACK;
          await recordAwsAudit(this.prisma, {
            actorUserId: operation.requestedByUserId,
            actorType: AuditActorType.SYSTEM,
            actorLabel: 'aws-runtime-worker',
            projectId: runtime.projectId,
            projectName: failProject.name,
            target: DeployTarget.AWS,
            environmentId: runtime.infraEnvironmentId,
            action: isRollback ? 'ROLLBACK_FAILED' : 'RELEASE_FAILED_BEFORE_SWITCH',
            decision: AuditDecision.SYSTEM,
            outcome: AuditOutcome.FAILED,
            reasonCode: code,
            summary: hasPriorHealthy
              ? `AWS candidate failed (${safeMsg}); active generation g${runtime.activeGeneration} remains serving.`
              : `AWS runtime operation failed: ${safeMsg}`,
            correlationId: operation.correlationId,
            metadata: { operationId: operation.id, hasPriorHealthy },
            extraSecrets: secretsToRedact,
          });
          await upsertAwsNotification(
            this.prisma,
            {
              userId: failProject.ownerId,
              projectId: runtime.projectId,
              deploymentRunId: operation.deploymentRunId,
              runtimeOperationId: operation.id,
              severity: isRollback || !hasPriorHealthy ? NotificationSeverity.CRITICAL : NotificationSeverity.WARNING,
              category: isRollback ? NotificationCategory.ROLLBACK_FAILED : NotificationCategory.DEPLOYMENT_FAILED,
              title: isRollback
                ? `${failProject.name} AWS rollback failed`
                : hasPriorHealthy
                  ? `${failProject.name} AWS update failed (existing release stays serving)`
                  : `${failProject.name} AWS deployment failed`,
              message: safeMsg,
              linkPath: operation.deploymentRunId
                ? `/projects/${runtime.projectId}/runs/${operation.deploymentRunId}`
                : `/projects/${runtime.projectId}?tab=monitoring`,
              dedupeKey: `aws-op-failed:${operation.id}`,
              extraSecrets: secretsToRedact,
            },
            this.notifyUserNotification,
          );
        }
      }

      return { outcome: 'failed' };
    } finally {
      clearInterval(leaseTimer);
      if (createdEnvParamPath && activeSession) {
        await deleteReleaseEnvParameter({
          config: this.config,
          runner: this.runner,
          session: activeSession,
          paramName: createdEnvParamPath,
        });
      }
      secretsToRedact.fill('');
    }
  }

  private async markOperationCancelled(
    runtime: ApplicationRuntime,
    operation: RuntimeOperation,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.runtimeOperation.update({
      where: { id: operation.id },
      data: {
        status: RuntimeOperationStatus.CANCELLED,
        phase: 'CANCELLED',
        finishedAt: now,
        claimToken: null,
        leaseExpiresAt: null,
      },
    });
    await this.emitOpEvent({
      runtimeId: runtime.id,
      runtimeOperationId: operation.id,
      projectId: runtime.projectId,
      type: 'OPERATION_CANCELLED',
      level: DeploymentEventLevel.WARN,
      status: RuntimeOperationStatus.CANCELLED,
      phase: 'CANCELLED',
      message: 'AWS runtime operation cancelled cleanly.',
    });
  }

  private async handleStopOperation(params: {
    runtime: ApplicationRuntime;
    operation: RuntimeOperation;
    ssmDocumentName: string;
    session: Awaited<ReturnType<typeof verifyAwsRuntimeSession>>;
    hostState: Awaited<ReturnType<typeof inspectAwsHostState>>;
    secretsToRedact: string[];
  }): Promise<{ outcome: string }> {
    const { runtime, operation, ssmDocumentName, session, hostState, secretsToRedact } = params;
    const ssmRes = await sendAndObserveRuntimeSsmCommand({
      config: this.config,
      runner: this.runner,
      session,
      documentName: ssmDocumentName,
      instanceId: hostState.instanceId,
      parameters: {
        Action: 'stop',
        OperationId: operation.id,
        ProjectId: runtime.projectId,
        Generation: String(runtime.activeGeneration),
      },
      secretsToRedact,
      onDispatched: async (commandId, deadline) => {
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { ssmCommandId: commandId, commandDeadlineAt: deadline, phase: 'STOPPING' },
        });
      },
    });

    if (ssmRes.status !== 'Success' || ssmRes.parsedJson?.ok !== true) {
      throw new AwsHostCheckError(
        'AWS_SSM_STOP_FAILED',
        (ssmRes.parsedJson?.message as string | undefined) || ssmRes.stderr || 'Failed to stop AWS application container.',
      );
    }

    const doneAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          desiredState: RuntimeDesiredState.STOPPED,
          observedState: AppRuntimeState.STOPPED,
          healthStatus: RuntimeHealthStatus.UNKNOWN,
          reachabilityStatus: 'HOST_STOPPED',
          reachabilityCheckedAt: doneAt,
          reachabilityError:
            'Application container stopped and Nginx route withdrawn. EC2 instance remains running and continues incurring compute charges until stopped or destroyed.',
          stoppedAt: doneAt,
          lastCommandId: ssmRes.commandId,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      await tx.projectAutomationRule.updateMany({
        where: { projectId: runtime.projectId, target: DeployTarget.AWS, enabled: true },
        data: {
          paused: true,
          pausedAt: doneAt,
          pauseReason: 'Paused automatically when AWS application runtime was stopped.',
        },
      });
      await tx.webhookDeploymentIntent.updateMany({
        where: { projectId: runtime.projectId, target: DeployTarget.AWS, status: 'QUEUED' },
        data: { status: 'CANCELLED', reason: 'Superseded by manual AWS runtime stop.' },
      });
      await tx.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: RuntimeOperationStatus.SUCCEEDED,
          ssmInvocationStatus: ssmRes.status,
          phase: 'STOPPED',
          finishedAt: doneAt,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
    });

    await this.emitOpEvent({
      runtimeId: runtime.id,
      runtimeOperationId: operation.id,
      projectId: runtime.projectId,
      type: 'AWS_RUNTIME_STOPPED',
      level: DeploymentEventLevel.INFO,
      status: RuntimeOperationStatus.SUCCEEDED,
      phase: 'STOPPED',
      message: `Application container stopped and Nginx route withdrawn on EC2 ${hostState.instanceId}. Note: EC2 compute remains running and may incur hourly charges.`,
    });
    await recordAwsAudit(this.prisma, {
      actorUserId: operation.requestedByUserId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId: runtime.projectId,
      target: DeployTarget.AWS,
      environmentId: runtime.infraEnvironmentId,
      action: 'RUNTIME_STOPPED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Stopped AWS runtime on EC2 ${hostState.instanceId} and withdrew route.`,
      correlationId: operation.correlationId,
    });

    return { outcome: 'stopped' };
  }

  private async handleStartOrRestartOperation(params: {
    runtime: ApplicationRuntime;
    operation: RuntimeOperation;
    ssmDocumentName: string;
    session: Awaited<ReturnType<typeof verifyAwsRuntimeSession>>;
    hostState: Awaited<ReturnType<typeof inspectAwsHostState>>;
    secretsToRedact: string[];
  }): Promise<{ outcome: string }> {
    const { runtime, operation, ssmDocumentName, session, hostState, secretsToRedact } = params;
    const action = operation.type === RuntimeOperationType.START ? 'start' : 'restart';
    const ssmRes = await sendAndObserveRuntimeSsmCommand({
      config: this.config,
      runner: this.runner,
      session,
      documentName: ssmDocumentName,
      instanceId: hostState.instanceId,
      parameters: {
        Action: action,
        OperationId: operation.id,
        ProjectId: runtime.projectId,
        Generation: String(runtime.activeGeneration),
      },
      secretsToRedact,
      onDispatched: async (commandId, deadline) => {
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { ssmCommandId: commandId, commandDeadlineAt: deadline, phase: 'STARTING' },
        });
      },
    });

    if (ssmRes.status !== 'Success' || ssmRes.parsedJson?.ok !== true) {
      throw new AwsHostCheckError(
        `AWS_SSM_${action.toUpperCase()}_FAILED`,
        (ssmRes.parsedJson?.message as string | undefined) || ssmRes.stderr || `Failed to ${action} AWS container.`,
      );
    }

    const publicIp = hostState.publicIp;
    const appUrl = publicIp ? `http://${publicIp}` : '';
    const releaseMarker = runtime.activeReleaseMarker || `df-rel-${runtime.projectId.replace(/-/g, '').slice(0, 8)}-g${runtime.activeGeneration}`;
    const reachability = publicIp
      ? await probePublicNginxEndpoint({
          publicIp,
          healthCheckPath: runtime.healthCheckPath || '/',
          expectedReleaseMarker: releaseMarker,
          allowedIngressCidr: hostState.allowedIngressCidr,
        })
      : {
          reachabilityStatus: 'CLOSED_INGRESS' as const,
          httpStatus: null,
          releaseMarkerMatched: false,
          errorMessage: 'EC2 host has no public IPv4 assigned.',
        };

    const doneAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          applicationUrl: appUrl,
          publicIp,
          desiredState: RuntimeDesiredState.RUNNING,
          observedState: AppRuntimeState.RUNNING,
          healthStatus: RuntimeHealthStatus.HEALTHY,
          lastHealthHttpStatus: reachability.httpStatus ?? Number(ssmRes.parsedJson?.httpStatus || 200),
          lastHealthCheckedAt: doneAt,
          lastHealthError: reachability.reachabilityStatus === 'VERIFIED' ? null : reachability.errorMessage,
          reachabilityStatus: reachability.reachabilityStatus,
          reachabilityCheckedAt: doneAt,
          reachabilityError: reachability.errorMessage,
          allowedIngressCidr: hostState.allowedIngressCidr,
          stoppedAt: null,
          lastCommandId: ssmRes.commandId,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      await tx.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: RuntimeOperationStatus.SUCCEEDED,
          ssmInvocationStatus: ssmRes.status,
          phase: 'RUNNING',
          finishedAt: doneAt,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
    });

    await this.emitOpEvent({
      runtimeId: runtime.id,
      runtimeOperationId: operation.id,
      projectId: runtime.projectId,
      type: `AWS_RUNTIME_${action.toUpperCase()}ED`,
      level: DeploymentEventLevel.INFO,
      status: RuntimeOperationStatus.SUCCEEDED,
      phase: 'RUNNING',
      message: `Application ${action} succeeded using existing artifact ${runtime.activeImageDigest?.slice(0, 19) ?? ''} without rebuilding.`,
    });

    return { outcome: action };
  }

  private async handleRemoveOperation(params: {
    runtime: ApplicationRuntime;
    operation: RuntimeOperation;
    ssmDocumentName: string;
    session: Awaited<ReturnType<typeof verifyAwsRuntimeSession>>;
    hostState: Awaited<ReturnType<typeof inspectAwsHostState>>;
    secretsToRedact: string[];
  }): Promise<{ outcome: string }> {
    const { runtime, operation, ssmDocumentName, session, hostState, secretsToRedact } = params;
    const ssmRes = await sendAndObserveRuntimeSsmCommand({
      config: this.config,
      runner: this.runner,
      session,
      documentName: ssmDocumentName,
      instanceId: hostState.instanceId,
      parameters: {
        Action: 'remove',
        OperationId: operation.id,
        ProjectId: runtime.projectId,
        Generation: String(runtime.activeGeneration),
      },
      secretsToRedact,
      onDispatched: async (commandId, deadline) => {
        await this.prisma.runtimeOperation.update({
          where: { id: operation.id },
          data: { ssmCommandId: commandId, commandDeadlineAt: deadline, phase: 'REMOVING' },
        });
      },
    });

    if (ssmRes.status !== 'Success' || ssmRes.parsedJson?.ok !== true) {
      throw new AwsHostCheckError(
        'AWS_SSM_REMOVE_FAILED',
        (ssmRes.parsedJson?.message as string | undefined) || ssmRes.stderr || 'Failed to remove AWS application container.',
      );
    }

    // Best-effort cleanup of any residual release parameters under /deployforge/projects/<projectId>/
    const listParamsRes = await this.runner.exec(
      this.config.awsBin,
      [
        'ssm',
        'get-parameters-by-path',
        '--path',
        `/deployforge/projects/${runtime.projectId}/`,
        '--recursive',
        '--query',
        'Parameters[].Name',
        '--output',
        'json',
      ],
      { env: session.scopedAwsEnv, timeoutMs: 15_000 },
    );
    if (listParamsRes.exitCode === 0) {
      const names = (JSON.parse(listParamsRes.stdout) as string[]) || [];
      for (const name of names.slice(0, 20)) {
        await deleteReleaseEnvParameter({
          config: this.config,
          runner: this.runner,
          session,
          paramName: name,
        });
      }
    }

    const doneAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          applicationUrl: '',
          desiredState: RuntimeDesiredState.REMOVED,
          observedState: AppRuntimeState.REMOVED,
          healthStatus: RuntimeHealthStatus.UNKNOWN,
          currentContainerId: null,
          currentContainerName: null,
          activeReleaseMarker: null,
          reachabilityStatus: 'UNVERIFIED',
          reachabilityCheckedAt: doneAt,
          reachabilityError: null,
          removedAt: doneAt,
          lastCommandId: ssmRes.commandId,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      await tx.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: RuntimeOperationStatus.SUCCEEDED,
          ssmInvocationStatus: ssmRes.status,
          phase: 'REMOVED',
          finishedAt: doneAt,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
    });

    await this.emitOpEvent({
      runtimeId: runtime.id,
      runtimeOperationId: operation.id,
      projectId: runtime.projectId,
      type: 'AWS_RUNTIME_REMOVED',
      level: DeploymentEventLevel.INFO,
      status: RuntimeOperationStatus.SUCCEEDED,
      phase: 'REMOVED',
      message:
        'Removed AWS application container, Nginx route, and ephemeral parameters. Retained ECR images and EC2 infrastructure remain governed separately under Infrastructure.',
    });
    await recordAwsAudit(this.prisma, {
      actorUserId: operation.requestedByUserId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId: runtime.projectId,
      target: DeployTarget.AWS,
      environmentId: runtime.infraEnvironmentId,
      action: 'RUNTIME_REMOVED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Removed AWS application container, Nginx route, and transient parameters on EC2 ${hostState.instanceId}.`,
      correlationId: operation.correlationId,
    });

    return { outcome: 'removed' };
  }

  private async handleRefreshOperation(params: {
    runtime: ApplicationRuntime;
    operation: RuntimeOperation;
    infraEnvId: string;
    ssmDocumentName: string;
    ecrRepositoryUrl: string | null;
    session: Awaited<ReturnType<typeof verifyAwsRuntimeSession>>;
    hostState: Awaited<ReturnType<typeof inspectAwsHostState>>;
    secretsToRedact: string[];
  }): Promise<{ outcome: string }> {
    const { runtime, operation, ssmDocumentName, session, hostState, secretsToRedact } = params;
    const now = new Date();

    if (hostState.instanceState !== 'running') {
      await this.prisma.$transaction(async (tx) => {
        await tx.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            observedState: AppRuntimeState.STOPPED,
            healthStatus: RuntimeHealthStatus.UNKNOWN,
            publicIp: hostState.publicIp,
            applicationUrl: '',
            reachabilityStatus: 'HOST_STOPPED',
            reachabilityCheckedAt: now,
            reachabilityError: `EC2 instance ${hostState.instanceId} is "${hostState.instanceState}". Public links invalidated.`,
          },
        });
        await tx.runtimeOperation.update({
          where: { id: operation.id },
          data: {
            status: RuntimeOperationStatus.SUCCEEDED,
            phase: 'COMPLETED',
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
      });
      await this.emitOpEvent({
        runtimeId: runtime.id,
        runtimeOperationId: operation.id,
        projectId: runtime.projectId,
        type: 'AWS_STATUS_REFRESHED',
        level: DeploymentEventLevel.WARN,
        status: RuntimeOperationStatus.SUCCEEDED,
        phase: 'COMPLETED',
        message: `Refreshed status: EC2 host ${hostState.instanceId} is "${hostState.instanceState}"; stale endpoint invalidated.`,
      });
      return { outcome: 'refreshed_host_stopped' };
    }

    if (hostState.ssmPingStatus !== 'Online') {
      await this.prisma.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          healthStatus: RuntimeHealthStatus.UNHEALTHY,
          reachabilityStatus: 'UNREACHABLE',
          reachabilityCheckedAt: now,
          reachabilityError: `SSM agent is "${hostState.ssmPingStatus}".`,
        },
      });
      await this.prisma.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: RuntimeOperationStatus.SUCCEEDED,
          phase: 'COMPLETED',
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
      return { outcome: 'refreshed_ssm_offline' };
    }

    const statusRes = await sendAndObserveRuntimeSsmCommand({
      config: this.config,
      runner: this.runner,
      session,
      documentName: ssmDocumentName,
      instanceId: hostState.instanceId,
      parameters: {
        Action: 'status',
        OperationId: 'none',
        ProjectId: runtime.projectId,
        Generation: String(runtime.activeGeneration),
      },
      secretsToRedact,
      timeoutMs: 45_000,
    });

    const containerRunning = statusRes.parsedJson?.containerRunning === true;
    const nginxMatched = statusRes.parsedJson?.nginxMarkerMatch === true;
    const nginxHttpStatus = Number(statusRes.parsedJson?.nginxHttpStatus || 0);
    const releaseMarker =
      (statusRes.parsedJson?.releaseMarker as string | undefined) ||
      runtime.activeReleaseMarker ||
      `df-rel-${runtime.projectId.replace(/-/g, '').slice(0, 8)}-g${runtime.activeGeneration}`;

    const ipChanged = Boolean(runtime.publicIp && hostState.publicIp && runtime.publicIp !== hostState.publicIp);
    const publicIp = hostState.publicIp;
    const appUrl = publicIp && containerRunning ? `http://${publicIp}` : '';

    let reachabilityStatus = 'UNVERIFIED';
    let reachabilityError: string | null = null;
    let probeHttpStatus: number | null = nginxHttpStatus || null;

    if (containerRunning && nginxMatched && publicIp) {
      const probe = await probePublicNginxEndpoint({
        publicIp,
        healthCheckPath: runtime.healthCheckPath || '/',
        expectedReleaseMarker: releaseMarker,
        allowedIngressCidr: hostState.allowedIngressCidr,
      });
      reachabilityStatus = probe.reachabilityStatus;
      reachabilityError = probe.errorMessage;
      probeHttpStatus = probe.httpStatus ?? probeHttpStatus;
    } else if (!containerRunning) {
      reachabilityStatus = 'UNREACHABLE';
      reachabilityError = 'Application container is not running on EC2 host.';
    }

    // Also pull bounded logs
    if (containerRunning) {
      const logsRes = await sendAndObserveRuntimeSsmCommand({
        config: this.config,
        runner: this.runner,
        session,
        documentName: ssmDocumentName,
        instanceId: hostState.instanceId,
        parameters: {
          Action: 'logs',
          OperationId: 'none',
          ProjectId: runtime.projectId,
          Generation: String(runtime.activeGeneration),
          LogTail: '120',
        },
        secretsToRedact,
        timeoutMs: 30_000,
      }).catch(() => null);
      if (logsRes?.parsedJson && Array.isArray(logsRes.parsedJson.entries)) {
        const awsSecrets = await this.loadAwsSecretValuesOnly(runtime.projectId);
        await this.persistContainerLogLines({
          runtime,
          containerName: String(logsRes.parsedJson.containerName || runtime.currentContainerName || 'app'),
          entries: logsRes.parsedJson.entries.filter((e): e is string => typeof e === 'string'),
          extraSecrets: [...secretsToRedact, ...awsSecrets],
        });
      }
    }

    const nextObservedState =
      runtime.desiredState === RuntimeDesiredState.STOPPED && !containerRunning
        ? AppRuntimeState.STOPPED
        : containerRunning && nginxMatched
          ? AppRuntimeState.RUNNING
          : AppRuntimeState.UNHEALTHY;

    await this.prisma.$transaction(async (tx) => {
      await tx.applicationRuntime.update({
        where: { id: runtime.id },
        data: {
          observedState: nextObservedState,
          healthStatus:
            containerRunning && nginxMatched
              ? RuntimeHealthStatus.HEALTHY
              : RuntimeHealthStatus.UNHEALTHY,
          lastHealthHttpStatus: probeHttpStatus,
          lastHealthCheckedAt: now,
          lastHealthError: reachabilityStatus === 'VERIFIED' ? null : reachabilityError,
          publicIp,
          applicationUrl: appUrl,
          ecrRepositoryUrl: params.ecrRepositoryUrl ?? runtime.ecrRepositoryUrl,
          reachabilityStatus,
          reachabilityCheckedAt: now,
          reachabilityError: ipChanged
            ? `Public IP changed to ${publicIp}; re-verified (${reachabilityStatus}). ${reachabilityError ?? ''}`.trim()
            : reachabilityError,
          allowedIngressCidr: hostState.allowedIngressCidr,
        },
      });
      await tx.runtimeOperation.update({
        where: { id: operation.id },
        data: {
          status: RuntimeOperationStatus.SUCCEEDED,
          phase: 'COMPLETED',
          finishedAt: now,
          claimToken: null,
          leaseExpiresAt: null,
        },
      });
    });

    await this.emitOpEvent({
      runtimeId: runtime.id,
      runtimeOperationId: operation.id,
      projectId: runtime.projectId,
      type: 'AWS_STATUS_REFRESHED',
      level: DeploymentEventLevel.INFO,
      status: RuntimeOperationStatus.SUCCEEDED,
      phase: 'COMPLETED',
      message: ipChanged
        ? `Detected EC2 public IP change to ${publicIp}; revalidated host & reachability (${reachabilityStatus}).`
        : `Refreshed AWS runtime status (${nextObservedState}, reachability: ${reachabilityStatus}).`,
    });

    return { outcome: 'refreshed' };
  }

  async reconcileAndCollectLogsTick(): Promise<void> {
    if (this.reconciling || !this.config.awsInfraEnabled || !this.config.awsRuntimeEnabled) {
      return;
    }
    this.reconciling = true;
    try {
      const runtimes = await this.prisma.applicationRuntime.findMany({
        where: {
          target: DeployTarget.AWS,
          observedState: { in: [AppRuntimeState.RUNNING, AppRuntimeState.UNHEALTHY] },
        },
      });
      if (runtimes.length === 0) return;

      for (const rt of runtimes) {
        if (!rt.infraEnvironmentId || !rt.ec2InstanceId || !rt.ssmDocumentName) continue;
        const activeOp = await this.prisma.runtimeOperation.findFirst({
          where: {
            runtimeId: rt.id,
            status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
          },
          select: { id: true },
        });
        if (activeOp) continue;

        const infraEnv = await this.prisma.infraEnvironment.findUnique({
          where: { id: rt.infraEnvironmentId },
        });
        if (!infraEnv || infraEnv.status !== InfraEnvironmentStatus.READY) continue;
        const observed = infraEnv.observedResources as { securityGroupId?: string | null; instanceProfileName?: string | null; ecrRepositoryName?: string | null } | null;
        if (!observed?.securityGroupId) continue;

        try {
          const session = await verifyAwsRuntimeSession({
            runner: this.runner,
            config: this.config,
            region: infraEnv.verifiedRegion || infraEnv.region,
            expectedAccountId: infraEnv.verifiedAccountId || infraEnv.accountId,
          });
          const hostState = await inspectAwsHostState({
            config: this.config,
            runner: this.runner,
            session,
            projectId: rt.projectId,
            stackId: infraEnv.stackId,
            instanceId: rt.ec2InstanceId,
            securityGroupId: observed.securityGroupId,
            expectedInstanceProfileName: observed.instanceProfileName ?? null,
            ecrRepositoryName: observed.ecrRepositoryName ?? null,
            secretsToRedact: session.secretsToRedact,
          });

          const now = new Date();
          if (hostState.instanceState !== 'running') {
            await this.prisma.applicationRuntime.update({
              where: { id: rt.id },
              data: {
                observedState: AppRuntimeState.STOPPED,
                healthStatus: RuntimeHealthStatus.UNKNOWN,
                publicIp: hostState.publicIp,
                applicationUrl: '',
                reachabilityStatus: 'HOST_STOPPED',
                reachabilityCheckedAt: now,
                reachabilityError: `EC2 instance state is "${hostState.instanceState}".`,
              },
            });
            continue;
          }

          if (rt.publicIp && hostState.publicIp && rt.publicIp !== hostState.publicIp) {
            // Invalidate stale IP first, then re-probe before re-enabling
            await this.prisma.applicationRuntime.update({
              where: { id: rt.id },
              data: {
                publicIp: hostState.publicIp,
                applicationUrl: `http://${hostState.publicIp}`,
                reachabilityStatus: 'STALE_IP',
                reachabilityCheckedAt: now,
                reachabilityError: `EC2 public IP changed from ${rt.publicIp} to ${hostState.publicIp}; re-probing before confirming.`,
              },
            });
          }

          if (hostState.publicIp && rt.activeReleaseMarker) {
            const probe = await probePublicNginxEndpoint({
              publicIp: hostState.publicIp,
              healthCheckPath: rt.healthCheckPath || '/',
              expectedReleaseMarker: rt.activeReleaseMarker,
              allowedIngressCidr: hostState.allowedIngressCidr,
            });
            await this.prisma.applicationRuntime.update({
              where: { id: rt.id },
              data: {
                publicIp: hostState.publicIp,
                applicationUrl: `http://${hostState.publicIp}`,
                reachabilityStatus: probe.reachabilityStatus,
                reachabilityCheckedAt: now,
                reachabilityError: probe.errorMessage,
                lastHealthCheckedAt: now,
                lastHealthHttpStatus: probe.httpStatus ?? rt.lastHealthHttpStatus,
                allowedIngressCidr: hostState.allowedIngressCidr,
              },
            });
          }

          if (hostState.ssmPingStatus === 'Online') {
            const logsRes = await sendAndObserveRuntimeSsmCommand({
              config: this.config,
              runner: this.runner,
              session,
              documentName: rt.ssmDocumentName,
              instanceId: rt.ec2InstanceId,
              parameters: {
                Action: 'logs',
                OperationId: 'none',
                ProjectId: rt.projectId,
                Generation: String(rt.activeGeneration),
                LogTail: '80',
              },
              secretsToRedact: session.secretsToRedact,
              timeoutMs: 25_000,
            }).catch(() => null);
            if (logsRes?.parsedJson && Array.isArray(logsRes.parsedJson.entries)) {
              const awsSecrets = await this.loadAwsSecretValuesOnly(rt.projectId);
              await this.persistContainerLogLines({
                runtime: rt,
                containerName: rt.currentContainerName || 'app',
                entries: logsRes.parsedJson.entries.filter((e): e is string => typeof e === 'string'),
                extraSecrets: [...session.secretsToRedact, ...awsSecrets],
              });
            }
          }
        } catch {
          // Non-fatal background reconciliation failure
        }
      }
    } finally {
      this.reconciling = false;
    }
  }
}

export function sanitizeRuntimeLogText(raw: string, secrets: string[]): string {
  return redactSensitiveText(redactAwsRuntimeOutput(raw, secrets), secrets);
}
