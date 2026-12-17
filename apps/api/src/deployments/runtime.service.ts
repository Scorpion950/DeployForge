import * as crypto from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import {
  type ApplicationRuntimeDto,
  AWS_RUNTIME_OPERATION_JOB_NAME,
  type AwsArtifactPublicationDto,
  type AwsRuntimeCapabilityDto,
  type AwsRuntimeOperationJobPayload,
  buildLocalRuntimeHostname,
  buildLocalRuntimeUrl,
  type DeployArtifactInput,
  type DeployFromPreparedResponseDto,
  type DeployPreparedInput,
  type DeploymentReleaseDto,
  type InfraEnvironmentConfigDto,
  type InfraEnvironmentDto,
  type InfraObservedResourcesDto,
  type InfraResidualItemDto,
  type LocalRuntimeDetailResponseDto,
  type PendingAwsDeploymentDto,
  type PreparedConfigSnapshotDto,
  type PreparedVariableRefDto,
  redactMetadataJson,
  redactSensitiveText,
  type ReleaseHistoryResponseDto,
  type RetireReleaseInput,
  type RollbackReleaseInput,
  RUNTIME_OPERATION_JOB_NAME,
  RUNTIME_OPERATION_TYPE_LABELS,
  type RuntimeLifecycleActionInput,
  type RuntimeLogEntryDto,
  type RuntimeOperationDto,
  type RuntimeOperationEventDto,
  type RuntimeOperationJobPayload,
  type RuntimeOperationResponseDto,
  validateConfigSnapshotForTarget,
} from '@deployforge/contracts';
import {
  type ApplicationRuntime,
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  type AwsArtifactPublication,
  DeploymentEventLevel,
  DeploymentOutboxStatus,
  type DeploymentRelease,
  DeploymentReleaseSource,
  DeploymentReleaseStatus,
  DeploymentRunStatus,
  DeployTarget,
  type InfraEnvironment,
  InfraEnvironmentStatus,
  type PendingAwsDeployment,
  Prisma,
  RollbackEligibility,
  RuntimeDesiredState,
  type RuntimeLogEntry,
  type RuntimeOperation,
  type RuntimeOperationEvent,
  RuntimeOperationStatus,
  RuntimeOperationType,
  RuntimeSlot,
  VulnerabilityPolicyOutcome,
} from '@deployforge/database';
import { AuditService } from '../audit/audit.service';
import { loadAppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { QueueService } from '../queue/queue.service';
import { DeploymentsService } from './deployments.service';
import { OutboxRelayService } from './outbox-relay.service';

const UuidSchema = z.string().uuid();

const ACTIVE_RUN_DB_STATUSES: DeploymentRunStatus[] = [
  DeploymentRunStatus.QUEUED,
  DeploymentRunStatus.VALIDATING,
  DeploymentRunStatus.BUILD_QUEUED,
  DeploymentRunStatus.BUILDING,
  DeploymentRunStatus.SCANNING,
  DeploymentRunStatus.STARTING,
  DeploymentRunStatus.HEALTH_CHECKING,
  DeploymentRunStatus.ROUTING,
];

function maskAwsAccount(raw: string | null | undefined): string | null {
  if (!raw || raw.length < 4) return null;
  return `********${raw.slice(-4)}`;
}

function maskBucket(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.length <= 8) return `${raw.slice(0, 2)}***`;
  return `${raw.slice(0, 6)}***${raw.slice(-4)}`;
}

