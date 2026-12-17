import * as crypto from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  type ApproveInfraPlanInput,
  AWS_DEMO_ALLOWED_INSTANCE_TYPES,
  buildInfraBackendKey,
  calculateAwsDemoCostEstimate,
  type DeleteEcrImagesInput,
  type EcrImageInventoryResponseDto,
  type EstimateInfraCostInput,
  type ExecuteInfraPlanInput,
  INFRA_OPERATION_JOB_NAME,
  type InfraCapabilityDto,
  type InfraCostEstimateDto,
  type InfraEnvironmentConfigDto,
  type InfraEnvironmentDetailResponseDto,
  type InfraEnvironmentDto,
  type InfraObservedResourcesDto,
  type InfraOperationDto,
  type InfraOperationEventDto,
  type InfraOperationJobPayload,
  type InfraOperationResponseDto,
  type InfraPlanChangeSummaryDto,
  type InfraPlanDto,
  type InfraResidualItemDto,
  type InfraRiskFlagDto,
  type LinkPendingAwsDeployInput,
  type PendingAwsDeploymentDto,
  type PreparedConfigSnapshotDto,
  type RejectInfraPlanInput,
  type SaveInfraConfigInput,
  validateConfigSnapshotForTarget,
} from '@deployforge/contracts';
import {
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  DeploymentEventLevel,
  DeploymentOutboxStatus,
  DeployTarget,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  InfraOperationType,
  InfraPlanApprovalStatus,
  InfraPlanIntent,
  type PendingAwsDeployment,
  Prisma,
  Role,
  RuntimeOperationStatus,
  type InfraEnvironment,
  type InfraOperation,
  type InfraOperationEvent,
  type InfraPlan,
} from '@deployforge/database';
import { AuditService } from '../audit/audit.service';
import { loadAppConfig } from '../config/app-config';
import { OutboxRelayService } from '../deployments/outbox-relay.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { QueueService } from '../queue/queue.service';

const UuidSchema = z.string().uuid();
const INFRA_CAP_ADVISORY_LOCK_KEY = 9048261;

const ACTIVE_CAP_ENV_STATUSES: InfraEnvironmentStatus[] = [
  InfraEnvironmentStatus.VALIDATING,
  InfraEnvironmentStatus.PLANNING,
  InfraEnvironmentStatus.AWAITING_APPROVAL,
  InfraEnvironmentStatus.APPLYING,
  InfraEnvironmentStatus.VERIFYING,
  InfraEnvironmentStatus.READY,
  InfraEnvironmentStatus.DRIFTED,
  InfraEnvironmentStatus.DESTROYING,
  InfraEnvironmentStatus.NEEDS_RECONCILIATION,
];

function maskAccountId(raw: string | null | undefined): string | null {
  if (!raw || raw.length < 4) return null;
  return `********${raw.slice(-4)}`;
}

function maskBucketName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.length <= 8) return `${raw.slice(0, 2)}***`;
  return `${raw.slice(0, 6)}***${raw.slice(-4)}`;
}

function isSubnetInsideVpc(vpcCidr: string, subnetCidr: string): boolean {
  const [vpcNet, vpcBitsRaw] = vpcCidr.split('/');
  const [subNet, subBitsRaw] = subnetCidr.split('/');
  const vpcBits = Number(vpcBitsRaw);
  const subBits = Number(subBitsRaw);
  if (!Number.isInteger(vpcBits) || !Number.isInteger(subBits) || subBits <= vpcBits) {
    return false;
  }
  const toInt = (ip: string) =>
    ip
      .split('.')
      .reduce((acc, part) => ((acc << 8) | (Number(part) & 255)) >>> 0, 0);
  const mask = vpcBits === 0 ? 0 : (0xffffffff << (32 - vpcBits)) >>> 0;
  return (toInt(vpcNet) & mask) === (toInt(subNet) & mask);
}

@Injectable()
export class InfraService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(OutboxRelayService) private readonly outboxRelay: OutboxRelayService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  private async evaluateOperatorAccess(userId: string): Promise<{
    canApprove: boolean;
    policySummary: string;
  }> {
    const config = loadAppConfig();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, email: true },
    });
    if (!user) {
      return {
        canApprove: false,
        policySummary: 'Unauthenticated account.',
      };
    }

    if (user.role === Role.ADMINISTRATOR) {
      return {
        canApprove: true,
        policySummary: 'Authorized as platform Administrator to approve and execute AWS plans.',
      };
    }

    if (config.infra.operatorEmails.includes(user.email.toLowerCase())) {
      return {
        canApprove: true,
        policySummary:
          'Authorized via server-side solo-demo operator policy (INFRA_OPERATOR_EMAILS).',
      };
    }

    return {
      canApprove: false,
      policySummary:
        'Project owners can configure and request read-only plans. Plan approval, apply, and destroy require an Administrator or server-configured operator.',
    };
  }

  async getCapability(userId: string): Promise<InfraCapabilityDto> {
    const config = loadAppConfig();
    const operator = await this.evaluateOperatorAccess(userId);
    const activeEnvironmentCount = await this.prisma.infraEnvironment.count({
      where: {
        status: { in: ACTIVE_CAP_ENV_STATUSES },
      },
    });

    const setupRequirements: string[] = [];
    if (!config.infra.awsEnabled) {
      setupRequirements.push(
        'Enable opt-in AWS mode in .env.dev (INFRA_AWS_ENABLED=true) and start the isolated aws-infra Compose profile.',
      );
    }
    if (!config.infra.stateBucket) {
      setupRequirements.push(
        'Configure INFRA_STATE_BUCKET in .env.dev with your approved/bootstrapped S3 state bucket in ap-south-1.',
      );
    }
    if (!config.infra.planProfile) {
      setupRequirements.push(
        'Configure a short-lived console/SSO login profile in .local-secrets/aws-session and set INFRA_AWS_PLAN_PROFILE / INFRA_AWS_APPLY_PROFILE.',
      );
    }
    if (!config.infra.allowedAccountId) {
      setupRequirements.push(
        'Set INFRA_ALLOWED_ACCOUNT_ID to your expected 12-digit AWS account ID so mismatched accounts fail closed.',
      );
    }

    return {
      awsEnabled: config.infra.awsEnabled,
      defaultRegion: config.infra.defaultRegion,
      allowedRegions: config.infra.allowedRegions,
      activeEnvironmentCap: config.infra.activeEnvironmentCap,
      activeEnvironmentCount,
      backendConfigured: Boolean(config.infra.stateBucket),
      stateBucketMasked: maskBucketName(config.infra.stateBucket),
      planProfileConfigured: Boolean(config.infra.planProfile),
      applyProfileConfigured: Boolean(config.infra.applyProfile || config.infra.planProfile),
      canRequestPlan: config.infra.awsEnabled && Boolean(config.infra.stateBucket),
      canApprove: operator.canApprove,
      operatorPolicySummary: operator.policySummary,
      setupRequirements,
      pricingRetrievedDate: '2026-12-16',
    };
  }

  private toEnvironmentDto(record: InfraEnvironment): InfraEnvironmentDto {
    const config = loadAppConfig();
    const fallbackBucket = record.backendBucket || config.infra.stateBucket;
    return {
      id: record.id,
      projectId: record.projectId,
      provider: record.provider,
      environmentName: record.environmentName,
      stackId: record.stackId,
      status: record.status,
      accountIdMasked: maskAccountId(record.accountId),
      region: record.region,
      availabilityZone: record.availabilityZone,
      desiredConfigVersion: record.desiredConfigVersion,
      desiredConfig: (record.desiredConfig as InfraEnvironmentConfigDto | null) ?? null,
      backendBucketMasked: maskBucketName(fallbackBucket),
      backendKey: record.backendKey,
      backendRegion: record.backendRegion ?? record.region,
      stateLineage: record.stateLineage,
      stateSerial: record.stateSerial,
      sourceHash: record.sourceHash,
      lockfileHash: record.lockfileHash,
      verifiedAccountIdMasked: maskAccountId(record.verifiedAccountId),
      verifiedRegion: record.verifiedRegion,
      verifiedAt: record.verifiedAt?.toISOString() ?? null,
      observedResources:
        (record.observedResources as InfraObservedResourcesDto | null) ?? null,
      driftDetected: record.driftDetected,
      lastDriftCheckedAt: record.lastDriftCheckedAt?.toISOString() ?? null,
      lastPlanAt: record.lastPlanAt?.toISOString() ?? null,
      lastAppliedAt: record.lastAppliedAt?.toISOString() ?? null,
      destroyedAt: record.destroyedAt?.toISOString() ?? null,
      lastErrorCode: record.lastErrorCode,
      lastErrorMessage: record.lastErrorMessage,
      lastResidualReport:
        (record.lastResidualReport as InfraResidualItemDto[] | null) ?? null,
      cloudwatchMetricsEnabled: record.cloudwatchMetricsEnabled,
      cloudwatchLogsEnabled: record.cloudwatchLogsEnabled,
      cloudwatchLogGroupName: record.cloudwatchLogGroupName,
      cloudwatchLogRetentionDays: record.cloudwatchLogRetentionDays,
      cloudwatchLastExportAt: record.cloudwatchLastExportAt?.toISOString() ?? null,
      cloudwatchLastExportError: record.cloudwatchLastExportError,
      cloudwatchMetricsLastAt: record.cloudwatchMetricsLastAt?.toISOString() ?? null,
      cloudwatchMetricsLastError: record.cloudwatchMetricsLastError,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private toPlanDto(
    record: InfraPlan & {
      approvedBy?: { displayName: string } | null;
      rejectedBy?: { displayName: string } | null;
    },
  ): InfraPlanDto {
    return {
      id: record.id,
      environmentId: record.environmentId,
      projectId: record.projectId,
      intent: record.intent,
      approvalStatus: record.approvalStatus,
      isDestroyPlan: record.isDestroyPlan,
      accountIdMasked: maskAccountId(record.accountId) ?? '********',
      region: record.region,
      desiredConfigVersion: record.desiredConfigVersion,
      normalizedInputs: record.normalizedInputs as unknown as InfraEnvironmentConfigDto,
      planSha256: record.planSha256,
      sourceHash: record.sourceHash,
      lockfileHash: record.lockfileHash,
      terraformVersion: record.terraformVersion,
      providerVersion: record.providerVersion,
      stateLineage: record.stateLineage,
      stateSerial: record.stateSerial,
      changeSummary: record.changeSummary as unknown as InfraPlanChangeSummaryDto,
      riskFlags: record.riskFlags as unknown as InfraRiskFlagDto[],
      costEstimate: record.costEstimate as unknown as InfraCostEstimateDto,
      hasChanges: record.hasChanges,
      expiresAt: record.expiresAt.toISOString(),
      approvedByUserId: record.approvedByUserId,
      approvedByDisplayName: record.approvedBy?.displayName ?? null,
      approvedAt: record.approvedAt?.toISOString() ?? null,
      approvalNote: record.approvalNote,
      rejectedByUserId: record.rejectedByUserId,
      rejectedByDisplayName: record.rejectedBy?.displayName ?? null,
      rejectedAt: record.rejectedAt?.toISOString() ?? null,
      rejectionReason: record.rejectionReason,
      consumedAt: record.consumedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
    };
  }

  private toOperationDto(record: InfraOperation): InfraOperationDto {
    return {
      id: record.id,
      environmentId: record.environmentId,
      projectId: record.projectId,
      planId: record.planId,
      type: record.type,
      status: record.status,
      correlationId: record.correlationId,
      phase: record.phase,
      attemptNumber: record.attemptNumber,
      cancelRequestedAt: record.cancelRequestedAt?.toISOString() ?? null,
      failureCode: record.failureCode,
      failureMessage: record.failureMessage,
      queuedAt: record.queuedAt.toISOString(),
      startedAt: record.startedAt?.toISOString() ?? null,
      finishedAt: record.finishedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private toEventDto(record: InfraOperationEvent): InfraOperationEventDto {
    return {
      id: record.id,
      seq: record.seq,
      environmentId: record.environmentId,
      operationId: record.operationId,
      type: record.type,
      level: record.level,
      status: record.status,
      environmentStatus: record.environmentStatus,
      phase: record.phase,
      message: record.message,
      metadata: (record.metadata as Record<string, unknown> | null) ?? null,
      createdAt: record.createdAt.toISOString(),
    };
  }

  estimateCost(input: EstimateInfraCostInput): InfraCostEstimateDto {
    return calculateAwsDemoCostEstimate({
      instanceType: input.instanceType,
      rootVolumeSizeGb: input.rootVolumeSizeGb,
      assignPublicIp: input.assignPublicIp,
      enableEcr: input.enableEcr,
      demoHours: input.estimatedDemoHours,
    });
  }

  async getEnvironmentDetail(
    userId: string,
    projectId: string,
  ): Promise<InfraEnvironmentDetailResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const capability = await this.getCapability(userId);
    const environment = await this.prisma.infraEnvironment.findUnique({
      where: { projectId },
    });

    const desired = (environment?.desiredConfig as InfraEnvironmentConfigDto | null) ?? null;
    const previewCostEstimate = calculateAwsDemoCostEstimate({
      instanceType: desired?.instanceType ?? AWS_DEMO_ALLOWED_INSTANCE_TYPES[0],
      rootVolumeSizeGb: desired?.rootVolumeSizeGb ?? 30,
      assignPublicIp: desired?.assignPublicIp ?? true,
      enableEcr: desired?.enableEcr ?? true,
      demoHours: desired?.estimatedDemoHours ?? 4,
    });

    if (!environment) {
      return {
        capability,
        environment: null,
        activeOperation: null,
        pendingPlan: null,
        recentPlans: [],
        recentOperations: [],
        events: [],
        previewCostEstimate,
      };
    }

    // Expire overdue unconsumed plans deterministically on read
    await this.prisma.infraPlan.updateMany({
      where: {
        environmentId: environment.id,
        approvalStatus: {
          in: [InfraPlanApprovalStatus.PENDING, InfraPlanApprovalStatus.APPROVED],
        },
        expiresAt: { lte: new Date() },
      },
      data: {
        approvalStatus: InfraPlanApprovalStatus.EXPIRED,
      },
    });

    const [plans, operations, events] = await Promise.all([
      this.prisma.infraPlan.findMany({
        where: { environmentId: environment.id },
        include: {
          approvedBy: { select: { displayName: true } },
          rejectedBy: { select: { displayName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      this.prisma.infraOperation.findMany({
        where: { environmentId: environment.id },
        orderBy: { createdAt: 'desc' },
        take: 12,
      }),
      this.prisma.infraOperationEvent.findMany({
        where: { environmentId: environment.id },
        orderBy: { seq: 'desc' },
        take: 80,
      }),
    ]);

    const activeOp =
      operations.find(
        (op) =>
          op.status === InfraOperationStatus.QUEUED ||
          op.status === InfraOperationStatus.IN_PROGRESS,
      ) ?? null;

    const pendingPlanRecord =
      plans.find(
        (plan) =>
          (plan.approvalStatus === InfraPlanApprovalStatus.PENDING ||
            plan.approvalStatus === InfraPlanApprovalStatus.APPROVED) &&
          plan.expiresAt.getTime() > Date.now(),
      ) ?? null;

    return {
      capability,
      environment: this.toEnvironmentDto(environment),
      activeOperation: activeOp ? this.toOperationDto(activeOp) : null,
      pendingPlan: pendingPlanRecord ? this.toPlanDto(pendingPlanRecord) : null,
      recentPlans: plans.map((p) => this.toPlanDto(p)),
      recentOperations: operations.map((op) => this.toOperationDto(op)),
      events: events.reverse().map((ev) => this.toEventDto(ev)),
      previewCostEstimate,
    };
  }

  async saveConfig(
    userId: string,
    projectId: string,
    input: SaveInfraConfigInput,
  ): Promise<InfraEnvironmentDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const config = loadAppConfig();

    if (!config.infra.allowedRegions.includes(input.region)) {
      throw new BadRequestException({
        code: 'INFRA_REGION_NOT_ALLOWED',
        message: `Region ${input.region} is not enabled on this installation.`,
      });
    }

    if (!isSubnetInsideVpc(input.vpcCidr, input.publicSubnetCidr)) {
      throw new BadRequestException({
        code: 'INFRA_SUBNET_OUTSIDE_VPC',
        message: `Public subnet CIDR (${input.publicSubnetCidr}) must fall cleanly inside VPC CIDR (${input.vpcCidr}).`,
      });
    }

    const normalizedConfig: InfraEnvironmentConfigDto = {
      environmentName: input.environmentName,
      region: input.region,
      availabilityZone: input.availabilityZone,
      instanceType: input.instanceType,
      vpcCidr: input.vpcCidr,
      publicSubnetCidr: input.publicSubnetCidr,
      rootVolumeSizeGb: input.rootVolumeSizeGb,
      rootVolumeDeleteOnTermination: input.rootVolumeDeleteOnTermination,
      assignPublicIp: input.assignPublicIp,
      enableEcr: input.enableEcr,
      appIngressCidr: input.appIngressCidr ?? null,
      appHttpDemoAcknowledged: Boolean(input.appHttpDemoAcknowledged),
      instanceProfileName:
        input.instanceProfileName || config.infra.defaultInstanceProfileName,
      pinnedAmiId: input.pinnedAmiId ?? null,
      estimatedDemoHours: input.estimatedDemoHours,
      preflightAcknowledgements: {
        confirmedAccountAndBilling: input.preflightAcknowledgements.confirmedAccountAndBilling,
        confirmedServiceQuotas: input.preflightAcknowledgements.confirmedServiceQuotas,
        acknowledgedCostAndUnknowns: input.preflightAcknowledgements.acknowledgedCostAndUnknowns,
        operatorNotes: input.preflightAcknowledgements.operatorNotes ?? '',
      },
    };

    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.infraEnvironment.findUnique({
        where: { projectId },
      });

      if (existing?.activeOperationId) {
        const runningOp = await tx.infraOperation.findUnique({
          where: { id: existing.activeOperationId },
          select: { status: true },
        });
        if (
          runningOp &&
          (runningOp.status === InfraOperationStatus.QUEUED ||
            runningOp.status === InfraOperationStatus.IN_PROGRESS)
        ) {
          throw new ConflictException({
            code: 'INFRA_OPERATION_IN_PROGRESS',
            message:
              'Wait for the active infrastructure operation to complete before changing environment configuration.',
          });
        }
      }

      const stackId = existing?.stackId ?? crypto.randomUUID();
      const accountScope =
        existing?.accountId || config.infra.allowedAccountId || 'unverified-account';
      const backendKey =
        existing?.backendKey ??
        buildInfraBackendKey(
          config.infra.statePrefix,
          accountScope,
          normalizedConfig.region,
          normalizedConfig.environmentName,
          stackId,
        );

      const nextStatus =
        existing &&
        (existing.status === InfraEnvironmentStatus.READY ||
          existing.status === InfraEnvironmentStatus.DRIFTED ||
          existing.status === InfraEnvironmentStatus.DESTROYED ||
          existing.status === InfraEnvironmentStatus.NEEDS_RECONCILIATION)
          ? existing.status
          : InfraEnvironmentStatus.NOT_CONFIGURED;

      const updated = existing
        ? await tx.infraEnvironment.update({
            where: { id: existing.id },
            data: {
              region: normalizedConfig.region,
              availabilityZone: normalizedConfig.availabilityZone,
              desiredConfigVersion: { increment: 1 },
              desiredConfig: normalizedConfig as unknown as Prisma.InputJsonValue,
              backendBucket: config.infra.stateBucket || existing.backendBucket,
              backendRegion: normalizedConfig.region,
              backendKey,
              status:
                existing.status === InfraEnvironmentStatus.AWAITING_APPROVAL
                  ? existing.lastAppliedAt && !existing.destroyedAt
                    ? existing.driftDetected
                      ? InfraEnvironmentStatus.DRIFTED
                      : InfraEnvironmentStatus.READY
                    : InfraEnvironmentStatus.NOT_CONFIGURED
                  : nextStatus,
            },
          })
        : await tx.infraEnvironment.create({
            data: {
              id: crypto.randomUUID(),
              projectId,
              stackId,
              environmentName: normalizedConfig.environmentName,
              status: InfraEnvironmentStatus.NOT_CONFIGURED,
              accountId: config.infra.allowedAccountId || null,
              region: normalizedConfig.region,
              availabilityZone: normalizedConfig.availabilityZone,
              desiredConfigVersion: 1,
              desiredConfig: normalizedConfig as unknown as Prisma.InputJsonValue,
              backendBucket: config.infra.stateBucket || null,
              backendRegion: normalizedConfig.region,
              backendKey,
            },
          });

      // Supersede any unconsumed plans tied to an older config revision
      await tx.infraPlan.updateMany({
        where: {
          environmentId: updated.id,
          approvalStatus: {
            in: [InfraPlanApprovalStatus.PENDING, InfraPlanApprovalStatus.APPROVED],
          },
          desiredConfigVersion: { lt: updated.desiredConfigVersion },
        },
        data: {
          approvalStatus: InfraPlanApprovalStatus.SUPERSEDED,
        },
      });

      // Configuration change requires fresh review on any waiting pending AWS deployment
      await tx.pendingAwsDeployment.updateMany({
        where: {
          infraEnvironmentId: updated.id,
          status: 'WAITING_FOR_INFRA',
          desiredConfigVersion: { lt: updated.desiredConfigVersion },
        },
        data: {
          status: 'BLOCKED',
          blockedReason:
            'Infrastructure configuration changed after deployment link. Review infrastructure plan and request a fresh deployment.',
        },
      });

      await tx.infraOperationEvent.create({
        data: {
          environmentId: updated.id,
          actorUserId: userId,
          type: 'CONFIG_SAVED',
          level: DeploymentEventLevel.INFO,
          environmentStatus: updated.status,
          message: `Saved AWS (${updated.region}) configuration v${updated.desiredConfigVersion} (${normalizedConfig.instanceType}, ${normalizedConfig.availabilityZone}).`,
        },
      });

      return updated;
    });

    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: result.id,
    });

    return this.toEnvironmentDto(result);
  }

  private assertChecklistComplete(cfg: InfraEnvironmentConfigDto): void {
    const acks = cfg.preflightAcknowledgements;
    if (
      !acks.confirmedAccountAndBilling ||
      !acks.confirmedServiceQuotas ||
      !acks.acknowledgedCostAndUnknowns
    ) {
      throw new BadRequestException({
        code: 'INFRA_PREFLIGHT_ACKS_REQUIRED',
        message:
          'Complete all three operator pre-apply confirmations (account/billing/budget, service quotas, and cost/unknowns acknowledgement) before continuing.',
      });
    }
  }

  async queueReadOrPlanOperation(
    userId: string,
    projectId: string,
    type: 'PLAN' | 'DRIFT_CHECK' | 'RECONCILE_PLAN' | 'DESTROY_PLAN',
    idempotencyKey: string,
  ): Promise<InfraOperationResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const config = loadAppConfig();

    if (!config.infra.awsEnabled) {
      throw new ConflictException({
        code: 'INFRA_AWS_DISABLED',
        message:
          'AWS infrastructure execution is disabled by default on this installation (INFRA_AWS_ENABLED=false). Local Mode does not require AWS.',
      });
    }

    if (!config.infra.stateBucket) {
      throw new BadRequestException({
        code: 'INFRA_BACKEND_NOT_CONFIGURED',
        message:
          'Configure INFRA_STATE_BUCKET before queueing Terraform operations against the remote S3 state backend.',
      });
    }

    const existingByIdem = await this.prisma.infraOperation.findUnique({
      where: {
        projectId_idempotencyKey: { projectId, idempotencyKey },
      },
      include: { environment: true },
    });
    if (existingByIdem) {
      return {
        environment: this.toEnvironmentDto(existingByIdem.environment),
        operation: this.toOperationDto(existingByIdem),
      };
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INFRA_CAP_ADVISORY_LOCK_KEY})`;

      const env = await tx.infraEnvironment.findUnique({
        where: { projectId },
      });
      if (!env || !env.desiredConfig || env.desiredConfigVersion < 1) {
        throw new BadRequestException({
          code: 'INFRA_CONFIG_REQUIRED',
          message: 'Save an AWS environment configuration before requesting a Terraform operation.',
        });
      }

      const desiredCfg = env.desiredConfig as unknown as InfraEnvironmentConfigDto;
      if (type !== 'DRIFT_CHECK' && type !== 'DESTROY_PLAN') {
        this.assertChecklistComplete(desiredCfg);
      }

      if (type === 'DRIFT_CHECK') {
        if (
          env.status !== InfraEnvironmentStatus.READY &&
          env.status !== InfraEnvironmentStatus.DRIFTED
        ) {
          throw new ConflictException({
            code: 'INFRA_DRIFT_REQUIRES_PROVISIONED_ENV',
            message: 'Drift detection is only available for a provisioned AWS environment.',
          });
        }
      }

      if (type === 'DESTROY_PLAN') {
        if (
          env.status === InfraEnvironmentStatus.NOT_CONFIGURED ||
          env.status === InfraEnvironmentStatus.DESTROYED
        ) {
          throw new ConflictException({
            code: 'INFRA_NOTHING_TO_DESTROY',
            message: 'There is no provisioned AWS infrastructure state to destroy.',
          });
        }
        const [activeRuntime, activeRuntimeOp, waitingPending] = await Promise.all([
          tx.applicationRuntime.findUnique({
            where: { projectId_target: { projectId, target: DeployTarget.AWS } },
            select: { observedState: true },
          }),
          tx.runtimeOperation.findFirst({
            where: {
              projectId,
              target: DeployTarget.AWS,
              status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
            },
            select: { id: true, type: true },
          }),
          tx.pendingAwsDeployment.findFirst({
            where: { projectId, status: 'WAITING_FOR_INFRA' },
            select: { id: true },
          }),
        ]);
        if (activeRuntimeOp) {
          throw new ConflictException({
            code: 'AWS_RUNTIME_OPERATION_ACTIVE',
            message: `Wait for active AWS runtime operation (${activeRuntimeOp.type}) to finish before generating a destroy plan.`,
          });
        }
        if (waitingPending) {
          throw new ConflictException({
            code: 'AWS_PENDING_DEPLOY_ACTIVE',
            message:
              'Cancel the queued pending AWS application deployment before requesting an infrastructure destroy plan.',
          });
        }
        if (
          activeRuntime &&
          activeRuntime.observedState !== AppRuntimeState.NOT_DEPLOYED &&
          activeRuntime.observedState !== AppRuntimeState.REMOVED
        ) {
          throw new ConflictException({
            code: 'AWS_RUNTIME_ACTIVE_BLOCKS_DESTROY',
            message: `Remove the AWS application runtime (currently "${activeRuntime.observedState}") from the Builds / Runtime panel before destroying its EC2 infrastructure.`,
          });
        }
      }

      // Enforce active cap before creating plans for another environment
      if (type === 'PLAN' && !ACTIVE_CAP_ENV_STATUSES.includes(env.status)) {
        const otherActive = await tx.infraEnvironment.count({
          where: {
            id: { not: env.id },
            status: { in: ACTIVE_CAP_ENV_STATUSES },
          },
        });
        if (otherActive >= config.infra.activeEnvironmentCap) {
          throw new ConflictException({
            code: 'INFRA_ENVIRONMENT_CAP_REACHED',
            message: `This installation caps active AWS demo environments at ${config.infra.activeEnvironmentCap}. Destroy the existing environment before planning a new one.`,
          });
        }
      }

      const activeOp = await tx.infraOperation.findFirst({
        where: {
          environmentId: env.id,
          status: {
            in: [InfraOperationStatus.QUEUED, InfraOperationStatus.IN_PROGRESS],
          },
        },
        select: { id: true, type: true },
      });
      if (activeOp) {
        throw new ConflictException({
          code: 'INFRA_OPERATION_IN_PROGRESS',
          message: `An infrastructure operation (${activeOp.type}) is already queued or running.`,
        });
      }

      const opId = crypto.randomUUID();
      const correlationId = crypto.randomUUID();
      const fencingToken = crypto.randomBytes(16).toString('hex');
      const opType =
        type === 'PLAN'
          ? InfraOperationType.PLAN
          : type === 'DRIFT_CHECK'
            ? InfraOperationType.DRIFT_CHECK
            : type === 'RECONCILE_PLAN'
              ? InfraOperationType.RECONCILE_PLAN
              : InfraOperationType.DESTROY_PLAN;

      const op = await tx.infraOperation.create({
        data: {
          id: opId,
          environmentId: env.id,
          projectId,
          requestedByUserId: userId,
          type: opType,
          status: InfraOperationStatus.QUEUED,
          idempotencyKey,
          correlationId,
          phase: 'QUEUED',
          fencingToken,
        },
      });

      const nextEnvStatus =
        type === 'DRIFT_CHECK'
          ? env.status
          : InfraEnvironmentStatus.PLANNING;

      const updatedEnv = await tx.infraEnvironment.update({
        where: { id: env.id },
        data: {
          status: nextEnvStatus,
          activeOperationId: op.id,
          lockFencingToken: fencingToken,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      const payload: InfraOperationJobPayload = {
        kind: 'INFRA_OPERATION',
        infraOperationId: op.id,
        environmentId: env.id,
        projectId,
        type: opType,
        fencingToken,
      };

      await tx.deploymentOutbox.create({
        data: {
          id: crypto.randomUUID(),
          infraOperationId: op.id,
          jobId: `infra-op-${op.id}`,
          jobName: INFRA_OPERATION_JOB_NAME,
          payload: payload as unknown as Prisma.InputJsonValue,
          status: DeploymentOutboxStatus.PENDING,
        },
      });

      await tx.infraOperationEvent.create({
        data: {
          environmentId: env.id,
          operationId: op.id,
          actorUserId: userId,
          type: `${type}_QUEUED`,
          level: DeploymentEventLevel.INFO,
          status: InfraOperationStatus.QUEUED,
          environmentStatus: nextEnvStatus,
          phase: 'QUEUED',
          message: `Queued ${opType} against ${env.region} (v${env.desiredConfigVersion}).`,
        },
      });

      return { env: updatedEnv, op };
    });

    await this.outboxRelay.publishInfraOperationNow(created.op.id);
    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: created.env.id,
      operationId: created.op.id,
    });

    return {
      environment: this.toEnvironmentDto(created.env),
      operation: this.toOperationDto(created.op),
    };
  }

  async approvePlan(
    userId: string,
    projectId: string,
    planId: string,
    input: ApproveInfraPlanInput,
  ): Promise<InfraPlanDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(planId).success) {
      throw new NotFoundException({ code: 'INFRA_PLAN_NOT_FOUND', message: 'Plan not found.' });
    }

    const operator = await this.evaluateOperatorAccess(userId);
    if (!operator.canApprove) {
      throw new ForbiddenException({
        code: 'INFRA_OPERATOR_REQUIRED',
        message: operator.policySummary,
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const plan = await tx.infraPlan.findFirst({
        where: { id: planId, projectId },
        include: { environment: true },
      });
      if (!plan) {
        throw new NotFoundException({ code: 'INFRA_PLAN_NOT_FOUND', message: 'Plan not found.' });
      }
      if (plan.environment.status === InfraEnvironmentStatus.NEEDS_RECONCILIATION) {
        throw new ConflictException({
          code: 'INFRA_NEEDS_RECONCILIATION',
          message: 'Run a fresh reconciliation plan before approving changes on an uncertain state.',
        });
      }
      if (plan.expiresAt.getTime() <= Date.now()) {
        await tx.infraPlan.update({
          where: { id: plan.id },
          data: { approvalStatus: InfraPlanApprovalStatus.EXPIRED },
        });
        throw new ConflictException({
          code: 'INFRA_PLAN_EXPIRED',
          message: 'This plan expired. Request a fresh Terraform plan before approving.',
        });
      }
      if (plan.approvalStatus !== InfraPlanApprovalStatus.PENDING) {
        throw new ConflictException({
          code: 'INFRA_PLAN_NOT_PENDING',
          message: `Cannot approve a plan in state ${plan.approvalStatus}.`,
        });
      }
      if (plan.desiredConfigVersion !== plan.environment.desiredConfigVersion) {
        await tx.infraPlan.update({
          where: { id: plan.id },
          data: { approvalStatus: InfraPlanApprovalStatus.SUPERSEDED },
        });
        throw new ConflictException({
          code: 'INFRA_PLAN_STALE',
          message:
            'Environment configuration changed after this plan was generated. Generate a new plan.',
        });
      }

      const approved = await tx.infraPlan.update({
        where: { id: plan.id },
        data: {
          approvalStatus: InfraPlanApprovalStatus.APPROVED,
          approvedByUserId: userId,
          approvedAt: new Date(),
          approvalNote: input.note || null,
        },
        include: {
          approvedBy: { select: { displayName: true } },
          rejectedBy: { select: { displayName: true } },
        },
      });

      await tx.infraOperationEvent.create({
        data: {
          environmentId: plan.environmentId,
          actorUserId: userId,
          type: 'PLAN_APPROVED',
          level: DeploymentEventLevel.INFO,
          environmentStatus: plan.environment.status,
          message: `Operator approved immutable ${approved.isDestroyPlan ? 'DESTROY ' : ''}plan ${approved.planSha256.slice(0, 12)} (${operator.policySummary}).`,
        },
      });

      return approved;
    });

    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: updated.environmentId,
    });

    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.OPERATOR,
      actorLabel: 'operator',
      projectId,
      target: DeployTarget.AWS,
      environmentId: updated.environmentId,
      action: 'INFRA_PLAN_APPROVED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Approved ${updated.isDestroyPlan ? 'DESTROY ' : ''}Terraform plan ${updated.planSha256.slice(0, 12)}.`,
      correlationId: updated.id,
      metadata: { planId: updated.id, isDestroyPlan: updated.isDestroyPlan },
    });

    return this.toPlanDto(updated);
  }

  async rejectPlan(
    userId: string,
    projectId: string,
    planId: string,
    input: RejectInfraPlanInput,
  ): Promise<InfraPlanDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(planId).success) {
      throw new NotFoundException({ code: 'INFRA_PLAN_NOT_FOUND', message: 'Plan not found.' });
    }

    const operator = await this.evaluateOperatorAccess(userId);
    if (!operator.canApprove) {
      throw new ForbiddenException({
        code: 'INFRA_OPERATOR_REQUIRED',
        message: operator.policySummary,
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const plan = await tx.infraPlan.findFirst({
        where: { id: planId, projectId },
        include: { environment: true },
      });
      if (!plan) {
        throw new NotFoundException({ code: 'INFRA_PLAN_NOT_FOUND', message: 'Plan not found.' });
      }
      if (
        plan.approvalStatus !== InfraPlanApprovalStatus.PENDING &&
        plan.approvalStatus !== InfraPlanApprovalStatus.APPROVED
      ) {
        throw new ConflictException({
          code: 'INFRA_PLAN_NOT_REJECTABLE',
          message: `Plan in state ${plan.approvalStatus} cannot be rejected.`,
        });
      }

      const rejected = await tx.infraPlan.update({
        where: { id: plan.id },
        data: {
          approvalStatus: InfraPlanApprovalStatus.REJECTED,
          rejectedByUserId: userId,
          rejectedAt: new Date(),
          rejectionReason: input.reason,
        },
        include: {
          approvedBy: { select: { displayName: true } },
          rejectedBy: { select: { displayName: true } },
        },
      });

      const restoredStatus = plan.environment.lastAppliedAt && !plan.environment.destroyedAt
        ? plan.environment.driftDetected
          ? InfraEnvironmentStatus.DRIFTED
          : InfraEnvironmentStatus.READY
        : InfraEnvironmentStatus.NOT_CONFIGURED;

      if (plan.environment.status === InfraEnvironmentStatus.AWAITING_APPROVAL) {
        await tx.infraEnvironment.update({
          where: { id: plan.environmentId },
          data: { status: restoredStatus },
        });
      }

      await tx.pendingAwsDeployment.updateMany({
        where: {
          infraEnvironmentId: plan.environmentId,
          status: 'WAITING_FOR_INFRA',
        },
        data: {
          status: 'BLOCKED',
          linkedInfraPlanId: plan.id,
          blockedReason: `Terraform plan ${plan.planSha256.slice(0, 12)} was rejected: ${input.reason}`,
        },
      });

      await tx.infraOperationEvent.create({
        data: {
          environmentId: plan.environmentId,
          actorUserId: userId,
          type: 'PLAN_REJECTED',
          level: DeploymentEventLevel.WARN,
          environmentStatus: restoredStatus,
          message: `Plan ${plan.planSha256.slice(0, 12)} rejected by operator: ${input.reason}`,
        },
      });

      return rejected;
    });

    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: updated.environmentId,
    });

    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.OPERATOR,
      actorLabel: 'operator',
      projectId,
      target: DeployTarget.AWS,
      environmentId: updated.environmentId,
      action: 'INFRA_PLAN_REJECTED',
      decision: AuditDecision.DENY,
      outcome: AuditOutcome.BLOCKED,
      summary: `Rejected Terraform plan ${updated.planSha256.slice(0, 12)}: ${input.reason}`,
      correlationId: updated.id,
      metadata: { planId: updated.id },
    });

    return this.toPlanDto(updated);
  }

  async executeApprovedPlan(
    userId: string,
    projectId: string,
    planId: string,
    input: ExecuteInfraPlanInput,
  ): Promise<InfraOperationResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(planId).success) {
      throw new NotFoundException({ code: 'INFRA_PLAN_NOT_FOUND', message: 'Plan not found.' });
    }

    const config = loadAppConfig();
    if (!config.infra.awsEnabled) {
      throw new ConflictException({
        code: 'INFRA_AWS_DISABLED',
        message: 'AWS infrastructure execution is disabled (INFRA_AWS_ENABLED=false).',
      });
    }

    const operator = await this.evaluateOperatorAccess(userId);
    if (!operator.canApprove) {
      throw new ForbiddenException({
        code: 'INFRA_OPERATOR_REQUIRED',
        message: operator.policySummary,
      });
    }

    const existingByIdem = await this.prisma.infraOperation.findUnique({
      where: {
        projectId_idempotencyKey: { projectId, idempotencyKey: input.idempotencyKey },
      },
      include: { environment: true },
    });
    if (existingByIdem) {
      return {
        environment: this.toEnvironmentDto(existingByIdem.environment),
        operation: this.toOperationDto(existingByIdem),
      };
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INFRA_CAP_ADVISORY_LOCK_KEY})`;

      const plan = await tx.infraPlan.findFirst({
        where: { id: planId, projectId },
        include: { environment: true },
      });
      if (!plan) {
        throw new NotFoundException({ code: 'INFRA_PLAN_NOT_FOUND', message: 'Plan not found.' });
      }
      const env = plan.environment;

      if (plan.approvalStatus === InfraPlanApprovalStatus.CONSUMED || plan.consumedAt) {
        throw new ConflictException({
          code: 'INFRA_PLAN_ALREADY_CONSUMED',
          message: 'Single-use plan approval has already been consumed.',
        });
      }

      if (!plan.hasChanges && !plan.isDestroyPlan) {
        throw new BadRequestException({
          code: 'INFRA_PLAN_NO_CHANGES',
          message: 'This plan reported zero infrastructure changes; nothing to apply.',
        });
      }

      if (plan.isDestroyPlan || plan.intent === InfraPlanIntent.DESTROY) {
        if ((input.typedEnvironmentConfirm || '').trim() !== env.environmentName) {
          throw new BadRequestException({
            code: 'INFRA_DESTROY_CONFIRMATION_REQUIRED',
            message: `Type "${env.environmentName}" to authorize executing this destroy plan.`,
          });
        }
        const [activeRuntime, activeRuntimeOp, waitingPending] = await Promise.all([
          tx.applicationRuntime.findUnique({
            where: { projectId_target: { projectId, target: DeployTarget.AWS } },
            select: { observedState: true },
          }),
          tx.runtimeOperation.findFirst({
            where: {
              projectId,
              target: DeployTarget.AWS,
              status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
            },
            select: { id: true, type: true },
          }),
          tx.pendingAwsDeployment.findFirst({
            where: { projectId, status: 'WAITING_FOR_INFRA' },
            select: { id: true },
          }),
        ]);
        if (activeRuntimeOp || waitingPending) {
          throw new ConflictException({
            code: 'AWS_RUNTIME_ACTIVE_BLOCKS_DESTROY',
            message:
              'Cancel or finish any active/pending AWS runtime operation before executing infrastructure destroy.',
          });
        }
        if (
          activeRuntime &&
          activeRuntime.observedState !== AppRuntimeState.NOT_DEPLOYED &&
          activeRuntime.observedState !== AppRuntimeState.REMOVED
        ) {
          throw new ConflictException({
            code: 'AWS_RUNTIME_ACTIVE_BLOCKS_DESTROY',
            message: `Remove the AWS application runtime ("${activeRuntime.observedState}") before destroying infrastructure.`,
          });
        }

        const observed = env.observedResources as { ecrRepositoryName?: string | null } | null;
        if (observed?.ecrRepositoryName) {
          const retainedPubs = await tx.awsArtifactPublication.count({
            where: {
              infraEnvironmentId: env.id,
              status: { not: 'DELETED' },
            },
          });
          if (retainedPubs > 0) {
            throw new ConflictException({
              code: 'ECR_REPOSITORY_NOT_EMPTY',
              message: `Private ECR repository "${observed.ecrRepositoryName}" still tracks ${retainedPubs} retained image(s) and force_delete=false. Review and delete images in ECR Inventory before executing destroy.`,
            });
          }
        }
      }

      if (env.status === InfraEnvironmentStatus.NEEDS_RECONCILIATION) {
        throw new ConflictException({
          code: 'INFRA_NEEDS_RECONCILIATION',
          message:
            'Infrastructure state is uncertain after an interruption. Run a reconciliation plan before applying.',
        });
      }

      if (env.driftDetected && plan.intent !== InfraPlanIntent.RECONCILE && !plan.isDestroyPlan) {
        throw new ConflictException({
          code: 'INFRA_DRIFT_BLOCKS_STALE_APPLY',
          message:
            'External AWS drift was detected. Generate and approve a fresh reconciliation or destroy plan.',
        });
      }

      // Check active cap before consuming approval
      if (!plan.isDestroyPlan) {
        const otherActive = await tx.infraEnvironment.count({
          where: {
            id: { not: env.id },
            status: { in: ACTIVE_CAP_ENV_STATUSES },
          },
        });
        if (otherActive >= config.infra.activeEnvironmentCap) {
          throw new ConflictException({
            code: 'INFRA_ENVIRONMENT_CAP_REACHED',
            message: `Active AWS demo environment cap (${config.infra.activeEnvironmentCap}) reached by another project.`,
          });
        }
      }

      const activeOp = await tx.infraOperation.findFirst({
        where: {
          environmentId: env.id,
          status: { in: [InfraOperationStatus.QUEUED, InfraOperationStatus.IN_PROGRESS] },
        },
        select: { id: true, type: true },
      });
      if (activeOp) {
        throw new ConflictException({
          code: 'INFRA_OPERATION_IN_PROGRESS',
          message: `Cannot execute while operation ${activeOp.type} is in progress.`,
        });
      }

      const now = new Date();
      // Atomic single-use Compare-And-Set consumption of the exact approved plan
      const opId = crypto.randomUUID();
      const consumed = await tx.infraPlan.updateMany({
        where: {
          id: plan.id,
          environmentId: env.id,
          approvalStatus: InfraPlanApprovalStatus.APPROVED,
          consumedAt: null,
          expiresAt: { gt: now },
          desiredConfigVersion: env.desiredConfigVersion,
        },
        data: {
          approvalStatus: InfraPlanApprovalStatus.CONSUMED,
          consumedAt: now,
          consumedByOperationId: opId,
        },
      });

      if (consumed.count !== 1) {
        if (plan.approvalStatus !== InfraPlanApprovalStatus.APPROVED) {
          throw new ConflictException({
            code: 'INFRA_PLAN_NOT_APPROVED',
            message: `Plan requires APPROVED status (currently ${plan.approvalStatus}).`,
          });
        }
        if (plan.expiresAt <= now) {
          await tx.infraPlan.updateMany({
            where: { id: plan.id, approvalStatus: InfraPlanApprovalStatus.APPROVED },
            data: { approvalStatus: InfraPlanApprovalStatus.EXPIRED },
          });
          throw new ConflictException({
            code: 'INFRA_PLAN_EXPIRED',
            message: 'Approved plan expired before execution. Generate and approve a fresh plan.',
          });
        }
        if (plan.desiredConfigVersion !== env.desiredConfigVersion) {
          throw new ConflictException({
            code: 'INFRA_PLAN_STALE',
            message: 'Configuration changed since approval. Generate and approve a fresh plan.',
          });
        }
        throw new ConflictException({
          code: 'INFRA_PLAN_ALREADY_CONSUMED',
          message: 'Single-use plan approval has already been consumed.',
        });
      }

      const opType = plan.isDestroyPlan
        ? InfraOperationType.DESTROY_APPLY
        : InfraOperationType.APPLY;
      const fencingToken = crypto.randomBytes(16).toString('hex');

      const op = await tx.infraOperation.create({
        data: {
          id: opId,
          environmentId: env.id,
          projectId,
          requestedByUserId: userId,
          planId: plan.id,
          type: opType,
          status: InfraOperationStatus.QUEUED,
          idempotencyKey: input.idempotencyKey,
          correlationId: crypto.randomUUID(),
          phase: 'QUEUED',
          fencingToken,
        },
      });

      const nextEnvStatus = plan.isDestroyPlan
        ? InfraEnvironmentStatus.DESTROYING
        : InfraEnvironmentStatus.APPLYING;

      const updatedEnv = await tx.infraEnvironment.update({
        where: { id: env.id },
        data: {
          status: nextEnvStatus,
          activeOperationId: op.id,
          lockFencingToken: fencingToken,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });

      const payload: InfraOperationJobPayload = {
        kind: 'INFRA_OPERATION',
        infraOperationId: op.id,
        environmentId: env.id,
        projectId,
        type: opType,
        fencingToken,
      };

      await tx.deploymentOutbox.create({
        data: {
          id: crypto.randomUUID(),
          infraOperationId: op.id,
          jobId: `infra-op-${op.id}`,
          jobName: INFRA_OPERATION_JOB_NAME,
          payload: payload as unknown as Prisma.InputJsonValue,
          status: DeploymentOutboxStatus.PENDING,
        },
      });

      await tx.infraOperationEvent.create({
        data: {
          environmentId: env.id,
          operationId: op.id,
          actorUserId: userId,
          type: `${opType}_QUEUED`,
          level: DeploymentEventLevel.INFO,
          status: InfraOperationStatus.QUEUED,
          environmentStatus: nextEnvStatus,
          phase: 'QUEUED',
          message: `Consumed single-use approval for plan ${plan.planSha256.slice(0, 12)} and queued ${opType}.`,
        },
      });

      if (!plan.isDestroyPlan) {
        await tx.pendingAwsDeployment.updateMany({
          where: {
            infraEnvironmentId: env.id,
            status: 'WAITING_FOR_INFRA',
          },
          data: {
            linkedInfraPlanId: plan.id,
            linkedInfraOperationId: op.id,
          },
        });
      }

      return { env: updatedEnv, op };
    });

    await this.outboxRelay.publishInfraOperationNow(result.op.id);
    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: result.env.id,
      operationId: result.op.id,
    });

    return {
      environment: this.toEnvironmentDto(result.env),
      operation: this.toOperationDto(result.op),
    };
  }

  async cancelOperation(
    userId: string,
    projectId: string,
    operationId: string,
  ): Promise<InfraOperationDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(operationId).success) {
      throw new NotFoundException({ code: 'INFRA_OP_NOT_FOUND', message: 'Operation not found.' });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const op = await tx.infraOperation.findFirst({
        where: { id: operationId, projectId },
        include: { environment: true },
      });
      if (!op) {
        throw new NotFoundException({ code: 'INFRA_OP_NOT_FOUND', message: 'Operation not found.' });
      }

      if (op.status === InfraOperationStatus.QUEUED) {
        const cancelled = await tx.infraOperation.update({
          where: { id: op.id },
          data: {
            status: InfraOperationStatus.CANCELLED,
            cancelRequestedAt: new Date(),
            finishedAt: new Date(),
            phase: 'CANCELLED',
          },
        });

        const fallbackStatus =
          op.environment.lastAppliedAt && !op.environment.destroyedAt
            ? op.environment.driftDetected
              ? InfraEnvironmentStatus.DRIFTED
              : InfraEnvironmentStatus.READY
            : InfraEnvironmentStatus.NOT_CONFIGURED;

        await tx.infraEnvironment.update({
          where: { id: op.environmentId },
          data: {
            status: fallbackStatus,
            activeOperationId: null,
          },
        });

        await tx.infraOperationEvent.create({
          data: {
            environmentId: op.environmentId,
            operationId: op.id,
            actorUserId: userId,
            type: 'OPERATION_CANCELLED',
            level: DeploymentEventLevel.WARN,
            status: InfraOperationStatus.CANCELLED,
            environmentStatus: fallbackStatus,
            phase: 'CANCELLED',
            message: `Queued ${op.type} cancelled before execution.`,
          },
        });
        return cancelled;
      }

      if (op.status === InfraOperationStatus.IN_PROGRESS) {
        const requested = await tx.infraOperation.update({
          where: { id: op.id },
          data: {
            cancelRequestedAt: op.cancelRequestedAt ?? new Date(),
          },
        });
        await tx.infraOperationEvent.create({
          data: {
            environmentId: op.environmentId,
            operationId: op.id,
            actorUserId: userId,
            type: 'CANCEL_REQUESTED',
            level: DeploymentEventLevel.WARN,
            status: InfraOperationStatus.IN_PROGRESS,
            environmentStatus: op.environment.status,
            message: `Cancellation requested for running ${op.type}.`,
          },
        });
        return requested;
      }

      throw new ConflictException({
        code: 'INFRA_OP_TERMINAL',
        message: `Operation is already ${op.status}.`,
      });
    });

    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: updated.environmentId,
      operationId: updated.id,
    });

    return this.toOperationDto(updated);
  }

  async getInfraStreamDelta(
    userId: string,
    projectId: string,
    afterSeq: number,
  ): Promise<{
    environment: InfraEnvironmentDto | null;
    activeOperation: InfraOperationDto | null;
    pendingPlan: InfraPlanDto | null;
    events: InfraOperationEventDto[];
  }> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const env = await this.prisma.infraEnvironment.findUnique({
      where: { projectId },
    });
    if (!env) {
      return {
        environment: null,
        activeOperation: null,
        pendingPlan: null,
        events: [],
      };
    }

    const [activeOp, pendingPlan, events] = await Promise.all([
      this.prisma.infraOperation.findFirst({
        where: {
          environmentId: env.id,
          status: { in: [InfraOperationStatus.QUEUED, InfraOperationStatus.IN_PROGRESS] },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.infraPlan.findFirst({
        where: {
          environmentId: env.id,
          approvalStatus: { in: [InfraPlanApprovalStatus.PENDING, InfraPlanApprovalStatus.APPROVED] },
          expiresAt: { gt: new Date() },
        },
        include: {
          approvedBy: { select: { displayName: true } },
          rejectedBy: { select: { displayName: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.infraOperationEvent.findMany({
        where: {
          environmentId: env.id,
          seq: { gt: afterSeq },
        },
        orderBy: { seq: 'asc' },
        take: 100,
      }),
    ]);

    return {
      environment: this.toEnvironmentDto(env),
      activeOperation: activeOp ? this.toOperationDto(activeOp) : null,
      pendingPlan: pendingPlan ? this.toPlanDto(pendingPlan) : null,
      events: events.map((ev) => this.toEventDto(ev)),
    };
  }

  toPendingAwsDeploymentDto(record: PendingAwsDeployment): PendingAwsDeploymentDto {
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

  async linkPendingAwsDeployment(
    userId: string,
    projectId: string,
    input: LinkPendingAwsDeployInput,
  ): Promise<PendingAwsDeploymentDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const config = loadAppConfig();

    if (!config.infra.awsEnabled || !config.infra.awsRuntimeEnabled) {
      throw new ConflictException({
        code: 'AWS_RUNTIME_DISABLED',
        message:
          'AWS infrastructure and runtime execution must be enabled before linking a pending AWS deployment.',
      });
    }

    const prepared = await this.prisma.preparedDeployment.findFirst({
      where: { id: input.preparedDeploymentId, projectId },
    });
    if (!prepared) {
      throw new NotFoundException({
        code: 'PREPARED_DEPLOYMENT_NOT_FOUND',
        message: 'Prepared deployment snapshot not found for this project.',
      });
    }
    if (prepared.target !== DeployTarget.AWS) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_DEPLOYMENT_TARGET',
        message: 'Only AWS prepared deployment snapshots can be linked to AWS provisioning.',
      });
    }

    const snapshot = prepared.configSnapshot as unknown as PreparedConfigSnapshotDto;
    const cfgCheck = validateConfigSnapshotForTarget('AWS', snapshot);
    if (!cfgCheck.success) {
      throw new BadRequestException({
        code: 'INVALID_PREPARED_CONFIGURATION',
        message: 'Prepared application configuration is invalid for AWS deployment.',
      });
    }

    const trusted = await this.prisma.trustedRepository.findFirst({
      where: {
        repoFullName: { equals: prepared.repoFullName, mode: 'insensitive' },
        enabled: true,
      },
    });
    if (!trusted) {
      throw new ForbiddenException({
        code: 'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        message: `Repository "${prepared.repoFullName}" is not in the trusted build allowlist.`,
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.pendingAwsDeployment.findUnique({
        where: { projectId_idempotencyKey: { projectId, idempotencyKey: input.idempotencyKey } },
      });
      if (existing) {
        return existing;
      }

      const env = await tx.infraEnvironment.findUnique({ where: { projectId } });
      if (!env) {
        throw new ConflictException({
          code: 'INFRA_CONFIG_REQUIRED',
          message:
            'Save your AWS infrastructure settings in the Infrastructure tab before linking a deployment.',
        });
      }

      await tx.pendingAwsDeployment.updateMany({
        where: { projectId, status: 'WAITING_FOR_INFRA' },
        data: { status: 'CANCELLED', blockedReason: 'Superseded by newer pending AWS deployment link.' },
      });

      const activePlan = await tx.infraPlan.findFirst({
        where: {
          environmentId: env.id,
          approvalStatus: { in: [InfraPlanApprovalStatus.PENDING, InfraPlanApprovalStatus.APPROVED] },
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      });

      return tx.pendingAwsDeployment.create({
        data: {
          projectId,
          userId,
          preparedDeploymentId: prepared.id,
          infraEnvironmentId: env.id,
          linkedInfraPlanId: activePlan?.id ?? null,
          linkedInfraOperationId: env.activeOperationId,
          desiredConfigVersion: env.desiredConfigVersion,
          snapshotCommitSha: prepared.commitSha,
          snapshotConfigVersion: prepared.configVersion,
          idempotencyKey: input.idempotencyKey,
          status: 'WAITING_FOR_INFRA',
        },
      });
    });

    await this.queueService.publishInfraEventHint({
      projectId,
      environmentId: created.infraEnvironmentId,
    });

    return this.toPendingAwsDeploymentDto(created);
  }

  async cancelPendingAwsDeployment(
    userId: string,
    projectId: string,
    pendingId: string,
  ): Promise<PendingAwsDeploymentDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(pendingId).success) {
      throw new NotFoundException({
        code: 'PENDING_DEPLOY_NOT_FOUND',
        message: 'Pending AWS deployment not found.',
      });
    }

    const existing = await this.prisma.pendingAwsDeployment.findFirst({
      where: { id: pendingId, projectId },
    });
    if (!existing) {
      throw new NotFoundException({
        code: 'PENDING_DEPLOY_NOT_FOUND',
        message: 'Pending AWS deployment not found.',
      });
    }

    const updated =
      existing.status === 'WAITING_FOR_INFRA' || existing.status === 'BLOCKED'
        ? await this.prisma.pendingAwsDeployment.update({
            where: { id: existing.id },
            data: {
              status: 'CANCELLED',
              blockedReason: 'Cancelled by project owner.',
            },
          })
        : existing;

    return this.toPendingAwsDeploymentDto(updated);
  }

  private async assertEcrWorkerAvailable(): Promise<void> {
    const config = loadAppConfig();
    if (!config.infra.awsEnabled || !config.infra.awsRuntimeEnabled) {
      throw new ConflictException({
        code: 'AWS_RUNTIME_DISABLED',
        message:
          'AWS runtime execution is disabled (AWS_RUNTIME_ENABLED=false). Start the aws-runtime worker to inspect ECR.',
      });
    }
    const status = await this.queueService.getAwsRuntimeWorkerStatus();
    if (!status.workerOnline || !status.awsRuntimeEnabled) {
      throw new ConflictException({
        code: 'AWS_RUNTIME_WORKER_OFFLINE',
        message:
          'The isolated aws-runtime-worker is offline or disabled. Start Compose profile aws-runtime first.',
      });
    }
  }

  async listEcrInventory(
    userId: string,
    projectId: string,
  ): Promise<EcrImageInventoryResponseDto> {
    await this.projectsService.findOneForOwner(userId, projectId);
    await this.assertEcrWorkerAvailable();

    const env = await this.prisma.infraEnvironment.findUnique({ where: { projectId } });
    if (!env) {
      throw new NotFoundException({
        code: 'INFRA_ENVIRONMENT_NOT_FOUND',
        message: 'No AWS infrastructure environment exists for this project.',
      });
    }
    const observed = env.observedResources as { ecrRepositoryName?: string | null } | null;
    if (!observed?.ecrRepositoryName) {
      throw new ConflictException({
        code: 'ECR_REPOSITORY_NOT_PROVISIONED',
        message: 'No managed ECR repository is currently provisioned for this project.',
      });
    }

    return this.queueService.runAwsRuntimeTaskAndWait<EcrImageInventoryResponseDto>({
      jobId: `ecr-inv-${env.id}-${crypto.randomUUID().slice(0, 8)}`,
      jobName: 'ecr-inventory',
      payload: {
        kind: 'ECR_INVENTORY',
        projectId,
        infraEnvironmentId: env.id,
      },
      timeoutMs: 25_000,
    });
  }

  async deleteEcrImages(
    userId: string,
    projectId: string,
    input: DeleteEcrImagesInput,
  ): Promise<{ deletedDigests: string[]; inventory: EcrImageInventoryResponseDto }> {
    await this.projectsService.findOneForOwner(userId, projectId);
    await this.assertEcrWorkerAvailable();

    const operator = await this.evaluateOperatorAccess(userId);
    if (!operator.canApprove) {
      throw new ForbiddenException({
        code: 'INFRA_OPERATOR_REQUIRED',
        message: operator.policySummary,
      });
    }

    const env = await this.prisma.infraEnvironment.findUnique({ where: { projectId } });
    if (!env) {
      throw new NotFoundException({
        code: 'INFRA_ENVIRONMENT_NOT_FOUND',
        message: 'No AWS infrastructure environment exists for this project.',
      });
    }
    const observed = env.observedResources as { ecrRepositoryName?: string | null } | null;
    if (!observed?.ecrRepositoryName) {
      throw new ConflictException({
        code: 'ECR_REPOSITORY_NOT_PROVISIONED',
        message: 'No managed ECR repository is provisioned for this project.',
      });
    }

    const res = await this.queueService.runAwsRuntimeTaskAndWait<{
      deletedDigests: string[];
      inventory: EcrImageInventoryResponseDto;
    }>({
      jobId: `ecr-del-${env.id}-${crypto.randomUUID().slice(0, 8)}`,
      jobName: 'ecr-delete-images',
      payload: {
        kind: 'ECR_DELETE_IMAGES',
        projectId,
        infraEnvironmentId: env.id,
        imageDigests: input.imageDigests,
        confirmRepositoryName: input.confirmRepositoryName,
      },
      timeoutMs: 30_000,
    });

    await this.prisma.infraOperationEvent.create({
      data: {
        environmentId: env.id,
        actorUserId: userId,
        type: 'ECR_IMAGES_DELETED',
        level: DeploymentEventLevel.WARN,
        environmentStatus: env.status,
        message: `Operator deleted ${res.deletedDigests.length} reviewed image digest(s) from ECR repository ${res.inventory.repositoryName}.`,
        metadata: { deletedDigests: res.deletedDigests },
      },
    });

    return res;
  }
}