@Injectable()
export class RuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RuntimeService.name);
  private unsubscribeInfraEvents: (() => void) | null = null;
  private pendingResumeTimer: NodeJS.Timeout | null = null;
  private isResumingPending = false;
  private destroyed = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(DeploymentsService) private readonly deploymentsService: DeploymentsService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(OutboxRelayService) private readonly outboxRelay: OutboxRelayService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  onModuleInit(): void {
    this.unsubscribeInfraEvents = this.queueService.subscribeToInfraEvents((event) => {
      void this.tryResumePendingAwsDeploymentForEnvironment(event.environmentId).catch(
        () => undefined,
      );
    });

    const config = loadAppConfig();
    if (config.infra.awsEnabled && config.infra.awsRuntimeEnabled) {
      this.pendingResumeTimer = setInterval(() => {
        void this.sweepReadyPendingAwsDeployments().catch(() => undefined);
      }, 5000);
      this.pendingResumeTimer.unref();
    }
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.unsubscribeInfraEvents) {
      this.unsubscribeInfraEvents();
      this.unsubscribeInfraEvents = null;
    }
    if (this.pendingResumeTimer) {
      clearInterval(this.pendingResumeTimer);
      this.pendingResumeTimer = null;
    }
  }

  toApplicationRuntimeDto(record: ApplicationRuntime): ApplicationRuntimeDto {
    return {
      id: record.id,
      projectId: record.projectId,
      target: record.target,
      routeHostname: record.routeHostname,
      routePort: record.routePort,
      applicationUrl: record.applicationUrl,
      desiredState: record.desiredState,
      observedState: record.observedState,
      activeDeploymentRunId: record.activeDeploymentRunId,
      activeArtifactId: record.activeArtifactId,
      activePreparedDeploymentId: record.activePreparedDeploymentId,
      activeRepoFullName: record.activeRepoFullName,
      activeBranch: record.activeBranch,
      activeCommitSha: record.activeCommitSha,
      activeFramework: record.activeFramework,
      activeImageDigest: record.activeImageDigest,
      activeImageReference: record.activeImageReference,
      activeConfigVersion: record.activeConfigVersion,
      activeGeneration: record.activeGeneration,
      nextGeneration: record.nextGeneration,
      activeSlot: record.activeSlot,
      servingReleaseId: record.servingReleaseId,
      previousHealthyReleaseId: record.previousHealthyReleaseId,
      candidateSlot: record.candidateSlot,
      candidateGeneration: record.candidateGeneration,
      routeGeneration: record.routeGeneration,
      routeVerifiedAt: record.routeVerifiedAt?.toISOString() ?? null,
      routeObservationStatus: record.routeObservationStatus,
      autoRecoveryCount: record.autoRecoveryCount,
      lastRecoveryAt: record.lastRecoveryAt?.toISOString() ?? null,
      lastRecoveryReason: record.lastRecoveryReason
        ? redactSensitiveText(record.lastRecoveryReason)
        : null,
      lastAttemptOutcome: record.lastAttemptOutcome,
      currentContainerId: record.currentContainerId,
      currentContainerName: record.currentContainerName,
      currentNetworkName: record.currentNetworkName,
      internalPort: record.internalPort,
      healthCheckPath: record.healthCheckPath,
      healthStatus: record.healthStatus,
      lastHealthHttpStatus: record.lastHealthHttpStatus,
      lastHealthCheckedAt: record.lastHealthCheckedAt?.toISOString() ?? null,
      lastHealthError: record.lastHealthError
        ? redactSensitiveText(record.lastHealthError)
        : null,
      lastDeployedAt: record.lastDeployedAt?.toISOString() ?? null,
      stoppedAt: record.stoppedAt?.toISOString() ?? null,
      removedAt: record.removedAt?.toISOString() ?? null,
      lastErrorCode: record.lastErrorCode,
      lastErrorMessage: record.lastErrorMessage
        ? redactSensitiveText(record.lastErrorMessage)
        : null,
      infraEnvironmentId: record.infraEnvironmentId,
      awsAccountIdMasked: maskAwsAccount(record.awsAccountId),
      awsRegion: record.awsRegion,
      ec2InstanceId: record.ec2InstanceId,
      publicIp: record.publicIp,
      ecrRepositoryUrl: record.ecrRepositoryUrl,
      activeReleaseMarker: record.activeReleaseMarker,
      reachabilityStatus: record.reachabilityStatus,
      reachabilityCheckedAt: record.reachabilityCheckedAt?.toISOString() ?? null,
      reachabilityError: record.reachabilityError
        ? redactSensitiveText(record.reachabilityError)
        : null,
      allowedIngressCidr: record.allowedIngressCidr,
      ssmDocumentName: record.ssmDocumentName,
      lastCommandId: record.lastCommandId,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  toRuntimeOperationDto(record: RuntimeOperation): RuntimeOperationDto {
    return {
      id: record.id,
      runtimeId: record.runtimeId,
      projectId: record.projectId,
      target: record.target,
      type: record.type,
      status: record.status,
      correlationId: record.correlationId,
      preparedDeploymentId: record.preparedDeploymentId,
      deploymentRunId: record.deploymentRunId,
      artifactId: record.artifactId,
      targetGeneration: record.targetGeneration,
      phase: record.phase,
      slot: record.slot,
      expectedGeneration: record.expectedGeneration,
      sourceReleaseId: record.sourceReleaseId,
      targetReleaseId: record.targetReleaseId,
      reason: record.reason,
      triggerSource: record.triggerSource,
      triggeredByDeliveryId: record.triggeredByDeliveryId,
      webhookIntentId: record.webhookIntentId,
      recoveredByOperationId: record.recoveredByOperationId,
      stabilizationPassed: record.stabilizationPassed,
      stabilizationFailed: record.stabilizationFailed,
      drainTimedOut: record.drainTimedOut,
      cancelRequestedAt: record.cancelRequestedAt?.toISOString() ?? null,
      failureCode: record.failureCode,
      failureMessage: record.failureMessage
        ? redactSensitiveText(record.failureMessage)
        : null,
      infraEnvironmentId: record.infraEnvironmentId,
      ec2InstanceId: record.ec2InstanceId,
      ssmDocumentName: record.ssmDocumentName,
      ssmCommandId: record.ssmCommandId,
      ssmInvocationStatus: record.ssmInvocationStatus,
      commandDeadlineAt: record.commandDeadlineAt?.toISOString() ?? null,
      awsArtifactPublicationId: record.awsArtifactPublicationId,
      queuedAt: record.queuedAt.toISOString(),
      startedAt: record.startedAt?.toISOString() ?? null,
      finishedAt: record.finishedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  toRuntimeOperationEventDto(event: RuntimeOperationEvent): RuntimeOperationEventDto {
    return {
      id: event.id,
      seq: event.seq,
      runtimeId: event.runtimeId,
      runtimeOperationId: event.runtimeOperationId,
      type: event.type,
      level: event.level,
      status: event.status,
      phase: event.phase,
      message: redactSensitiveText(event.message),
      metadata: event.metadata
        ? (redactMetadataJson(event.metadata) as Record<string, unknown>)
        : null,
      createdAt: event.createdAt.toISOString(),
    };
  }

  toRuntimeLogEntryDto(entry: RuntimeLogEntry): RuntimeLogEntryDto {
    return {
      id: entry.id,
      seq: entry.seq,
      runtimeId: entry.runtimeId,
      generation: entry.generation,
      containerName: entry.containerName,
      stream: entry.stream,
      lineNumber: entry.lineNumber,
      message: redactSensitiveText(entry.message),
      loggedAt: entry.loggedAt.toISOString(),
      createdAt: entry.createdAt.toISOString(),
    };
  }

  private async checkRunnerAndGatewayHealth(): Promise<{
    runtimeRunnerAvailable: boolean;
    appGatewayAvailable: boolean;
    appGatewayPort: number;
  }> {
    const config = loadAppConfig();
    let runtimeRunnerAvailable: boolean;
    try {
      const res = await fetch(`${config.runtime.runnerUrl}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      runtimeRunnerAvailable = res.ok;
    } catch {
      runtimeRunnerAvailable = false;
    }

    return {
      runtimeRunnerAvailable,
      appGatewayAvailable: runtimeRunnerAvailable,
      appGatewayPort: config.runtime.appGatewayPort,
    };
  }

  private async verifyRegistryManifestExists(
    imageRepository: string,
    imageDigest: string,
  ): Promise<boolean> {
    const config = loadAppConfig();
    try {
      const res = await fetch(
        `${config.build.registryUrl}/v2/${imageRepository}/manifests/${encodeURIComponent(imageDigest)}`,
        {
          method: 'HEAD',
          headers: {
            Accept:
              'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json',
          },
          signal: AbortSignal.timeout(3000),
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  private toInfraEnvSummaryDto(record: InfraEnvironment): InfraEnvironmentDto {
    const config = loadAppConfig();
    const fallbackBucket = record.backendBucket || config.infra.stateBucket;
    return {
      id: record.id,
      projectId: record.projectId,
      provider: record.provider,
      environmentName: record.environmentName,
      stackId: record.stackId,
      status: record.status,
      accountIdMasked: maskAwsAccount(record.accountId),
      region: record.region,
      availabilityZone: record.availabilityZone,
      desiredConfigVersion: record.desiredConfigVersion,
      desiredConfig: (record.desiredConfig as InfraEnvironmentConfigDto | null) ?? null,
      backendBucketMasked: maskBucket(fallbackBucket),
      backendKey: record.backendKey,
      backendRegion: record.backendRegion,
      stateLineage: record.stateLineage,
      stateSerial: record.stateSerial,
      sourceHash: record.sourceHash,
      lockfileHash: record.lockfileHash,
      verifiedAccountIdMasked: maskAwsAccount(record.verifiedAccountId),
      verifiedRegion: record.verifiedRegion,
      verifiedAt: record.verifiedAt?.toISOString() ?? null,
      observedResources: (record.observedResources as InfraObservedResourcesDto | null) ?? null,
      driftDetected: record.driftDetected,
      lastDriftCheckedAt: record.lastDriftCheckedAt?.toISOString() ?? null,
      lastPlanAt: record.lastPlanAt?.toISOString() ?? null,
      lastAppliedAt: record.lastAppliedAt?.toISOString() ?? null,
      destroyedAt: record.destroyedAt?.toISOString() ?? null,
      lastErrorCode: record.lastErrorCode,
      lastErrorMessage: record.lastErrorMessage,
      lastResidualReport: (record.lastResidualReport as InfraResidualItemDto[] | null) ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private toPendingAwsDto(record: PendingAwsDeployment): PendingAwsDeploymentDto {
    return {
      id: record.id,
      projectId: record.projectId,
      preparedDeploymentId: record.preparedDeploymentId,
      infraEnvironmentId: record.infraEnvironmentId,
      linkedInfraPlanId: record.linkedInfraPlanId,
      linkedInfraOperationId: record.linkedInfraOperationId,
      desiredConfigVersion: record.desiredConfigVersion,
      snapshotCommitSha: record.snapshotCommitSha,
      snapshotConfigVersion: record.snapshotConfigVersion,
      status: record.status,
      blockedReason: record.blockedReason,
      resumedDeploymentRunId: record.resumedDeploymentRunId,
      resumedRuntimeOperationId: record.resumedRuntimeOperationId,
      resumedAt: record.resumedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private toAwsPublicationDto(record: AwsArtifactPublication): AwsArtifactPublicationDto {
    return {
      id: record.id,
      projectId: record.projectId,
      artifactId: record.artifactId,
      infraEnvironmentId: record.infraEnvironmentId,
      sourceRegistry: record.sourceRegistry,
      sourceImageRef: record.sourceImageRef,
      sourceImageDigest: record.sourceImageDigest,
      ecrRegistry: record.ecrRegistry,
      ecrRepositoryName: record.ecrRepositoryName,
      ecrRepositoryUrl: record.ecrRepositoryUrl,
      destinationTag: record.destinationTag,
      destinationDigest: record.destinationDigest,
      destinationImageRef: record.destinationImageRef,
      sourcePlatformDigest: record.sourcePlatformDigest,
      configDigest: record.configDigest,
      architecture: record.architecture,
      os: record.os,
      mediaType: record.mediaType,
      sizeBytes: Number(record.sizeBytes),
      reusedExisting: record.reusedExisting,
      status: record.status,
      verifiedAt: record.verifiedAt.toISOString(),
      createdAt: record.createdAt.toISOString(),
    };
  }

  async getAwsRuntimeCapability(): Promise<AwsRuntimeCapabilityDto> {
    const config = loadAppConfig();
    const workerStatus = await this.queueService.getAwsRuntimeWorkerStatus();
    const awsInfraEnabled = config.infra.awsEnabled;
    const awsRuntimeEnabled = config.infra.awsRuntimeEnabled;
    const runtimeProfileConfigured = Boolean(config.infra.awsRuntimeProfile);

    const setupRequirements: string[] = [];
    if (!awsInfraEnabled) {
      setupRequirements.push(
        'Enable opt-in AWS infrastructure mode (INFRA_AWS_ENABLED=true) before provisioning AWS targets.',
      );
    }
    if (!awsRuntimeEnabled) {
      setupRequirements.push(
        'Enable opt-in AWS runtime deployment (AWS_RUNTIME_ENABLED=true) in .env.dev.',
      );
    }
    if (!runtimeProfileConfigured) {
      setupRequirements.push(
        'Configure AWS_RUNTIME_PROFILE backed by short-lived browser session credentials in .local-secrets/aws-session.',
      );
    }
    if (!workerStatus.workerOnline) {
      setupRequirements.push(
        'Start the isolated Compose profile aws-runtime (aws-runtime-worker) so verified AWS deployments can execute.',
      );
    }

    return {
      awsInfraEnabled,
      awsRuntimeEnabled,
      runtimeProfileConfigured,
      workerAlive: workerStatus.workerOnline,
      workerHeartbeatAt: workerStatus.heartbeatAt,
      defaultRegion: config.infra.defaultRegion,
      canDeployToAws:
        awsInfraEnabled &&
        awsRuntimeEnabled &&
        runtimeProfileConfigured &&
        workerStatus.workerOnline &&
        workerStatus.awsRuntimeEnabled,
      setupRequirements,
    };
  }

  private async assertAwsWorkerCapable(): Promise<AwsRuntimeCapabilityDto> {
    const capability = await this.getAwsRuntimeCapability();
    if (!capability.awsInfraEnabled || !capability.awsRuntimeEnabled) {
      throw new ConflictException({
        code: 'AWS_RUNTIME_DISABLED',
        message:
          'AWS deployment execution is disabled on this installation (AWS_RUNTIME_ENABLED=false). Local Mode remains independently usable.',
      });
    }
    if (!capability.runtimeProfileConfigured) {
      throw new ConflictException({
        code: 'AWS_RUNTIME_PROFILE_MISSING',
        message:
          'AWS_RUNTIME_PROFILE is not configured on the platform. Sign in with browser session helpers and configure the scoped runtime profile first.',
      });
    }
    if (!capability.workerAlive) {
      throw new ConflictException({
        code: 'AWS_RUNTIME_WORKER_OFFLINE',
        message:
          'The isolated aws-runtime-worker is offline. Start Compose profile aws-runtime before queueing AWS operations.',
      });
    }
    return capability;
  }

  private async assertAwsHostReady(projectId: string): Promise<{
    capability: AwsRuntimeCapabilityDto;
    env: InfraEnvironment;
    observed: InfraObservedResourcesDto;
  }> {
    const capability = await this.assertAwsWorkerCapable();
    const env = await this.prisma.infraEnvironment.findUnique({ where: { projectId } });

    if (
      !env ||
      env.status === InfraEnvironmentStatus.NOT_CONFIGURED ||
      env.status === InfraEnvironmentStatus.DESTROYED ||
      env.status === InfraEnvironmentStatus.PLANNING ||
      env.status === InfraEnvironmentStatus.AWAITING_APPROVAL ||
      env.status === InfraEnvironmentStatus.APPLYING ||
      env.status === InfraEnvironmentStatus.VERIFYING
    ) {
      throw new ConflictException({
        code: 'AWS_INFRA_NOT_READY',
        message: env
          ? `Project AWS environment is currently "${env.status}". Complete Terraform plan, cost review, approval, and apply before deploying.`
          : 'No AWS infrastructure environment is configured for this project. Configure and apply AWS infrastructure first.',
        details: {
          infraStatus: env?.status ?? 'MISSING',
          canLinkPendingDeploy: Boolean(env),
        },
      });
    }

    if (
      env.status === InfraEnvironmentStatus.DRIFTED ||
      env.status === InfraEnvironmentStatus.NEEDS_RECONCILIATION ||
      env.driftDetected ||
      env.status !== InfraEnvironmentStatus.READY
    ) {
      throw new ConflictException({
        code: 'AWS_INFRA_NOT_READY',
        message: `AWS infrastructure is in state "${env.status}"${env.driftDetected ? ' with external drift detected' : ''}. Reconcile or inspect infrastructure before deploying.`,
        details: {
          infraStatus: env.status,
          canLinkPendingDeploy: false,
        },
      });
    }

    const observed = env.observedResources as InfraObservedResourcesDto | null;
    if (
      !env.verifiedAccountId ||
      !env.verifiedRegion ||
      !observed?.instanceId ||
      !observed.ecrRepositoryUrl ||
      !observed.ssmDocumentName
    ) {
      throw new ConflictException({
        code: 'AWS_INFRA_NOT_READY',
        message:
          'Provisioned AWS infrastructure is missing verified EC2, ECR, or SSM document outputs. Run drift check or reconcile infrastructure.',
        details: { infraStatus: env.status, canLinkPendingDeploy: false },
      });
    }

    if (observed.instanceState !== 'running') {
      throw new ConflictException({
        code: 'AWS_EC2_STOPPED',
        message: `Target EC2 instance ${observed.instanceId} is in state "${observed.instanceState ?? 'unknown'}". DeployForge will not implicitly start stopped compute.`,
      });
    }

    if (observed.ssmPingStatus !== 'Online') {
      throw new ConflictException({
        code: 'AWS_SSM_OFFLINE',
        message: `SSM agent on ${observed.instanceId} is "${observed.ssmPingStatus ?? 'Unknown'}" instead of Online. Verify outbound HTTPS and IAM instance profile.`,
      });
    }

    if (observed.bootstrapVerified !== true) {
      throw new ConflictException({
        code: 'AWS_HOST_BOOTSTRAP_INCOMPLETE',
        message:
          observed.bootstrapError ||
          'EC2 host bootstrap verification did not pass (Docker, Nginx, SSM agent >= 3.3.2746.0, or helper missing). Run reconciliation/apply to complete bootstrap.',
      });
    }

    return { capability, env, observed };
  }

  private async findEligibleReusableArtifact(params: {
    projectId: string;
    preparedRepoFullName: string;
    preparedCommitSha: string;
    preparedTarget: DeployTarget;
    preparedConfigVersion: number;
    snapshot: PreparedConfigSnapshotDto;
    preparedVariableRefs: PreparedVariableRefDto[];
  }) {
    const candidates = await this.prisma.buildArtifact.findMany({
      where: {
        projectId: params.projectId,
        repoFullName: params.preparedRepoFullName,
        commitSha: params.preparedCommitSha,
        retained: true,
        smokeTestStatus: 'PASSED',
      },
      include: {
        deploymentRun: { include: { preparedDeployment: true } },
        scanResults: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    for (const candidate of candidates) {
      const scan = candidate.scanResults[0];
      if (!scan || scan.policyOutcome !== VulnerabilityPolicyOutcome.PASSED) {
        continue;
      }

      const candPrepared = candidate.deploymentRun.preparedDeployment;
      const candSnap = candPrepared.configSnapshot as unknown as PreparedConfigSnapshotDto;

      const sameBuildShape =
        candSnap.framework === params.snapshot.framework &&
        candSnap.repoRoot === params.snapshot.repoRoot &&
        (candSnap.buildCommand ?? null) === (params.snapshot.buildCommand ?? null) &&
        (candSnap.outputDirectory ?? null) === (params.snapshot.outputDirectory ?? null) &&
        (candSnap.startCommand ?? null) === (params.snapshot.startCommand ?? null) &&
        (candSnap.dockerfilePath ?? null) === (params.snapshot.dockerfilePath ?? null);

      if (!sameBuildShape) {
        continue;
      }

      if (params.snapshot.framework === 'REACT_VITE') {
        const candViteRefs = (candPrepared.variableRefs as unknown as PreparedVariableRefDto[]).filter(
          (v) => v.key.startsWith('VITE_'),
        );
        const targetViteRefs = params.preparedVariableRefs.filter((v) =>
          v.key.startsWith('VITE_'),
        );
        const viteMatch =
          candViteRefs.length === targetViteRefs.length &&
          candViteRefs.every((cv) =>
            targetViteRefs.some((tv) => tv.key === cv.key && tv.version === cv.version),
          );
        if (!viteMatch) {
          continue;
        }
      }

      const existsInRegistry = await this.verifyRegistryManifestExists(
        candidate.imageRepository,
        candidate.imageDigest,
      );
      if (existsInRegistry) {
        return candidate;
      }
    }

    return null;
  }

  private async sweepReadyPendingAwsDeployments(): Promise<void> {
    if (this.destroyed || this.isResumingPending) return;
    this.isResumingPending = true;
    try {
      const waiting = await this.prisma.pendingAwsDeployment.findMany({
        where: { status: 'WAITING_FOR_INFRA' },
        select: { infraEnvironmentId: true },
        distinct: ['infraEnvironmentId'],
        take: 10,
      });
      for (const row of waiting) {
        await this.tryResumePendingAwsDeploymentForEnvironment(row.infraEnvironmentId);
      }
    } finally {
      this.isResumingPending = false;
    }
  }

  async tryResumePendingAwsDeploymentForEnvironment(infraEnvironmentId: string): Promise<void> {
    if (this.destroyed) return;
    const config = loadAppConfig();
    if (!config.infra.awsEnabled || !config.infra.awsRuntimeEnabled) {
      return;
    }

    const pending = await this.prisma.pendingAwsDeployment.findFirst({
      where: {
        infraEnvironmentId,
        status: 'WAITING_FOR_INFRA',
      },
      include: {
        infraEnvironment: true,
        preparedDeployment: true,
        project: {
          include: {
            repository: true,
          },
        },
      },
    });
    if (!pending) return;

    const env = pending.infraEnvironment;
    if (
      env.status === InfraEnvironmentStatus.FAILED ||
      env.status === InfraEnvironmentStatus.DESTROYED ||
      env.status === InfraEnvironmentStatus.NEEDS_RECONCILIATION
    ) {
      await this.prisma.pendingAwsDeployment.updateMany({
        where: { id: pending.id, status: 'WAITING_FOR_INFRA' },
        data: {
          status: 'BLOCKED',
          blockedReason:
            env.lastErrorMessage ||
            `Infrastructure provisioning ended in state "${env.status}". Review infrastructure before deploying.`,
        },
      });
      return;
    }

    if (env.status !== InfraEnvironmentStatus.READY) {
      return;
    }

    // Recheck snapshot, config version, worker viability, and authorization before single-use resume
    if (pending.desiredConfigVersion !== env.desiredConfigVersion) {
      await this.prisma.pendingAwsDeployment.updateMany({
        where: { id: pending.id, status: 'WAITING_FOR_INFRA' },
        data: {
          status: 'BLOCKED',
          blockedReason:
            'Infrastructure configuration changed before provisioning completed. Request a fresh reviewed deployment.',
        },
      });
      return;
    }

    const authCheck = await this.deploymentsService.isRepositoryAuthorizedForBuild(
      pending.preparedDeployment.repoFullName,
    );
    const repoMatches =
      Boolean(pending.project.repository) &&
      pending.project.repository!.githubRepoId === pending.preparedDeployment.githubRepoId &&
      Boolean(pending.project.repository!.installationId);
    if (!authCheck.authorized || !repoMatches) {
      await this.prisma.pendingAwsDeployment.updateMany({
        where: { id: pending.id, status: 'WAITING_FOR_INFRA' },
        data: {
          status: 'BLOCKED',
          blockedReason:
            (!authCheck.authorized ? authCheck.reason : null) ||
            'GitHub repository authorization is no longer valid.',
        },
      });
      return;
    }

    const observed = env.observedResources as InfraObservedResourcesDto | null;
    if (
      observed?.bootstrapVerified !== true ||
      observed.instanceState !== 'running' ||
      observed.ssmPingStatus !== 'Online'
    ) {
      return;
    }

    try {
      const response = await this.deployFromPrepared(
        pending.userId,
        pending.projectId,
        {
          preparedDeploymentId: pending.preparedDeploymentId,
          idempotencyKey: `resume-${pending.id}`,
        },
      );
      await this.prisma.pendingAwsDeployment.updateMany({
        where: { id: pending.id, status: 'WAITING_FOR_INFRA' },
        data: {
          status: 'RESUMED',
          resumedDeploymentRunId: response.run.id,
          resumedRuntimeOperationId: response.operation.id,
          resumedAt: new Date(),
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unable to resume AWS deployment.';
      await this.prisma.pendingAwsDeployment.updateMany({
        where: { id: pending.id, status: 'WAITING_FOR_INFRA' },
        data: {
          status: 'BLOCKED',
          blockedReason: msg.slice(0, 400),
        },
      });
    }
  }

  async getRuntimeDetail(
    userId: string,
    projectId: string,
    target: DeployTarget = DeployTarget.LOCAL,
  ): Promise<LocalRuntimeDetailResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const infra = await this.checkRunnerAndGatewayHealth();

    const [runtime, awsCapability, infraEnv, pendingAws, latestAwsPub] = await Promise.all([
      this.prisma.applicationRuntime.findUnique({
        where: {
          projectId_target: {
            projectId,
            target,
          },
        },
      }),
      target === DeployTarget.AWS ? this.getAwsRuntimeCapability() : Promise.resolve(undefined),
      target === DeployTarget.AWS
        ? this.prisma.infraEnvironment.findUnique({ where: { projectId } })
        : Promise.resolve(null),
      target === DeployTarget.AWS
        ? this.prisma.pendingAwsDeployment.findFirst({
            where: { projectId },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve(null),
      target === DeployTarget.AWS
        ? this.prisma.awsArtifactPublication.findFirst({
            where: { projectId, status: { not: 'DELETED' } },
            orderBy: { createdAt: 'desc' },
          })
        : Promise.resolve(null),
    ]);

    const awsExtras =
      target === DeployTarget.AWS
        ? {
            awsCapability,
            infraEnvironment: infraEnv ? this.toInfraEnvSummaryDto(infraEnv) : null,
            pendingAwsDeployment: pendingAws ? this.toPendingAwsDto(pendingAws) : null,
            latestAwsPublication: latestAwsPub ? this.toAwsPublicationDto(latestAwsPub) : null,
          }
        : {};

    if (!runtime) {
      return {
        runtime: null,
        activeOperation: null,
        recentOperations: [],
        events: [],
        logs: [],
        ...infra,
        ...awsExtras,
      };
    }

    const [recentOperations, events, logs, servingRelease, previousHealthyRelease] =
      await Promise.all([
        this.prisma.runtimeOperation.findMany({
          where: { runtimeId: runtime.id },
          orderBy: { createdAt: 'desc' },
          take: 15,
        }),
        this.prisma.runtimeOperationEvent.findMany({
          where: { runtimeId: runtime.id },
          orderBy: { seq: 'asc' },
          take: 250,
        }),
        this.prisma.runtimeLogEntry.findMany({
          where: { runtimeId: runtime.id },
          orderBy: { seq: 'desc' },
          take: 400,
        }),
        runtime.servingReleaseId
          ? this.prisma.deploymentRelease.findUnique({ where: { id: runtime.servingReleaseId } })
          : Promise.resolve(null),
        runtime.previousHealthyReleaseId
          ? this.prisma.deploymentRelease.findUnique({
              where: { id: runtime.previousHealthyReleaseId },
            })
          : Promise.resolve(null),
      ]);

    const activeOperation =
      recentOperations.find(
        (op) =>
          op.status === RuntimeOperationStatus.QUEUED ||
          op.status === RuntimeOperationStatus.IN_PROGRESS,
      ) ?? null;

    return {
      runtime: this.toApplicationRuntimeDto(runtime),
      activeOperation: activeOperation ? this.toRuntimeOperationDto(activeOperation) : null,
      recentOperations: recentOperations.map((op) => this.toRuntimeOperationDto(op)),
      events: events.map((ev) => this.toRuntimeOperationEventDto(ev)),
      logs: [...logs].reverse().map((l) => this.toRuntimeLogEntryDto(l)),
      ...infra,
      ...awsExtras,
      servingRelease: servingRelease
        ? this.toDeploymentReleaseDto(servingRelease, runtime.servingReleaseId)
        : null,
      previousHealthyRelease: previousHealthyRelease
        ? this.toDeploymentReleaseDto(previousHealthyRelease, runtime.servingReleaseId)
        : null,
    };
  }

  toDeploymentReleaseDto(
    record: DeploymentRelease,
    servingReleaseId: string | null | undefined,
    extraBlockedReason?: string | null,
  ): DeploymentReleaseDto {
    let blockedReason: string | null = extraBlockedReason ?? null;
    if (!blockedReason) {
      if (record.id === servingReleaseId || record.status === DeploymentReleaseStatus.ACTIVE) {
        blockedReason = 'Currently serving release.';
      } else if (record.rollbackEligibility !== RollbackEligibility.ELIGIBLE) {
        blockedReason =
          record.retiredReason ||
          `Release is marked ${record.rollbackEligibility.toLowerCase()} for rollback.`;
      } else if (
        record.status === DeploymentReleaseStatus.FAILED_BEFORE_SWITCH ||
        record.status === DeploymentReleaseStatus.FAILED_AFTER_SWITCH ||
        record.status === DeploymentReleaseStatus.RETIRED
      ) {
        blockedReason = `Failed or retired releases (${record.status}) cannot be restored.`;
      } else if (!record.artifactId || !record.preparedDeploymentId) {
        blockedReason = 'Missing verified build artifact or immutable snapshot evidence.';
      }
    }

    return {
      id: record.id,
      projectId: record.projectId,
      target: record.target,
      source: record.source,
      status: record.status,
      rollbackEligibility: record.rollbackEligibility,
      slot: record.slot,
      generation: record.generation,
      releaseMarker: record.releaseMarker,
      preparedDeploymentId: record.preparedDeploymentId,
      deploymentRunId: record.deploymentRunId,
      artifactId: record.artifactId,
      runtimeOperationId: record.runtimeOperationId,
      awsPublicationId: record.awsPublicationId,
      infraEnvironmentId: record.infraEnvironmentId,
      repoFullName: record.repoFullName,
      branch: record.branch,
      commitSha: record.commitSha,
      framework: record.framework,
      configVersion: record.configVersion,
      internalPort: record.internalPort,
      healthCheckPath: record.healthCheckPath,
      imageRepository: record.imageRepository,
      imageDigest: record.imageDigest,
      imageReference: record.imageReference,
      containerName: record.containerName,
      smokeVerified: record.smokeVerified,
      scanVerified: record.scanVerified,
      parentReleaseId: record.parentReleaseId,
      recoveredToReleaseId: record.recoveredToReleaseId,
      triggerDeliveryId: record.triggerDeliveryId,
      webhookIntentId: record.webhookIntentId,
      failureClassification: record.failureClassification,
      failureReason: record.failureReason,
      lastHealthHttpStatus: record.lastHealthHttpStatus,
      lastHealthCheckedAt: record.lastHealthCheckedAt?.toISOString() ?? null,
      activatedAt: record.activatedAt?.toISOString() ?? null,
      supersededAt: record.supersededAt?.toISOString() ?? null,
      durationMs: record.durationMs,
      retiredAt: record.retiredAt?.toISOString() ?? null,
      retiredReason: record.retiredReason,
      rollbackBlockedReason: blockedReason,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  async listReleases(
    userId: string,
    projectId: string,
    target: DeployTarget = DeployTarget.LOCAL,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ReleaseHistoryResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const limit = Math.min(50, Math.max(1, options.limit ?? 20));

    const [runtime, totalCount, rows] = await Promise.all([
      this.prisma.applicationRuntime.findUnique({
        where: { projectId_target: { projectId, target } },
      }),
      this.prisma.deploymentRelease.count({ where: { projectId, target } }),
      this.prisma.deploymentRelease.findMany({
        where: { projectId, target },
        orderBy: [{ generation: 'desc' }, { createdAt: 'desc' }],
        take: limit + 1,
        ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      }),
    ]);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1]!.id : null;

    const artifactIds = Array.from(
      new Set(pageRows.map((r) => r.artifactId).filter((v): v is string => Boolean(v))),
    );
    const artifacts =
      artifactIds.length > 0
        ? await this.prisma.buildArtifact.findMany({
            where: { id: { in: artifactIds } },
            select: { id: true, retained: true },
          })
        : [];
    const retainedMap = new Map(artifacts.map((a) => [a.id, a.retained]));

    const dtos = pageRows.map((row) => {
      let extraReason: string | null = null;
      if (row.artifactId && retainedMap.get(row.artifactId) === false) {
        extraReason = 'Retained build artifact is no longer available in the registry.';
      }
      return this.toDeploymentReleaseDto(row, runtime?.servingReleaseId ?? null, extraReason);
    });

    const serving = runtime?.servingReleaseId
      ? dtos.find((d) => d.id === runtime.servingReleaseId) ?? null
      : null;

    return {
      servingRelease: serving,
      releases: dtos,
      nextCursor,
      totalCount,
    };
  }

  async rollbackToRelease(
    userId: string,
    projectId: string,
    releaseId: string,
    input: RollbackReleaseInput,
  ): Promise<RuntimeOperationResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(releaseId).success) {
      throw new NotFoundException({
        code: 'RELEASE_NOT_FOUND',
        message: 'Release record was not found.',
      });
    }

    const release = await this.prisma.deploymentRelease.findFirst({
      where: { id: releaseId, projectId },
    });
    if (!release) {
      throw new NotFoundException({
        code: 'RELEASE_NOT_FOUND',
        message: 'Release record does not exist in this project.',
      });
    }
    if (input.target && input.target !== release.target) {
      throw new BadRequestException({
        code: 'TARGET_MISMATCH',
        message: `Release g${release.generation} belongs to ${release.target}, not ${input.target}.`,
      });
    }
    if (release.rollbackEligibility !== RollbackEligibility.ELIGIBLE) {
      throw new ConflictException({
        code: 'RELEASE_NOT_ELIGIBLE',
        message:
          release.retiredReason ||
          `Release g${release.generation} is marked ${release.rollbackEligibility} and cannot be restored.`,
      });
    }
    if (
      release.status === DeploymentReleaseStatus.FAILED_BEFORE_SWITCH ||
      release.status === DeploymentReleaseStatus.FAILED_AFTER_SWITCH ||
      release.status === DeploymentReleaseStatus.RETIRED
    ) {
      throw new ConflictException({
        code: 'RELEASE_NOT_RESTORABLE',
        message: `Release g${release.generation} status "${release.status}" cannot be rolled back to.`,
      });
    }
    if (!release.artifactId || !release.preparedDeploymentId) {
      throw new ConflictException({
        code: 'RELEASE_INCOMPLETE_EVIDENCE',
        message: 'This release lacks immutable artifact or snapshot provenance required for safe rollback.',
      });
    }

    const [artifact, prepared, repoAuth] = await Promise.all([
      this.prisma.buildArtifact.findFirst({
        where: { id: release.artifactId, projectId },
        include: { scanResults: { orderBy: { createdAt: 'desc' }, take: 1 } },
      }),
      this.prisma.preparedDeployment.findFirst({
        where: { id: release.preparedDeploymentId, projectId },
      }),
      this.deploymentsService.isRepositoryAuthorizedForBuild(release.repoFullName),
    ]);

    if (!artifact || !prepared || !artifact.retained) {
      throw new ConflictException({
        code: 'ARTIFACT_NOT_AVAILABLE',
        message: 'Retained OCI image or prepared snapshot for this release is no longer available.',
      });
    }
    if (artifact.imageDigest !== release.imageDigest) {
      throw new ConflictException({
        code: 'ARTIFACT_DIGEST_MISMATCH',
        message: 'Artifact digest mismatch against immutable release record.',
      });
    }
    const scan = artifact.scanResults[0];
    if (!scan || scan.policyOutcome !== VulnerabilityPolicyOutcome.PASSED || artifact.smokeTestStatus !== 'PASSED') {
      throw new ConflictException({
        code: 'ARTIFACT_VERIFICATION_MISSING',
        message: 'Selected release image does not have passing security scan and smoke verification.',
      });
    }
    if (!repoAuth.authorized) {
      throw new ForbiddenException({
        code: 'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        message: repoAuth.reason || `Repository "${release.repoFullName}" is no longer authorized.`,
      });
    }

    const target = release.target;
    if (target === DeployTarget.AWS) {
      await this.assertAwsHostReady(projectId);
    } else {
      const manifestOk = await this.verifyRegistryManifestExists(
        artifact.imageRepository,
        artifact.imageDigest,
      );
      if (!manifestOk) {
        throw new ConflictException({
          code: 'ARTIFACT_MANIFEST_MISSING',
          message: `OCI manifest ${artifact.imageDigest} is no longer in local registry "${artifact.imageRepository}".`,
        });
      }
    }

    const correlationId = crypto.randomUUID();
    const now = new Date();
    let opResult: { operationId: string; runtimeId: string; created: boolean };
    try {
      opResult = await this.prisma.$transaction(async (tx) => {
        const prevOp = await tx.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (prevOp) {
          return { operationId: prevOp.id, runtimeId: prevOp.runtimeId, created: false };
        }

        const runtime = await tx.applicationRuntime.findUnique({
          where: { projectId_target: { projectId, target } },
        });
        if (!runtime) {
          throw new NotFoundException({
            code: 'RUNTIME_NOT_FOUND',
            message: `No ${target} runtime initialized for this project.`,
          });
        }
        if (runtime.activeGeneration !== input.expectedCurrentGeneration) {
          throw new ConflictException({
            code: 'STALE_GENERATION',
            message: `Runtime generation changed on the server (currently g${runtime.activeGeneration}, expected g${input.expectedCurrentGeneration}). Refresh and confirm again.`,
          });
        }
        if (runtime.servingReleaseId === release.id && runtime.observedState === AppRuntimeState.RUNNING) {
          throw new ConflictException({
            code: 'ALREADY_SERVING_RELEASE',
            message: `Release g${release.generation} (${release.commitSha.slice(0, 7)}) is already serving.`,
          });
        }

        const [activeRun, activeOp, activeInfraOp] = await Promise.all([
          tx.deploymentRun.findFirst({
            where: { projectId, status: { in: ACTIVE_RUN_DB_STATUSES } },
            select: { id: true },
          }),
          tx.runtimeOperation.findFirst({
            where: {
              projectId,
              target,
              status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
            },
            select: { id: true },
          }),
          tx.infraOperation.findFirst({
            where: {
              projectId,
              status: { in: ['QUEUED', 'IN_PROGRESS'] },
            },
            select: { id: true },
          }),
        ]);
        if (activeRun || activeOp || activeInfraOp) {
          throw new ConflictException({
            code: 'ACTIVE_OPERATION_EXISTS',
            message: 'Another deployment, runtime operation, or infrastructure mutation is already in progress.',
          });
        }

        const nextGen = Math.max(runtime.activeGeneration, runtime.nextGeneration) + 1;
        const nextSlot =
          runtime.activeSlot === RuntimeSlot.BLUE ? RuntimeSlot.GREEN : RuntimeSlot.BLUE;

        await tx.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            desiredState: RuntimeDesiredState.RUNNING,
            nextGeneration: nextGen,
            lastErrorCode: null,
            lastErrorMessage: null,
          },
        });

        await tx.projectAutomationRule.updateMany({
          where: { projectId, target, enabled: true },
          data: {
            paused: true,
            pausedAt: now,
            pauseReason: `Paused automatically on manual rollback to g${release.generation} (${release.commitSha.slice(0, 7)}).`,
          },
        });
        await tx.webhookDeploymentIntent.updateMany({
          where: { projectId, target, status: 'QUEUED' },
          data: { status: 'CANCELLED', reason: 'Cancelled due to manual rollback.' },
        });
        if (target === DeployTarget.AWS) {
          await tx.pendingAwsDeployment.updateMany({
            where: { projectId, status: 'WAITING_FOR_INFRA' },
            data: { status: 'CANCELLED', blockedReason: 'Cancelled due to manual AWS rollback.' },
          });
        }

        const op = await tx.runtimeOperation.create({
          data: {
            runtimeId: runtime.id,
            projectId,
            requestedByUserId: userId,
            target,
            type: RuntimeOperationType.ROLLBACK,
            status: RuntimeOperationStatus.QUEUED,
            idempotencyKey: input.idempotencyKey,
            correlationId,
            preparedDeploymentId: release.preparedDeploymentId,
            deploymentRunId: release.deploymentRunId,
            artifactId: release.artifactId,
            targetGeneration: nextGen,
            slot: nextSlot,
            expectedGeneration: runtime.activeGeneration,
            sourceReleaseId: runtime.servingReleaseId,
            targetReleaseId: release.id,
            reason: input.reason,
            triggerSource: DeploymentReleaseSource.ROLLBACK,
            phase: 'QUEUED',
            ...(target === DeployTarget.AWS
              ? {
                  infraEnvironmentId: runtime.infraEnvironmentId,
                  ec2InstanceId: runtime.ec2InstanceId,
                  ssmDocumentName: runtime.ssmDocumentName,
                }
              : {}),
          },
        });

        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: runtime.id,
            runtimeOperationId: op.id,
            type: 'ROLLBACK_QUEUED',
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.QUEUED,
            phase: 'QUEUED',
            message: `Queued manual rollback to release g${release.generation} (${release.commitSha.slice(0, 7)}, digest ${release.imageDigest.slice(0, 19)}) on new generation g${nextGen}.`,
          },
        });

        if (target === DeployTarget.AWS) {
          const payload: AwsRuntimeOperationJobPayload = {
            kind: 'AWS_RUNTIME_OPERATION',
            runtimeOperationId: op.id,
            runtimeId: runtime.id,
            projectId,
            type: RuntimeOperationType.ROLLBACK,
            expectedGeneration: runtime.activeGeneration,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: op.id,
              jobId: `aws-op-${op.id}`,
              jobName: AWS_RUNTIME_OPERATION_JOB_NAME,
              payload: payload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        } else {
          const payload: RuntimeOperationJobPayload = {
            kind: 'RUNTIME_OPERATION',
            runtimeOperationId: op.id,
            runtimeId: runtime.id,
            projectId,
            type: RuntimeOperationType.ROLLBACK,
            expectedGeneration: runtime.activeGeneration,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: op.id,
              jobId: `op-${op.id}`,
              jobName: RUNTIME_OPERATION_JOB_NAME,
              payload: payload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        }

        return { operationId: op.id, runtimeId: runtime.id, created: true };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
          message: 'Another runtime operation is already queued or running.',
        });
      }
      throw err;
    }

    if (opResult.created) {
      await this.outboxRelay.publishOperationNow(opResult.operationId).catch(() => false);
      await this.queueService
        .publishRuntimeEventHint({
          projectId,
          runtimeId: opResult.runtimeId,
          operationId: opResult.operationId,
        })
        .catch(() => undefined);
      await this.auditService.record({
        actorUserId: userId,
        actorType: AuditActorType.USER,
        actorLabel: 'owner',
        projectId,
        target,
        action: 'ROLLBACK_REQUESTED',
        decision: AuditDecision.ALLOW,
        outcome: AuditOutcome.SUCCEEDED,
        summary: `Requested manual rollback to retained release ${releaseId}.`,
        correlationId: opResult.operationId,
        metadata: { releaseId, operationId: opResult.operationId },
      });
    }

    const [runtime, operation] = await Promise.all([
      this.prisma.applicationRuntime.findUniqueOrThrow({ where: { id: opResult.runtimeId } }),
      this.prisma.runtimeOperation.findUniqueOrThrow({ where: { id: opResult.operationId } }),
    ]);

    return {
      runtime: this.toApplicationRuntimeDto(runtime),
      operation: this.toRuntimeOperationDto(operation),
    };
  }

  async retireReleaseEligibility(
    userId: string,
    projectId: string,
    releaseId: string,
    input: RetireReleaseInput,
  ): Promise<DeploymentReleaseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(releaseId).success) {
      throw new NotFoundException({
        code: 'RELEASE_NOT_FOUND',
        message: 'Release record not found.',
      });
    }

    const release = await this.prisma.deploymentRelease.findFirst({
      where: { id: releaseId, projectId },
    });
    if (!release) {
      throw new NotFoundException({
        code: 'RELEASE_NOT_FOUND',
        message: 'Release record does not exist in this project.',
      });
    }

    const runtime = await this.prisma.applicationRuntime.findUnique({
      where: { projectId_target: { projectId, target: release.target } },
    });
    if (
      runtime &&
      runtime.servingReleaseId === release.id &&
      runtime.observedState !== AppRuntimeState.REMOVED
    ) {
      throw new ConflictException({
        code: 'CANNOT_RETIRE_ACTIVE_RELEASE',
        message: 'Stop/remove or supersede the active serving release before retiring its rollback eligibility.',
      });
    }

    const updated = await this.prisma.deploymentRelease.update({
      where: { id: release.id },
      data: {
        rollbackEligibility: RollbackEligibility.RETIRED,
        retiredAt: new Date(),
        retiredReason: input.reason,
      },
    });
    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId,
      target: release.target,
      action: 'RELEASE_RETIRED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Retired rollback eligibility for release g${release.generation} (${release.commitSha.slice(0, 7)}): ${input.reason}`,
      correlationId: release.id,
      metadata: { releaseId: release.id, generation: release.generation },
    });
    return this.toDeploymentReleaseDto(updated, runtime?.servingReleaseId ?? null);
  }

  async deployFromPrepared(
    userId: string,
    projectId: string,
    input: DeployPreparedInput,
  ): Promise<DeployFromPreparedResponseDto> {
    const project = await this.projectsService.findOneForOwner(userId, projectId);

    if (!UuidSchema.safeParse(input.preparedDeploymentId).success) {
      throw new NotFoundException({
        code: 'PREPARED_DEPLOYMENT_NOT_FOUND',
        message: 'Prepared deployment snapshot not found.',
      });
    }

    const prepared = await this.prisma.preparedDeployment.findFirst({
      where: {
        id: input.preparedDeploymentId,
        projectId,
      },
    });
    if (!prepared) {
      throw new NotFoundException({
        code: 'PREPARED_DEPLOYMENT_NOT_FOUND',
        message: 'Prepared deployment snapshot not found for this project.',
      });
    }

    const deployTarget = prepared.target;
    const snapshot = prepared.configSnapshot as unknown as PreparedConfigSnapshotDto;
    const preparedVariableRefs =
      (prepared.variableRefs as unknown as PreparedVariableRefDto[]) ?? [];
    const configCheck = validateConfigSnapshotForTarget(deployTarget, snapshot);
    if (!configCheck.success) {
      throw new BadRequestException({
        code: 'INVALID_PREPARED_CONFIGURATION',
        message: `Prepared application configuration is invalid for ${deployTarget} deployment.`,
      });
    }

    const authCheck = await this.deploymentsService.isRepositoryAuthorizedForBuild(
      prepared.repoFullName,
    );
    if (!authCheck.authorized) {
      throw new ForbiddenException({
        code: 'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        message: authCheck.reason!,
      });
    }

    const repoBinding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });
    const resolvedInstallationId =
      prepared.installationId ??
      (repoBinding && repoBinding.githubRepoId === prepared.githubRepoId
        ? repoBinding.installationId
        : null);

    let awsContext: {
      env: InfraEnvironment;
      observed: InfraObservedResourcesDto;
    } | null = null;
    if (deployTarget === DeployTarget.AWS) {
      const checked = await this.assertAwsHostReady(projectId);
      awsContext = { env: checked.env, observed: checked.observed };
    }

    const reusableArtifact =
      deployTarget === DeployTarget.AWS
        ? await this.findEligibleReusableArtifact({
            projectId,
            preparedRepoFullName: prepared.repoFullName,
            preparedCommitSha: prepared.commitSha,
            preparedTarget: deployTarget,
            preparedConfigVersion: prepared.configVersion,
            snapshot,
            preparedVariableRefs,
          })
        : null;

    const config = loadAppConfig();
    const defaultHostname =
      deployTarget === DeployTarget.AWS
        ? awsContext?.observed.publicIp || `aws-${project.id.slice(0, 8)}`
        : buildLocalRuntimeHostname(project.slug, project.id);
    const defaultPort =
      deployTarget === DeployTarget.AWS ? 80 : config.runtime.appGatewayPort;
    const defaultUrl =
      deployTarget === DeployTarget.AWS
        ? awsContext?.observed.publicIp && awsContext.observed.appIngressCidr
          ? `http://${awsContext.observed.publicIp}`
          : ''
        : buildLocalRuntimeUrl(defaultHostname, config.runtime.appGatewayPort);
    const correlationId = crypto.randomUUID();
    const internalPort =
      snapshot.framework === 'REACT_VITE' ? 8080 : snapshot.containerPort || 3000;
    const healthCheckPath =
      snapshot.framework === 'REACT_VITE' ? '/' : snapshot.healthCheckPath || '/';

    let result: {
      runId: string;
      operationId: string;
      runtimeId: string;
      created: boolean;
    };

    try {
      result = await this.prisma.$transaction(async (tx) => {
        const existingRunByKey = await tx.deploymentRun.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        const existingOpByKey = await tx.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });

        if (existingRunByKey && existingOpByKey) {
          if (existingRunByKey.preparedDeploymentId !== prepared.id) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              message: 'This idempotency key was already used for another deployment.',
            });
          }
          return {
            runId: existingRunByKey.id,
            operationId: existingOpByKey.id,
            runtimeId: existingOpByKey.runtimeId,
            created: false,
          };
        }
        if (existingRunByKey || existingOpByKey) {
          throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            message: 'This idempotency key was already used for another operation.',
          });
        }

        const activeRun = await tx.deploymentRun.findFirst({
          where: {
            projectId,
            target: deployTarget,
            status: { in: ACTIVE_RUN_DB_STATUSES },
          },
        });
        if (activeRun) {
          throw new ConflictException({
            code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
            message: `Another ${deployTarget} deployment run (${activeRun.id.slice(0, 8)}) is currently active for this project.`,
            details: { activeRunId: activeRun.id },
          });
        }

        const activeOp = await tx.runtimeOperation.findFirst({
          where: {
            projectId,
            target: deployTarget,
            status: {
              in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS],
            },
          },
        });
        if (activeOp) {
          throw new ConflictException({
            code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
            message: `A ${RUNTIME_OPERATION_TYPE_LABELS[activeOp.type]} operation is already active for this project.`,
            details: { activeOperationId: activeOp.id },
          });
        }

        let runtime = await tx.applicationRuntime.findUnique({
          where: {
            projectId_target: {
              projectId,
              target: deployTarget,
            },
          },
        });

        if (!runtime) {
          runtime = await tx.applicationRuntime.create({
            data: {
              projectId,
              target: deployTarget,
              routeHostname: defaultHostname,
              routePort: defaultPort,
              applicationUrl: defaultUrl,
              desiredState: RuntimeDesiredState.RUNNING,
              observedState: AppRuntimeState.DEPLOYING,
              nextGeneration: 1,
              internalPort,
              healthCheckPath,
              ...(deployTarget === DeployTarget.AWS && awsContext
                ? {
                    infraEnvironmentId: awsContext.env.id,
                    awsAccountId: awsContext.env.verifiedAccountId || awsContext.env.accountId,
                    awsRegion: awsContext.env.verifiedRegion || awsContext.env.region,
                    ec2InstanceId: awsContext.observed.instanceId,
                    publicIp: awsContext.observed.publicIp,
                    ecrRepositoryUrl: awsContext.observed.ecrRepositoryUrl,
                    allowedIngressCidr: awsContext.observed.appIngressCidr ?? null,
                    ssmDocumentName: awsContext.observed.ssmDocumentName ?? null,
                    reachabilityStatus: awsContext.observed.appIngressCidr
                      ? 'UNVERIFIED'
                      : 'CLOSED_INGRESS',
                  }
                : {}),
            },
          });
        } else {
          const nextGen = Math.max(runtime.activeGeneration, runtime.nextGeneration) + 1;
          const keepLiveState =
            runtime.observedState === AppRuntimeState.RUNNING ||
            runtime.observedState === AppRuntimeState.STOPPED ||
            runtime.observedState === AppRuntimeState.UNHEALTHY;
          runtime = await tx.applicationRuntime.update({
            where: { id: runtime.id },
            data: {
              desiredState: RuntimeDesiredState.RUNNING,
              ...(keepLiveState ? {} : { observedState: AppRuntimeState.DEPLOYING }),
              nextGeneration: nextGen,
              routeHostname: defaultHostname,
              routePort: defaultPort,
              ...(defaultUrl && !keepLiveState ? { applicationUrl: defaultUrl } : {}),
              removedAt: null,
              lastErrorCode: null,
              lastErrorMessage: null,
              ...(deployTarget === DeployTarget.AWS && awsContext
                ? {
                    infraEnvironmentId: awsContext.env.id,
                    awsAccountId: awsContext.env.verifiedAccountId || awsContext.env.accountId,
                    awsRegion: awsContext.env.verifiedRegion || awsContext.env.region,
                    ec2InstanceId: awsContext.observed.instanceId,
                    publicIp: awsContext.observed.publicIp,
                    ecrRepositoryUrl: awsContext.observed.ecrRepositoryUrl,
                    allowedIngressCidr: awsContext.observed.appIngressCidr ?? null,
                    ssmDocumentName: awsContext.observed.ssmDocumentName ?? null,
                  }
                : {}),
            },
          });
        }

        const isReuseAws = Boolean(deployTarget === DeployTarget.AWS && reusableArtifact);
        const now = new Date();
        const run = await tx.deploymentRun.create({
          data: {
            projectId,
            preparedDeploymentId: prepared.id,
            requestedByUserId: userId,
            idempotencyKey: input.idempotencyKey,
            correlationId,
            autoStartBuild: !isReuseAws,
            deployAfterBuild: true,
            target: deployTarget,
            status: isReuseAws ? DeploymentRunStatus.STARTING : DeploymentRunStatus.QUEUED,
            ...(isReuseAws ? { startedAt: now } : {}),
            installationId: resolvedInstallationId,
            githubRepoId: prepared.githubRepoId,
            repoFullName: prepared.repoFullName,
            branch: prepared.branch,
            commitSha: prepared.commitSha,
            configVersion: prepared.configVersion,
            configSnapshot: prepared.configSnapshot as Prisma.InputJsonValue,
            variableRefs: prepared.variableRefs as Prisma.InputJsonValue,
            attemptNumber: isReuseAws ? 1 : 0,
            maxAttempts: 3,
          },
        });

        await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: isReuseAws ? 'ARTIFACT_REUSED' : 'RUN_QUEUED',
            level: DeploymentEventLevel.INFO,
            status: run.status,
            attemptNumber: run.attemptNumber,
            message: isReuseAws
              ? `Reused verified linux/amd64 artifact ${reusableArtifact!.imageDigest.slice(0, 19)} for commit ${prepared.commitSha.slice(0, 7)}; publishing directly to ECR.`
              : `Queued end-to-end ${deployTarget} deploy from snapshot ${prepared.id.slice(0, 8)} (${prepared.repoFullName} @ ${prepared.commitSha.slice(0, 7)}).`,
            metadata: {
              preparedDeploymentId: prepared.id,
              correlationId,
              autoStartBuild: !isReuseAws,
              deployAfterBuild: true,
              targetGeneration: runtime.nextGeneration,
              routeHostname: runtime.routeHostname,
              ...(reusableArtifact ? { reusedArtifactId: reusableArtifact.id } : {}),
            },
          },
        });

        const operation = await tx.runtimeOperation.create({
          data: {
            runtimeId: runtime.id,
            projectId,
            requestedByUserId: userId,
            target: deployTarget,
            type: RuntimeOperationType.DEPLOY,
            status: isReuseAws
              ? RuntimeOperationStatus.QUEUED
              : RuntimeOperationStatus.IN_PROGRESS,
            idempotencyKey: input.idempotencyKey,
            correlationId,
            preparedDeploymentId: prepared.id,
            deploymentRunId: run.id,
            artifactId: reusableArtifact?.id ?? null,
            targetGeneration: runtime.nextGeneration,
            phase: isReuseAws ? 'QUEUED_FOR_AWS_DEPLOY' : 'QUEUED',
            ...(deployTarget === DeployTarget.AWS && awsContext
              ? {
                  infraEnvironmentId: awsContext.env.id,
                  ec2InstanceId: awsContext.observed.instanceId,
                  ssmDocumentName: awsContext.observed.ssmDocumentName ?? null,
                }
              : {}),
            startedAt: isReuseAws ? null : now,
          },
        });

        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            type: isReuseAws ? 'ARTIFACT_REUSED_QUEUED' : 'DEPLOY_QUEUED',
            level: DeploymentEventLevel.INFO,
            status: operation.status,
            phase: operation.phase,
            message: isReuseAws
              ? `Reusing verified image digest ${reusableArtifact!.imageDigest.slice(0, 19)} for EC2 deployment (${awsContext?.observed.instanceId}).`
              : `Queued build and ${deployTarget} deployment for ${prepared.repoFullName} @ ${prepared.commitSha.slice(0, 7)}.`,
            metadata: {
              runId: run.id,
              preparedDeploymentId: prepared.id,
              targetGeneration: runtime.nextGeneration,
              applicationUrl: runtime.applicationUrl,
            },
          },
        });

        if (isReuseAws) {
          const awsPayload: AwsRuntimeOperationJobPayload = {
            kind: 'AWS_RUNTIME_OPERATION',
            runtimeOperationId: operation.id,
            runtimeId: runtime.id,
            projectId,
            type: RuntimeOperationType.DEPLOY,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: operation.id,
              jobId: `aws-op-${operation.id}`,
              jobName: AWS_RUNTIME_OPERATION_JOB_NAME,
              payload: awsPayload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        } else {
          await tx.deploymentOutbox.create({
            data: {
              deploymentRunId: run.id,
              jobId: `run-${run.id}`,
              jobName: 'validate-deployment',
              payload: {
                deploymentRunId: run.id,
                projectId,
                preparedDeploymentId: prepared.id,
                target: deployTarget,
                action: 'VALIDATE',
              } as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        }

        return {
          runId: run.id,
          operationId: operation.id,
          runtimeId: runtime.id,
          created: true,
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const racedOp = await this.prisma.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (racedOp && racedOp.deploymentRunId) {
          const [run, runtime] = await Promise.all([
            this.prisma.deploymentRun.findUniqueOrThrow({ where: { id: racedOp.deploymentRunId } }),
            this.prisma.applicationRuntime.findUniqueOrThrow({ where: { id: racedOp.runtimeId } }),
          ]);
          return {
            run: this.deploymentsService.toDeploymentRunDto(run),
            operation: this.toRuntimeOperationDto(racedOp),
            runtime: this.toApplicationRuntimeDto(runtime),
          };
        }
        throw new ConflictException({
          code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
          message: 'Another deployment or lifecycle operation is already active for this project.',
        });
      }
      throw error;
    }

    if (result.created) {
      await Promise.allSettled([
        this.outboxRelay.publishRunNow(result.runId),
        this.outboxRelay.publishOperationNow(result.operationId),
      ]);
      await this.queueService.publishRunEventHint(result.runId).catch(() => undefined);
      await this.queueService
        .publishRuntimeEventHint({
          projectId,
          runtimeId: result.runtimeId,
          operationId: result.operationId,
        })
        .catch(() => undefined);
    }

    const [run, operation, runtime] = await Promise.all([
      this.prisma.deploymentRun.findUniqueOrThrow({ where: { id: result.runId } }),
      this.prisma.runtimeOperation.findUniqueOrThrow({ where: { id: result.operationId } }),
      this.prisma.applicationRuntime.findUniqueOrThrow({ where: { id: result.runtimeId } }),
    ]);

    return {
      run: this.deploymentsService.toDeploymentRunDto(run),
      operation: this.toRuntimeOperationDto(operation),
      runtime: this.toApplicationRuntimeDto(runtime),
    };
  }

  async deployExistingArtifact(
    userId: string,
    projectId: string,
    input: DeployArtifactInput,
    opType: RuntimeOperationType = RuntimeOperationType.REDEPLOY,
  ): Promise<RuntimeOperationResponseDto> {
    const project = await this.projectsService.findOneForOwner(userId, projectId);

    const artifact = input.artifactId
      ? await this.prisma.buildArtifact.findFirst({
          where: { id: input.artifactId, projectId },
          include: {
            deploymentRun: { include: { preparedDeployment: true } },
            scanResults: { orderBy: { createdAt: 'desc' }, take: 1 },
          },
        })
      : await this.prisma.buildArtifact.findFirst({
          where: { deploymentRunId: input.deploymentRunId, projectId },
          orderBy: { createdAt: 'desc' },
          include: {
            deploymentRun: { include: { preparedDeployment: true } },
            scanResults: { orderBy: { createdAt: 'desc' }, take: 1 },
          },
        });

    if (!artifact) {
      throw new NotFoundException({
        code: 'BUILD_ARTIFACT_NOT_FOUND',
        message: 'Verified build artifact was not found for this project.',
      });
    }

    if (!artifact.retained) {
      throw new BadRequestException({
        code: 'ARTIFACT_NOT_RETAINED',
        message: 'This build artifact is no longer retained for deployment.',
      });
    }

    if (
      input.imageDigest &&
      input.imageDigest.toLowerCase() !== artifact.imageDigest.toLowerCase()
    ) {
      throw new BadRequestException({
        code: 'ARTIFACT_DIGEST_MISMATCH',
        message: 'Provided image digest does not match the verified artifact record.',
      });
    }

    const prepared = artifact.deploymentRun.preparedDeployment;
    const deployTarget: DeployTarget =
      input.target === 'AWS'
        ? DeployTarget.AWS
        : input.target === 'LOCAL'
          ? DeployTarget.LOCAL
          : prepared.target;

    if (deployTarget === DeployTarget.LOCAL && prepared.target !== DeployTarget.LOCAL) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_DEPLOYMENT_TARGET',
        message: 'Only LOCAL artifacts can be deployed to the local runtime gateway.',
      });
    }

    if (prepared.commitSha !== artifact.commitSha) {
      throw new ConflictException({
        code: 'ARTIFACT_SNAPSHOT_MISMATCH',
        message: 'Artifact commit SHA does not match its prepared deployment snapshot.',
      });
    }

    const scan = artifact.scanResults[0];
    if (!scan || scan.policyOutcome !== VulnerabilityPolicyOutcome.PASSED) {
      throw new ForbiddenException({
        code: 'VULNERABILITY_POLICY_NOT_PASSED',
        message: 'Image failed or has not passed the vulnerability scan policy gate.',
      });
    }

    if (artifact.smokeTestStatus !== 'PASSED') {
      throw new BadRequestException({
        code: 'SMOKE_TEST_NOT_PASSED',
        message: 'Only smoke-tested images that passed container verification can be deployed.',
      });
    }

    const authCheck = await this.deploymentsService.isRepositoryAuthorizedForBuild(
      artifact.repoFullName,
    );
    if (!authCheck.authorized) {
      throw new ForbiddenException({
        code: 'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        message: authCheck.reason!,
      });
    }

    const repoBinding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });
    if (
      !repoBinding ||
      repoBinding.githubRepoId !== artifact.githubRepoId ||
      !repoBinding.installationId
    ) {
      throw new ForbiddenException({
        code: 'GITHUB_AUTHORIZATION_REQUIRED',
        message:
          'Active GitHub repository connection matching this artifact is required before deploying.',
      });
    }

    const snapshot = prepared.configSnapshot as unknown as PreparedConfigSnapshotDto;
    const snapshotCheck = validateConfigSnapshotForTarget(deployTarget, snapshot);
    if (!snapshotCheck.success) {
      throw new BadRequestException({
        code: 'INVALID_PREPARED_CONFIGURATION',
        message: `Artifact configuration is not compatible with target ${deployTarget}.`,
      });
    }

    let awsContext: { env: InfraEnvironment; observed: InfraObservedResourcesDto } | null = null;
    if (deployTarget === DeployTarget.AWS) {
      const checked = await this.assertAwsHostReady(projectId);
      awsContext = { env: checked.env, observed: checked.observed };
      if (snapshot.framework === 'REACT_VITE' && prepared.target !== DeployTarget.AWS) {
        const awsViteVars = await this.prisma.projectVariable.count({
          where: {
            projectId,
            target: DeployTarget.AWS,
            key: { startsWith: 'VITE_' },
          },
        });
        if (awsViteVars > 0) {
          throw new ConflictException({
            code: 'VITE_BUILD_VARS_REQUIRE_REBUILD',
            message:
              'AWS target defines VITE_* build-time variables that differ from a LOCAL build. Prepare and deploy an AWS snapshot so frontend variables bake cleanly.',
          });
        }
      }
    }

    const manifestAvailable = await this.verifyRegistryManifestExists(
      artifact.imageRepository,
      artifact.imageDigest,
    );
    if (!manifestAvailable) {
      throw new ConflictException({
        code: 'ARTIFACT_MISSING_FROM_REGISTRY',
        message: `Immutable image ${artifact.imageRepository}@${artifact.imageDigest.slice(0, 19)} was not found in the local registry. Rebuild before deploying.`,
      });
    }

    const internalPort =
      snapshot.framework === 'REACT_VITE' ? 8080 : snapshot.containerPort || 3000;
    const healthCheckPath =
      snapshot.framework === 'REACT_VITE' ? '/' : snapshot.healthCheckPath || '/';

    const config = loadAppConfig();
    const defaultHostname =
      deployTarget === DeployTarget.AWS
        ? awsContext?.observed.publicIp || `aws-${project.id.slice(0, 8)}`
        : buildLocalRuntimeHostname(project.slug, project.id);
    const defaultPort =
      deployTarget === DeployTarget.AWS ? 80 : config.runtime.appGatewayPort;
    const defaultUrl =
      deployTarget === DeployTarget.AWS
        ? awsContext?.observed.publicIp && awsContext.observed.appIngressCidr
          ? `http://${awsContext.observed.publicIp}`
          : ''
        : buildLocalRuntimeUrl(defaultHostname, config.runtime.appGatewayPort);
    const correlationId = crypto.randomUUID();

    let opResult: { operationId: string; runtimeId: string; created: boolean };
    try {
      opResult = await this.prisma.$transaction(async (tx) => {
        const existingOp = await tx.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (existingOp) {
          return {
            operationId: existingOp.id,
            runtimeId: existingOp.runtimeId,
            created: false,
          };
        }

        const activeRun = await tx.deploymentRun.findFirst({
          where: {
            projectId,
            target: deployTarget,
            status: { in: ACTIVE_RUN_DB_STATUSES },
          },
        });
        if (activeRun) {
          throw new ConflictException({
            code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
            message: `Another active deployment run (${activeRun.id.slice(0, 8)}) is currently in progress.`,
          });
        }

        const activeOp = await tx.runtimeOperation.findFirst({
          where: {
            projectId,
            target: deployTarget,
            status: {
              in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS],
            },
          },
        });
        if (activeOp) {
          throw new ConflictException({
            code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
            message: `Another lifecycle operation (${RUNTIME_OPERATION_TYPE_LABELS[activeOp.type]}) is already active.`,
          });
        }

        let runtime = await tx.applicationRuntime.findUnique({
          where: {
            projectId_target: {
              projectId,
              target: deployTarget,
            },
          },
        });

        if (!runtime) {
          runtime = await tx.applicationRuntime.create({
            data: {
              projectId,
              target: deployTarget,
              routeHostname: defaultHostname,
              routePort: defaultPort,
              applicationUrl: defaultUrl,
              desiredState: RuntimeDesiredState.RUNNING,
              observedState: AppRuntimeState.STARTING,
              nextGeneration: 1,
              internalPort,
              healthCheckPath,
              ...(deployTarget === DeployTarget.AWS && awsContext
                ? {
                    infraEnvironmentId: awsContext.env.id,
                    awsAccountId: awsContext.env.verifiedAccountId || awsContext.env.accountId,
                    awsRegion: awsContext.env.verifiedRegion || awsContext.env.region,
                    ec2InstanceId: awsContext.observed.instanceId,
                    publicIp: awsContext.observed.publicIp,
                    ecrRepositoryUrl: awsContext.observed.ecrRepositoryUrl,
                    allowedIngressCidr: awsContext.observed.appIngressCidr ?? null,
                    ssmDocumentName: awsContext.observed.ssmDocumentName ?? null,
                    reachabilityStatus: awsContext.observed.appIngressCidr
                      ? 'UNVERIFIED'
                      : 'CLOSED_INGRESS',
                  }
                : {}),
            },
          });
        } else {
          const nextGen = Math.max(runtime.activeGeneration, runtime.nextGeneration) + 1;
          const keepLiveState =
            runtime.observedState === AppRuntimeState.RUNNING ||
            runtime.observedState === AppRuntimeState.STOPPED ||
            runtime.observedState === AppRuntimeState.UNHEALTHY;
          runtime = await tx.applicationRuntime.update({
            where: { id: runtime.id },
            data: {
              desiredState: RuntimeDesiredState.RUNNING,
              ...(keepLiveState ? {} : { observedState: AppRuntimeState.STARTING }),
              nextGeneration: nextGen,
              routeHostname: defaultHostname,
              routePort: defaultPort,
              ...(defaultUrl && !keepLiveState ? { applicationUrl: defaultUrl } : {}),
              removedAt: null,
              lastErrorCode: null,
              lastErrorMessage: null,
              ...(deployTarget === DeployTarget.AWS && awsContext
                ? {
                    infraEnvironmentId: awsContext.env.id,
                    awsAccountId: awsContext.env.verifiedAccountId || awsContext.env.accountId,
                    awsRegion: awsContext.env.verifiedRegion || awsContext.env.region,
                    ec2InstanceId: awsContext.observed.instanceId,
                    publicIp: awsContext.observed.publicIp,
                    ecrRepositoryUrl: awsContext.observed.ecrRepositoryUrl,
                    allowedIngressCidr: awsContext.observed.appIngressCidr ?? null,
                    ssmDocumentName: awsContext.observed.ssmDocumentName ?? null,
                  }
                : {}),
            },
          });
        }

        const operation = await tx.runtimeOperation.create({
          data: {
            runtimeId: runtime.id,
            projectId,
            requestedByUserId: userId,
            target: deployTarget,
            type: opType,
            status: RuntimeOperationStatus.QUEUED,
            idempotencyKey: input.idempotencyKey,
            correlationId,
            preparedDeploymentId: prepared.id,
            deploymentRunId: artifact.deploymentRunId,
            artifactId: artifact.id,
            targetGeneration: runtime.nextGeneration,
            phase: 'QUEUED',
            ...(deployTarget === DeployTarget.AWS && awsContext
              ? {
                  infraEnvironmentId: awsContext.env.id,
                  ec2InstanceId: awsContext.observed.instanceId,
                  ssmDocumentName: awsContext.observed.ssmDocumentName ?? null,
                }
              : {}),
          },
        });

        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            type: `${opType}_QUEUED`,
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.QUEUED,
            phase: 'QUEUED',
            message: `Queued ${deployTarget} ${RUNTIME_OPERATION_TYPE_LABELS[opType].toLowerCase()} using verified digest ${artifact.imageDigest.slice(0, 19)} (${artifact.commitSha.slice(0, 7)}).`,
            metadata: {
              artifactId: artifact.id,
              imageDigest: artifact.imageDigest,
              targetGeneration: runtime.nextGeneration,
            },
          },
        });

        if (deployTarget === DeployTarget.AWS) {
          const payload: AwsRuntimeOperationJobPayload = {
            kind: 'AWS_RUNTIME_OPERATION',
            runtimeOperationId: operation.id,
            runtimeId: runtime.id,
            projectId,
            type: opType,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: operation.id,
              jobId: `aws-op-${operation.id}`,
              jobName: AWS_RUNTIME_OPERATION_JOB_NAME,
              payload: payload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        } else {
          const payload: RuntimeOperationJobPayload = {
            kind: 'RUNTIME_OPERATION',
            runtimeOperationId: operation.id,
            runtimeId: runtime.id,
            projectId,
            type: opType,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: operation.id,
              jobId: `op-${operation.id}`,
              jobName: RUNTIME_OPERATION_JOB_NAME,
              payload: payload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        }

        return {
          operationId: operation.id,
          runtimeId: runtime.id,
          created: true,
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.prisma.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (raced) {
          const runtime = await this.prisma.applicationRuntime.findUniqueOrThrow({
            where: { id: raced.runtimeId },
          });
          return {
            runtime: this.toApplicationRuntimeDto(runtime),
            operation: this.toRuntimeOperationDto(raced),
          };
        }
        throw new ConflictException({
          code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
          message: 'Another lifecycle operation is currently active for this project.',
        });
      }
      throw error;
    }

    if (opResult.created) {
      await this.outboxRelay.publishOperationNow(opResult.operationId).catch(() => false);
      await this.queueService
        .publishRuntimeEventHint({
          projectId,
          runtimeId: opResult.runtimeId,
          operationId: opResult.operationId,
        })
        .catch(() => undefined);
    }

    const [runtime, operation] = await Promise.all([
      this.prisma.applicationRuntime.findUniqueOrThrow({ where: { id: opResult.runtimeId } }),
      this.prisma.runtimeOperation.findUniqueOrThrow({ where: { id: opResult.operationId } }),
    ]);

    return {
      runtime: this.toApplicationRuntimeDto(runtime),
      operation: this.toRuntimeOperationDto(operation),
    };
  }

  async triggerLifecycleOperation(
    userId: string,
    projectId: string,
    type: 'START' | 'STOP' | 'RESTART' | 'REMOVE' | 'REFRESH',
    input: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const target: DeployTarget = input.target === 'AWS' ? DeployTarget.AWS : DeployTarget.LOCAL;

    if (target === DeployTarget.AWS) {
      await this.assertAwsWorkerCapable();
    }

    const correlationId = crypto.randomUUID();

    let opResult: { operationId: string; runtimeId: string; created: boolean };
    try {
      opResult = await this.prisma.$transaction(async (tx) => {
        const existingOp = await tx.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (existingOp) {
          if (existingOp.type !== (type as RuntimeOperationType)) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              message: 'Idempotency key belongs to a different runtime operation.',
            });
          }
          return {
            operationId: existingOp.id,
            runtimeId: existingOp.runtimeId,
            created: false,
          };
        }

        const runtime = await tx.applicationRuntime.findUnique({
          where: {
            projectId_target: {
              projectId,
              target,
            },
          },
        });

        if (!runtime) {
          throw new NotFoundException({
            code: 'APPLICATION_RUNTIME_NOT_FOUND',
            message: `This project does not have an ${target} application runtime yet.`,
          });
        }

        const activeRun = await tx.deploymentRun.findFirst({
          where: {
            projectId,
            target,
            status: { in: ACTIVE_RUN_DB_STATUSES },
          },
        });
        if (activeRun) {
          throw new ConflictException({
            code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
            message:
              'A build or deployment run is currently active. Cancel or wait for it before running a lifecycle action.',
          });
        }

        const activeOp = await tx.runtimeOperation.findFirst({
          where: {
            projectId,
            target,
            status: {
              in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS],
            },
          },
        });
        if (activeOp) {
          throw new ConflictException({
            code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
            message: `Another ${RUNTIME_OPERATION_TYPE_LABELS[activeOp.type]} operation is already active.`,
          });
        }

        if (type === 'START') {
          if (runtime.observedState === AppRuntimeState.RUNNING) {
            throw new ConflictException({
              code: 'RUNTIME_ALREADY_RUNNING',
              message: 'Application is already running.',
            });
          }
          if (
            runtime.observedState === AppRuntimeState.NOT_DEPLOYED ||
            runtime.observedState === AppRuntimeState.REMOVED ||
            !runtime.activeArtifactId ||
            !runtime.activePreparedDeploymentId
          ) {
            throw new ConflictException({
              code: 'RUNTIME_NOT_STARTABLE',
              message: 'Deploy an image before starting this application.',
            });
          }
        } else if (type === 'STOP') {
          if (
            runtime.observedState === AppRuntimeState.NOT_DEPLOYED ||
            runtime.observedState === AppRuntimeState.REMOVED ||
            runtime.observedState === AppRuntimeState.STOPPED
          ) {
            throw new ConflictException({
              code: 'RUNTIME_NOT_STOPPABLE',
              message: `Application is already "${runtime.observedState.toLowerCase()}".`,
            });
          }
        } else if (type === 'RESTART') {
          if (
            runtime.observedState !== AppRuntimeState.RUNNING &&
            runtime.observedState !== AppRuntimeState.UNHEALTHY
          ) {
            throw new ConflictException({
              code: 'RUNTIME_NOT_RESTARTABLE',
              message: 'Only running or unhealthy applications can be restarted.',
            });
          }
        } else if (type === 'REMOVE') {
          if (
            runtime.observedState === AppRuntimeState.REMOVED ||
            runtime.observedState === AppRuntimeState.NOT_DEPLOYED
          ) {
            throw new ConflictException({
              code: 'RUNTIME_ALREADY_REMOVED',
              message: `No active ${target.toLowerCase()} application runtime remains to remove.`,
            });
          }
        } else if (type === 'REFRESH') {
          if (target !== DeployTarget.AWS) {
            throw new BadRequestException({
              code: 'REFRESH_REQUIRES_AWS',
              message: 'Remote status/IP refresh applies to AWS EC2 runtimes.',
            });
          }
        }

        const nextDesired =
          type === 'STOP'
            ? RuntimeDesiredState.STOPPED
            : type === 'REMOVE'
              ? RuntimeDesiredState.REMOVED
              : type === 'REFRESH'
                ? runtime.desiredState
                : RuntimeDesiredState.RUNNING;

        await tx.applicationRuntime.update({
          where: { id: runtime.id },
          data: {
            desiredState: nextDesired,
            ...(type === 'REFRESH'
              ? {}
              : { lastErrorCode: null, lastErrorMessage: null }),
          },
        });

        if (type === 'STOP' || type === 'REMOVE') {
          const stopNow = new Date();
          await tx.projectAutomationRule.updateMany({
            where: { projectId, target, enabled: true },
            data: {
              paused: true,
              pausedAt: stopNow,
              pauseReason: `Paused automatically on manual ${type.toLowerCase()} action.`,
            },
          });
          await tx.webhookDeploymentIntent.updateMany({
            where: { projectId, target, status: 'QUEUED' },
            data: { status: 'CANCELLED', reason: `Cancelled on manual ${type.toLowerCase()}.` },
          });
          if (target === DeployTarget.AWS) {
            await tx.pendingAwsDeployment.updateMany({
              where: { projectId, status: 'WAITING_FOR_INFRA' },
              data: { status: 'CANCELLED', blockedReason: `Cancelled on manual AWS ${type.toLowerCase()}.` },
            });
          }
        }

        const operation = await tx.runtimeOperation.create({
          data: {
            runtimeId: runtime.id,
            projectId,
            requestedByUserId: userId,
            target,
            type: type as RuntimeOperationType,
            status: RuntimeOperationStatus.QUEUED,
            idempotencyKey: input.idempotencyKey,
            correlationId,
            preparedDeploymentId: runtime.activePreparedDeploymentId,
            deploymentRunId: runtime.activeDeploymentRunId,
            artifactId: runtime.activeArtifactId,
            targetGeneration: runtime.activeGeneration,
            phase: 'QUEUED',
            ...(target === DeployTarget.AWS
              ? {
                  infraEnvironmentId: runtime.infraEnvironmentId,
                  ec2InstanceId: runtime.ec2InstanceId,
                  ssmDocumentName: runtime.ssmDocumentName,
                }
              : {}),
          },
        });

        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: runtime.id,
            runtimeOperationId: operation.id,
            type: `${type}_QUEUED`,
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.QUEUED,
            phase: 'QUEUED',
            message: `Queued "${RUNTIME_OPERATION_TYPE_LABELS[type as RuntimeOperationType]}" operation for ${runtime.routeHostname}.`,
          },
        });

        if (target === DeployTarget.AWS) {
          const payload: AwsRuntimeOperationJobPayload = {
            kind: 'AWS_RUNTIME_OPERATION',
            runtimeOperationId: operation.id,
            runtimeId: runtime.id,
            projectId,
            type: type as RuntimeOperationType,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: operation.id,
              jobId: `aws-op-${operation.id}`,
              jobName: AWS_RUNTIME_OPERATION_JOB_NAME,
              payload: payload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        } else {
          const payload: RuntimeOperationJobPayload = {
            kind: 'RUNTIME_OPERATION',
            runtimeOperationId: operation.id,
            runtimeId: runtime.id,
            projectId,
            type: type as RuntimeOperationType,
          };
          await tx.deploymentOutbox.create({
            data: {
              runtimeOperationId: operation.id,
              jobId: `op-${operation.id}`,
              jobName: RUNTIME_OPERATION_JOB_NAME,
              payload: payload as unknown as Prisma.InputJsonValue,
              status: DeploymentOutboxStatus.PENDING,
            },
          });
        }

        return {
          operationId: operation.id,
          runtimeId: runtime.id,
          created: true,
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.prisma.runtimeOperation.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (raced) {
          const runtime = await this.prisma.applicationRuntime.findUniqueOrThrow({
            where: { id: raced.runtimeId },
          });
          return {
            runtime: this.toApplicationRuntimeDto(runtime),
            operation: this.toRuntimeOperationDto(raced),
          };
        }
        throw new ConflictException({
          code: 'ACTIVE_RUNTIME_OPERATION_EXISTS',
          message: 'Another lifecycle operation is currently active for this project.',
        });
      }
      throw error;
    }

    if (opResult.created) {
      await this.outboxRelay.publishOperationNow(opResult.operationId).catch(() => false);
      await this.queueService
        .publishRuntimeEventHint({
          projectId,
          runtimeId: opResult.runtimeId,
          operationId: opResult.operationId,
        })
        .catch(() => undefined);
    }

    const [runtime, operation] = await Promise.all([
      this.prisma.applicationRuntime.findUniqueOrThrow({ where: { id: opResult.runtimeId } }),
      this.prisma.runtimeOperation.findUniqueOrThrow({ where: { id: opResult.operationId } }),
    ]);

    return {
      runtime: this.toApplicationRuntimeDto(runtime),
      operation: this.toRuntimeOperationDto(operation),
    };
  }

  async getOperation(
    userId: string,
    projectId: string,
    operationId: string,
  ): Promise<RuntimeOperationDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(operationId).success) {
      throw new NotFoundException({
        code: 'RUNTIME_OPERATION_NOT_FOUND',
        message: 'Runtime operation not found.',
      });
    }
    const op = await this.prisma.runtimeOperation.findFirst({
      where: { id: operationId, projectId },
    });
    if (!op) {
      throw new NotFoundException({
        code: 'RUNTIME_OPERATION_NOT_FOUND',
        message: 'Runtime operation not found.',
      });
    }
    return this.toRuntimeOperationDto(op);
  }

  async cancelOperation(
    userId: string,
    projectId: string,
    operationId: string,
  ): Promise<RuntimeOperationDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(operationId).success) {
      throw new NotFoundException({
        code: 'RUNTIME_OPERATION_NOT_FOUND',
        message: 'Runtime operation not found.',
      });
    }

    const existing = await this.prisma.runtimeOperation.findFirst({
      where: { id: operationId, projectId },
    });
    if (!existing) {
      throw new NotFoundException({
        code: 'RUNTIME_OPERATION_NOT_FOUND',
        message: 'Runtime operation not found.',
      });
    }

    if (existing.deploymentRunId && existing.type === RuntimeOperationType.DEPLOY) {
      await this.deploymentsService
        .cancelRun(userId, projectId, existing.deploymentRunId)
        .catch(() => undefined);
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const latest = await tx.runtimeOperation.findUniqueOrThrow({ where: { id: existing.id } });
      if (latest.status === RuntimeOperationStatus.QUEUED) {
        const res = await tx.runtimeOperation.update({
          where: { id: latest.id },
          data: {
            status: RuntimeOperationStatus.CANCELLED,
            cancelRequestedAt: now,
            finishedAt: now,
            phase: 'CANCELLED',
          },
        });
        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: latest.runtimeId,
            runtimeOperationId: latest.id,
            type: 'OPERATION_CANCELLED',
            level: DeploymentEventLevel.INFO,
            status: RuntimeOperationStatus.CANCELLED,
            phase: 'CANCELLED',
            message: 'Queued runtime operation cancelled before execution.',
          },
        });
        return res;
      }
      if (latest.status === RuntimeOperationStatus.IN_PROGRESS) {
        const res = await tx.runtimeOperation.update({
          where: { id: latest.id },
          data: { cancelRequestedAt: latest.cancelRequestedAt ?? now },
        });
        await tx.runtimeOperationEvent.create({
          data: {
            runtimeId: latest.runtimeId,
            runtimeOperationId: latest.id,
            type: 'CANCEL_REQUESTED',
            level: DeploymentEventLevel.WARN,
            status: RuntimeOperationStatus.IN_PROGRESS,
            phase: latest.phase,
            message: 'Cancellation requested for active operation.',
          },
        });
        return res;
      }
      return latest;
    });

    await this.queueService
      .publishRuntimeEventHint({
        projectId,
        runtimeId: updated.runtimeId,
        operationId: updated.id,
      })
      .catch(() => undefined);

    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId,
      target: updated.target,
      action:
        updated.status === RuntimeOperationStatus.CANCELLED
          ? 'RUNTIME_OPERATION_CANCELLED'
          : 'RUNTIME_CANCEL_REQUESTED',
      decision: AuditDecision.ALLOW,
      outcome:
        updated.status === RuntimeOperationStatus.CANCELLED
          ? AuditOutcome.CANCELLED
          : AuditOutcome.SUCCEEDED,
      summary: `Cancellation ${updated.status === RuntimeOperationStatus.CANCELLED ? 'completed' : 'requested'} for ${updated.type} operation.`,
      correlationId: updated.correlationId,
      metadata: { operationId: updated.id, type: updated.type },
    });

    return this.toRuntimeOperationDto(updated);
  }

  async listRuntimeLogs(
    userId: string,
    projectId: string,
    options: {
      afterSeq?: number;
      stream?: string;
      search?: string;
      limit?: number;
      target?: DeployTarget;
    } = {},
  ): Promise<RuntimeLogEntryDto[]> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const runtime = await this.prisma.applicationRuntime.findUnique({
      where: {
        projectId_target: {
          projectId,
          target: options.target ?? DeployTarget.LOCAL,
        },
      },
      select: { id: true },
    });
    if (!runtime) {
      return [];
    }

    const where: Prisma.RuntimeLogEntryWhereInput = {
      runtimeId: runtime.id,
      ...(options.afterSeq && options.afterSeq > 0 ? { seq: { gt: options.afterSeq } } : {}),
      ...(options.stream === 'stdout' || options.stream === 'stderr'
        ? { stream: options.stream }
        : {}),
      ...(options.search
        ? { message: { contains: options.search, mode: 'insensitive' } }
        : {}),
    };

    const entries = await this.prisma.runtimeLogEntry.findMany({
      where,
      orderBy: { seq: 'asc' },
      take: Math.min(1000, Math.max(1, options.limit ?? 500)),
    });
    return entries.map((e) => this.toRuntimeLogEntryDto(e));
  }

  async getRuntimeStreamDelta(
    userId: string,
    projectId: string,
    afterEventSeq: number,
    afterLogSeq: number,
    target: DeployTarget = DeployTarget.LOCAL,
  ): Promise<{
    runtime: ApplicationRuntimeDto | null;
    activeOperation: RuntimeOperationDto | null;
    events: RuntimeOperationEventDto[];
    logs: RuntimeLogEntryDto[];
  }> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const runtime = await this.prisma.applicationRuntime.findUnique({
      where: {
        projectId_target: {
          projectId,
          target,
        },
      },
    });
    if (!runtime) {
      return {
        runtime: null,
        activeOperation: null,
        events: [],
        logs: [],
      };
    }

    const [activeOp, events, logs] = await Promise.all([
      this.prisma.runtimeOperation.findFirst({
        where: {
          runtimeId: runtime.id,
          status: {
            in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS],
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.runtimeOperationEvent.findMany({
        where: { runtimeId: runtime.id, seq: { gt: afterEventSeq } },
        orderBy: { seq: 'asc' },
        take: 250,
      }),
      this.prisma.runtimeLogEntry.findMany({
        where: { runtimeId: runtime.id, seq: { gt: afterLogSeq } },
        orderBy: { seq: 'asc' },
        take: 300,
      }),
    ]);

    return {
      runtime: this.toApplicationRuntimeDto(runtime),
      activeOperation: activeOp ? this.toRuntimeOperationDto(activeOp) : null,
      events: events.map((ev) => this.toRuntimeOperationEventDto(ev)),
      logs: logs.map((l) => this.toRuntimeLogEntryDto(l)),
    };
  }
}
