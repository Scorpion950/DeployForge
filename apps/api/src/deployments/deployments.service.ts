import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  type ApplicationConfig,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  type BuildArtifact,
  type BuildAttempt,
  type BuildLogEntry,
  type BuildStage,
  DeploymentEventLevel,
  DeploymentOutboxStatus,
  DeploymentRunStatus,
  type DeploymentEvent,
  type DeploymentRun,
  type DeployTarget,
  type PreparedDeployment,
  PreparedDeploymentStatus,
  Prisma,
  type ProjectVariable,
  Role,
  RuntimeOperationStatus,
  type TrustedRepository,
  type VulnerabilityScanResult,
} from '@deployforge/database';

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
import {
  type ApplicationConfigDto,
  type BuildArtifactDto,
  type BuildAttemptDto,
  type BuildLogEntryDto,
  type BuildServiceStatusDto,
  type BuildStageDto,
  type DeployTarget as ContractDeployTarget,
  DEPLOYMENT_EXECUTE_BUILD_JOB_NAME,
  DEPLOYMENT_RUN_STATUS_LABELS,
  DEPLOYMENT_VALIDATE_JOB_NAME,
  type DeploymentEventDto,
  type DeploymentHandoffSummaryDto,
  type DeploymentJobPayload,
  type DeploymentRunDetailResponseDto,
  type DeploymentRunDto,
  ENV_VAR_KEY_REGEX,
  formatStructuredLog,
  type PrepareDeploymentInput,
  type PreparedConfigSnapshotDto,
  type PreparedDeploymentDto,
  type PreparedVariableRefDto,
  type ProjectConfigWorkspaceDto,
  type ProjectVariableDto,
  type QueueDeploymentInput,
  redactMetadataJson,
  redactSensitiveText,
  type RetryDeploymentRunInput,
  type SaveAppConfigInput,
  type StartBuildInput,
  type TrustedRepositoryDto,
  type TrustedRepositoryInput,
  type UpsertVariableInput,
  type VulnerabilityFindingSummaryDto,
  type VulnerabilityScanResultDto,
} from '@deployforge/contracts';
import { AuditService } from '../audit/audit.service';
import { loadAppConfig } from '../config/app-config';
import { CryptoService } from '../crypto/crypto.service';
import { GitHubService } from '../github/github.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { QueueService } from '../queue/queue.service';
import { OutboxRelayService } from './outbox-relay.service';

const MASKED_SECRET_VALUE = '••••••••';
const UuidSchema = z.string().uuid();

@Injectable()
export class DeploymentsService {
  private readonly logger = new Logger(DeploymentsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(CryptoService) private readonly cryptoService: CryptoService,
    @Inject(GitHubService) private readonly githubService: GitHubService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(OutboxRelayService) private readonly outboxRelay: OutboxRelayService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  private logStructured(params: {
    deploymentId: string;
    runId: string;
    projectId: string;
    attemptNumber: number;
    stage: string;
    severity: 'INFO' | 'WARN' | 'ERROR';
    message: string;
    correlationId: string;
  }): void {
    const line = JSON.stringify(formatStructuredLog(params));
    if (params.severity === 'ERROR') {
      this.logger.error(line);
    } else if (params.severity === 'WARN') {
      this.logger.warn(line);
    } else {
      this.logger.log(line);
    }
  }

  private readJenkinsServicePassword(): string | null {
    const config = loadAppConfig();
    try {
      const value = fs.readFileSync(config.build.jenkinsServicePasswordFile, 'utf8').trim();
      return value || null;
    } catch {
      return null;
    }
  }

  private getJenkinsAuthHeader(): string | null {
    const config = loadAppConfig();
    const password = this.readJenkinsServicePassword();
    if (!config.build.jenkinsServiceUser || !password) {
      return null;
    }
    const token = Buffer.from(
      `${config.build.jenkinsServiceUser}:${password}`,
      'utf8',
    ).toString('base64');
    return `Basic ${token}`;
  }

  private async bestEffortCancelJenkins(run: DeploymentRun): Promise<void> {
    const authHeader = this.getJenkinsAuthHeader();
    if (!authHeader) {
      return;
    }
    const config = loadAppConfig();
    const baseUrl = config.build.jenkinsUrl;
    const jobName = run.jenkinsJobName || config.build.jenkinsJobName;

    try {
      const crumbRes = await fetch(`${baseUrl}/crumbIssuer/api/json`, {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(2500),
      });
      const headers: Record<string, string> = {
        Authorization: authHeader,
      };
      if (crumbRes.ok) {
        const crumbData = (await crumbRes.json()) as {
          crumbRequestField?: string;
          crumb?: string;
        };
        if (crumbData.crumbRequestField && crumbData.crumb) {
          headers[crumbData.crumbRequestField] = crumbData.crumb;
        }
        const setCookie = crumbRes.headers.get('set-cookie');
        if (setCookie) {
          headers.Cookie = setCookie.split(';')[0];
        }
      }

      if (run.jenkinsBuildNumber && run.jenkinsBuildNumber > 0) {
        await fetch(
          `${baseUrl}/job/${encodeURIComponent(jobName)}/${run.jenkinsBuildNumber}/stop`,
          {
            method: 'POST',
            headers,
            signal: AbortSignal.timeout(3000),
          },
        ).catch(() => undefined);
      } else if (run.jenkinsQueueId) {
        await fetch(
          `${baseUrl}/queue/cancelItem?id=${encodeURIComponent(run.jenkinsQueueId)}`,
          {
            method: 'POST',
            headers,
            signal: AbortSignal.timeout(3000),
          },
        ).catch(() => undefined);
      }
    } catch {
      // Best-effort cancellation; worker polling enforces cooperative stop as well
    }
  }

  async isRepositoryAuthorizedForBuild(repoFullName: string): Promise<{
    authorized: boolean;
    reason: string | null;
  }> {
    const normalized = repoFullName.trim().toLowerCase();
    const config = loadAppConfig();

    const envAllowed = config.build.allowedRepos.some(
      (entry) => entry.toLowerCase() === normalized,
    );
    if (envAllowed) {
      return { authorized: true, reason: null };
    }

    const dbEntry = await this.prisma.trustedRepository.findFirst({
      where: {
        repoFullName: { equals: repoFullName.trim(), mode: 'insensitive' },
        enabled: true,
      },
    });
    if (dbEntry) {
      return { authorized: true, reason: null };
    }

    return {
      authorized: false,
      reason: `Repository "${repoFullName}" is not in the trusted execution allowlist (BUILD_ALLOWED_REPOS or operator policy). Public visibility does not authorize build execution.`,
    };
  }

  async getBuildServiceStatus(
    userId: string,
    projectId?: string,
  ): Promise<BuildServiceStatusDto> {
    const config = loadAppConfig();
    const authHeader = this.getJenkinsAuthHeader();
    const jenkinsConfigured = Boolean(config.build.jenkinsUrl && authHeader);

    let jenkinsAvailable = false;
    let jenkinsMessage = jenkinsConfigured
      ? 'Jenkins build controller is unavailable.'
      : 'Jenkins service credentials are not configured on this server.';

    if (jenkinsConfigured && authHeader) {
      try {
        const res = await fetch(`${config.build.jenkinsUrl}/api/json`, {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          jenkinsAvailable = true;
          jenkinsMessage = 'Jenkins build controller connected.';
        } else {
          jenkinsMessage = `Jenkins controller responded with HTTP ${res.status}.`;
        }
      } catch {
        jenkinsAvailable = false;
        jenkinsMessage = 'Jenkins build controller is temporarily unreachable.';
      }
    }

    let registryAvailable: boolean;
    try {
      const regRes = await fetch(`${config.build.registryUrl}/v2/`, {
        signal: AbortSignal.timeout(2000),
      });
      registryAvailable = regRes.ok;
    } catch {
      registryAvailable = false;
    }

    const dbTrusted = await this.prisma.trustedRepository.findMany({
      where: { enabled: true },
      orderBy: { repoFullName: 'asc' },
      select: { repoFullName: true },
    });
    const trustedSet = new Set<string>([
      ...config.build.allowedRepos,
      ...dbTrusted.map((r) => r.repoFullName),
    ]);

    let executionAuthorizedForRepo: boolean | undefined;
    let executionPolicyReason: string | null | undefined;

    if (projectId) {
      await this.projectsService.findOneForOwner(userId, projectId);
      const repo = await this.prisma.projectRepository.findUnique({
        where: { projectId },
      });
      if (repo) {
        const authCheck = await this.isRepositoryAuthorizedForBuild(repo.fullName);
        executionAuthorizedForRepo = authCheck.authorized;
        executionPolicyReason = authCheck.reason;
      }
    }

    return {
      jenkinsConfigured,
      jenkinsAvailable,
      jenkinsMessage,
      registryAvailable,
      buildkitConfigured: Boolean(config.build.buildkitAddr),
      executionAuthorizedForRepo,
      executionPolicyReason,
      trustedRepositories: Array.from(trustedSet).sort((a, b) => a.localeCompare(b)),
      appGatewayPort: config.runtime.appGatewayPort,
    };
  }

  toTrustedRepositoryDto(record: TrustedRepository): TrustedRepositoryDto {
    return {
      id: record.id,
      repoFullName: record.repoFullName,
      githubRepoId: record.githubRepoId,
      enabled: record.enabled,
      notes: record.notes,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  async listTrustedRepositories(): Promise<TrustedRepositoryDto[]> {
    const rows = await this.prisma.trustedRepository.findMany({
      orderBy: { repoFullName: 'asc' },
    });
    return rows.map((row) => this.toTrustedRepositoryDto(row));
  }

  async addTrustedRepository(
    userId: string,
    userRole: string,
    input: TrustedRepositoryInput,
  ): Promise<TrustedRepositoryDto> {
    if (userRole !== Role.ADMINISTRATOR) {
      throw new ForbiddenException({
        code: 'ADMINISTRATOR_REQUIRED',
        message: 'Only platform administrators can modify trusted repository policies.',
      });
    }
    const saved = await this.prisma.trustedRepository.upsert({
      where: { repoFullName: input.repoFullName },
      create: {
        repoFullName: input.repoFullName,
        enabled: true,
        notes: input.notes ?? '',
        createdByUserId: userId,
      },
      update: {
        enabled: true,
        notes: input.notes ?? '',
      },
    });
    return this.toTrustedRepositoryDto(saved);
  }

  async removeTrustedRepository(userRole: string, id: string): Promise<void> {
    if (userRole !== Role.ADMINISTRATOR) {
      throw new ForbiddenException({
        code: 'ADMINISTRATOR_REQUIRED',
        message: 'Only platform administrators can modify trusted repository policies.',
      });
    }
    if (!UuidSchema.safeParse(id).success) {
      throw new NotFoundException({
        code: 'TRUSTED_REPOSITORY_NOT_FOUND',
        message: 'Trusted repository entry not found.',
      });
    }
    const deleted = await this.prisma.trustedRepository.deleteMany({ where: { id } });
    if (deleted.count === 0) {
      throw new NotFoundException({
        code: 'TRUSTED_REPOSITORY_NOT_FOUND',
        message: 'Trusted repository entry not found.',
      });
    }
  }

  toAppConfigDto(config: ApplicationConfig): ApplicationConfigDto {
    return {
      id: config.id,
      projectId: config.projectId,
      target: config.target,
      version: config.version,
      framework: config.framework,
      repoRoot: config.repoRoot,
      buildCommand: config.buildCommand,
      outputDirectory: config.outputDirectory,
      startCommand: config.startCommand,
      containerPort: config.containerPort,
      dockerfilePath: config.dockerfilePath,
      healthCheckPath: config.healthCheckPath,
      updatedAt: config.updatedAt.toISOString(),
    };
  }

  toVariableDto(variable: ProjectVariable): ProjectVariableDto {
    return {
      id: variable.id,
      projectId: variable.projectId,
      target: variable.target,
      key: variable.key,
      isSecret: variable.isSecret,
      value: variable.isSecret ? null : (variable.plainValue ?? ''),
      maskedValue: variable.isSecret ? MASKED_SECRET_VALUE : null,
      version: variable.version,
      updatedAt: variable.updatedAt.toISOString(),
    };
  }

  toPreparedDeploymentDto(record: PreparedDeployment): PreparedDeploymentDto {
    return {
      id: record.id,
      projectId: record.projectId,
      target: record.target,
      status: record.status,
      githubRepoId: record.githubRepoId,
      repoFullName: record.repoFullName,
      branch: record.branch,
      commitSha: record.commitSha,
      configVersion: record.configVersion,
      configSnapshot: record.configSnapshot as unknown as PreparedConfigSnapshotDto,
      variableRefs: record.variableRefs as unknown as PreparedVariableRefDto[],
      createdAt: record.createdAt.toISOString(),
    };
  }

  toBuildAttemptDto(attempt: BuildAttempt): BuildAttemptDto {
    return {
      id: attempt.id,
      deploymentRunId: attempt.deploymentRunId,
      attemptNumber: attempt.attemptNumber,
      correlationId: attempt.correlationId,
      status: attempt.status,
      jenkinsJobName: attempt.jenkinsJobName,
      jenkinsQueueId: attempt.jenkinsQueueId,
      jenkinsBuildNumber: attempt.jenkinsBuildNumber,
      jenkinsBuildUrl: attempt.jenkinsBuildUrl,
      stagedBuildId: attempt.stagedBuildId,
      startedAt: attempt.startedAt.toISOString(),
      finishedAt: attempt.finishedAt?.toISOString() ?? null,
      durationMs: attempt.durationMs,
      failureCode: attempt.failureCode,
      failureMessage: attempt.failureMessage
        ? redactSensitiveText(attempt.failureMessage)
        : null,
    };
  }

  toBuildStageDto(stage: BuildStage): BuildStageDto {
    return {
      id: stage.id,
      deploymentRunId: stage.deploymentRunId,
      buildAttemptId: stage.buildAttemptId,
      stage: stage.stage,
      orderIndex: stage.orderIndex,
      status: stage.status,
      summary: stage.summary ? redactSensitiveText(stage.summary) : null,
      startedAt: stage.startedAt?.toISOString() ?? null,
      finishedAt: stage.finishedAt?.toISOString() ?? null,
      durationMs: stage.durationMs,
    };
  }

  toBuildLogEntryDto(log: BuildLogEntry): BuildLogEntryDto {
    return {
      id: log.id,
      seq: log.seq,
      deploymentRunId: log.deploymentRunId,
      buildAttemptId: log.buildAttemptId,
      stage: log.stage,
      level: log.level,
      lineNumber: log.lineNumber,
      source: log.source,
      message: redactSensitiveText(log.message),
      createdAt: log.createdAt.toISOString(),
    };
  }

  toBuildArtifactDto(artifact: BuildArtifact): BuildArtifactDto {
    return {
      id: artifact.id,
      projectId: artifact.projectId,
      deploymentRunId: artifact.deploymentRunId,
      buildAttemptId: artifact.buildAttemptId,
      preparedDeploymentId: artifact.preparedDeploymentId,
      githubRepoId: artifact.githubRepoId,
      repoFullName: artifact.repoFullName,
      commitSha: artifact.commitSha,
      buildAttemptNumber: artifact.buildAttemptNumber,
      framework: artifact.framework,
      registryType: artifact.registryType,
      imageRepository: artifact.imageRepository,
      imageTag: artifact.imageTag,
      imageReference: artifact.imageReference,
      imageDigest: artifact.imageDigest,
      localImageId: artifact.localImageId,
      archiveChecksum: artifact.archiveChecksum,
      sizeBytes: Number(artifact.sizeBytes),
      jenkinsBuildNumber: artifact.jenkinsBuildNumber,
      buildDurationMs: artifact.buildDurationMs,
      smokeTestStatus: (artifact.smokeTestStatus as 'PASSED' | 'FAILED' | 'SKIPPED' | null) ?? null,
      smokeTestHttpStatus: artifact.smokeTestHttpStatus,
      smokeTestCheckedAt: artifact.smokeTestCheckedAt
        ? artifact.smokeTestCheckedAt.toISOString()
        : null,
      smokeTestSummary: artifact.smokeTestSummary,
      verifiedAt: artifact.verifiedAt.toISOString(),
      retained: artifact.retained,
      createdAt: artifact.createdAt.toISOString(),
    };
  }

  toVulnerabilityScanResultDto(
    scan: VulnerabilityScanResult,
  ): VulnerabilityScanResultDto {
    const rawFindings = Array.isArray(scan.rawFindingsSummary)
      ? (scan.rawFindingsSummary as unknown as VulnerabilityFindingSummaryDto[])
      : [];
    return {
      id: scan.id,
      deploymentRunId: scan.deploymentRunId,
      buildAttemptId: scan.buildAttemptId,
      artifactId: scan.artifactId,
      scannerName: scan.scannerName,
      scannerVersion: scan.scannerVersion,
      dbUpdatedAt: scan.dbUpdatedAt ? scan.dbUpdatedAt.toISOString() : null,
      dbFreshness: scan.dbFreshness,
      scannedAt: scan.scannedAt.toISOString(),
      criticalCount: scan.criticalCount,
      highCount: scan.highCount,
      mediumCount: scan.mediumCount,
      lowCount: scan.lowCount,
      unknownCount: scan.unknownCount,
      policyOutcome: scan.policyOutcome,
      policySummary: scan.policySummary,
      findings: rawFindings,
      infrastructureError: scan.infrastructureError,
      createdAt: scan.createdAt.toISOString(),
    };
  }

  toDeploymentRunDto(
    record: DeploymentRun,
    latestArtifact?: BuildArtifact | null,
    latestScan?: VulnerabilityScanResult | null,
  ): DeploymentRunDto {
    return {
      id: record.id,
      projectId: record.projectId,
      preparedDeploymentId: record.preparedDeploymentId,
      retryOfRunId: record.retryOfRunId,
      correlationId: record.correlationId,
      autoStartBuild: record.autoStartBuild,
      deployAfterBuild: record.deployAfterBuild,
      target: record.target,
      status: record.status,
      githubRepoId: record.githubRepoId,
      repoFullName: record.repoFullName,
      branch: record.branch,
      commitSha: record.commitSha,
      configVersion: record.configVersion,
      configSnapshot: record.configSnapshot as unknown as PreparedConfigSnapshotDto,
      variableRefs: record.variableRefs as unknown as PreparedVariableRefDto[],
      attemptNumber: record.attemptNumber,
      buildAttemptNumber: record.buildAttemptNumber,
      maxAttempts: record.maxAttempts,
      cancelRequestedAt: record.cancelRequestedAt?.toISOString() ?? null,
      failureCode: record.failureCode,
      failureMessage: record.failureMessage
        ? redactSensitiveText(record.failureMessage)
        : null,
      failureRetryable: record.failureRetryable,
      handoffSummary:
        (record.handoffSummary as unknown as DeploymentHandoffSummaryDto | null) ?? null,
      jenkinsJobName: record.jenkinsJobName,
      jenkinsQueueId: record.jenkinsQueueId,
      jenkinsBuildNumber: record.jenkinsBuildNumber,
      jenkinsBuildUrl: record.jenkinsBuildUrl,
      queuedAt: record.queuedAt.toISOString(),
      startedAt: record.startedAt?.toISOString() ?? null,
      readyForBuildAt: record.readyForBuildAt?.toISOString() ?? null,
      buildStartedAt: record.buildStartedAt?.toISOString() ?? null,
      buildFinishedAt: record.buildFinishedAt?.toISOString() ?? null,
      imageReadyAt: record.imageReadyAt?.toISOString() ?? null,
      deployStartedAt: record.deployStartedAt?.toISOString() ?? null,
      runningAt: record.runningAt?.toISOString() ?? null,
      timedOutAt: record.timedOutAt?.toISOString() ?? null,
      finishedAt: record.finishedAt?.toISOString() ?? null,
      cancelledAt: record.cancelledAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
      ...(latestArtifact !== undefined
        ? { latestArtifact: latestArtifact ? this.toBuildArtifactDto(latestArtifact) : null }
        : {}),
      ...(latestScan !== undefined
        ? { latestScan: latestScan ? this.toVulnerabilityScanResultDto(latestScan) : null }
        : {}),
    };
  }

  toDeploymentEventDto(event: DeploymentEvent): DeploymentEventDto {
    return {
      id: event.id,
      seq: event.seq,
      deploymentRunId: event.deploymentRunId,
      type: event.type,
      level: event.level,
      status: event.status,
      attemptNumber: event.attemptNumber,
      message: redactSensitiveText(event.message),
      metadata: event.metadata
        ? (redactMetadataJson(event.metadata) as Record<string, unknown>)
        : null,
      createdAt: event.createdAt.toISOString(),
    };
  }

  async getConfigWorkspace(
    userId: string,
    projectId: string,
    target: ContractDeployTarget,
  ): Promise<ProjectConfigWorkspaceDto> {
    await this.projectsService.findOneForOwner(userId, projectId);

    const [config, variables] = await Promise.all([
      this.prisma.applicationConfig.findUnique({
        where: {
          projectId_target: {
            projectId,
            target: target as DeployTarget,
          },
        },
      }),
      this.prisma.projectVariable.findMany({
        where: {
          projectId,
          target: target as DeployTarget,
        },
        orderBy: { key: 'asc' },
      }),
    ]);

    return {
      target,
      config: config ? this.toAppConfigDto(config) : null,
      variables: variables.map((item) => this.toVariableDto(item)),
    };
  }

  async saveAppConfig(
    userId: string,
    projectId: string,
    input: SaveAppConfigInput,
  ): Promise<ApplicationConfigDto> {
    await this.projectsService.findOneForOwner(userId, projectId);

    const fields =
      input.framework === 'REACT_VITE'
        ? {
            framework: input.framework,
            repoRoot: input.repoRoot,
            buildCommand: input.buildCommand,
            outputDirectory: input.outputDirectory,
            startCommand: null,
            containerPort: null,
            dockerfilePath: null,
            healthCheckPath: null,
          }
        : input.framework === 'NODE_SERVICE'
          ? {
              framework: input.framework,
              repoRoot: input.repoRoot,
              buildCommand: input.buildCommand ?? null,
              outputDirectory: null,
              startCommand: input.startCommand,
              containerPort: input.containerPort,
              dockerfilePath: null,
              healthCheckPath: input.healthCheckPath,
            }
          : {
              framework: input.framework,
              repoRoot: input.repoRoot,
              buildCommand: null,
              outputDirectory: null,
              startCommand: null,
              containerPort: input.containerPort,
              dockerfilePath: input.dockerfilePath,
              healthCheckPath: input.healthCheckPath ?? null,
            };

    const saved = await this.prisma.applicationConfig.upsert({
      where: {
        projectId_target: {
          projectId,
          target: input.target as DeployTarget,
        },
      },
      create: {
        projectId,
        target: input.target as DeployTarget,
        version: 1,
        ...fields,
      },
      update: {
        version: { increment: 1 },
        ...fields,
      },
    });

    await this.prisma.projectAutomationRule.updateMany({
      where: { projectId, target: input.target as DeployTarget, enabled: true },
      data: {
        paused: true,
        pausedAt: new Date(),
        pauseReason: `Configuration changed to v${saved.version}; review and resume push automation.`,
      },
    });

    return this.toAppConfigDto(saved);
  }

  async upsertVariable(
    userId: string,
    projectId: string,
    input: UpsertVariableInput,
  ): Promise<ProjectVariableDto> {
    await this.projectsService.findOneForOwner(userId, projectId);

    const aad = `var:${projectId}:${input.target}:${input.key}`;
    const encryptedValue = input.isSecret
      ? this.cryptoService.encrypt(input.value, aad)
      : null;
    const plainValue = input.isSecret ? null : input.value;

    const saved = await this.prisma.$transaction(async (tx) => {
      const record = await tx.projectVariable.upsert({
        where: {
          projectId_target_key: {
            projectId,
            target: input.target as DeployTarget,
            key: input.key,
          },
        },
        create: {
          projectId,
          target: input.target as DeployTarget,
          key: input.key,
          isSecret: input.isSecret,
          plainValue,
          encryptedValue,
          version: 1,
        },
        update: {
          isSecret: input.isSecret,
          plainValue,
          encryptedValue,
          version: { increment: 1 },
        },
      });

      await tx.projectVariableRevision.upsert({
        where: {
          projectId_target_key_version: {
            projectId,
            target: input.target as DeployTarget,
            key: input.key,
            version: record.version,
          },
        },
        create: {
          variableId: record.id,
          projectId,
          target: input.target as DeployTarget,
          key: input.key,
          isSecret: record.isSecret,
          plainValue: record.plainValue,
          encryptedValue: record.encryptedValue,
          version: record.version,
        },
        update: {
          isSecret: record.isSecret,
          plainValue: record.plainValue,
          encryptedValue: record.encryptedValue,
        },
      });

      return record;
    });

    await this.prisma.projectAutomationRule.updateMany({
      where: { projectId, target: input.target as DeployTarget, enabled: true },
      data: {
        paused: true,
        pausedAt: new Date(),
        pauseReason: `Environment variable "${input.key}" changed; review and resume push automation.`,
      },
    });

    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId,
      target: input.target as DeployTarget,
      action: 'VARIABLE_UPSERTED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Saved ${input.target} ${input.isSecret ? 'secret' : 'plain'} variable key ${input.key} (v${saved.version}).`,
      correlationId: saved.id,
      metadata: { key: input.key, isSecret: input.isSecret, version: saved.version },
    });

    return this.toVariableDto(saved);
  }

  async deleteVariable(
    userId: string,
    projectId: string,
    target: ContractDeployTarget,
    key: string,
  ): Promise<void> {
    await this.projectsService.findOneForOwner(userId, projectId);

    if (!ENV_VAR_KEY_REGEX.test(key)) {
      throw new BadRequestException({
        code: 'INVALID_VARIABLE_KEY',
        message: 'Invalid environment variable key.',
      });
    }

    const result = await this.prisma.projectVariable.deleteMany({
      where: {
        projectId,
        target: target as DeployTarget,
        key,
      },
    });

    if (result.count === 0) {
      throw new NotFoundException({
        code: 'VARIABLE_NOT_FOUND',
        message: 'Environment variable not found.',
      });
    }

    await this.prisma.projectAutomationRule.updateMany({
      where: { projectId, target: target as DeployTarget, enabled: true },
      data: {
        paused: true,
        pausedAt: new Date(),
        pauseReason: `Environment variable "${key}" deleted; review and resume push automation.`,
      },
    });
  }

  async prepareDeployment(
    userId: string,
    projectId: string,
    input: PrepareDeploymentInput,
  ): Promise<PreparedDeploymentDto> {
    await this.projectsService.findOneForOwner(userId, projectId);

    const existing = await this.prisma.preparedDeployment.findUnique({
      where: {
        projectId_idempotencyKey: {
          projectId,
          idempotencyKey: input.idempotencyKey,
        },
      },
    });

    if (existing) {
      return this.toPreparedDeploymentDto(existing);
    }

    const { binding, commitSha } =
      await this.githubService.verifyProjectRepoAndResolveCurrentSha(
        userId,
        projectId,
      );

    const appConfig = await this.prisma.applicationConfig.findUnique({
      where: {
        projectId_target: {
          projectId,
          target: input.target as DeployTarget,
        },
      },
    });

    if (!appConfig) {
      throw new BadRequestException({
        code: 'APP_CONFIG_REQUIRED',
        message: `Save ${input.target} application configuration before preparing a deployment.`,
      });
    }

    const variables = await this.prisma.projectVariable.findMany({
      where: {
        projectId,
        target: input.target as DeployTarget,
      },
      orderBy: { key: 'asc' },
    });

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

    const variableRefs: PreparedVariableRefDto[] = variables.map((item) => ({
      key: item.key,
      isSecret: item.isSecret,
      version: item.version,
    }));

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        await tx.projectRepository.update({
          where: { id: binding.id },
          data: {
            resolvedCommitSha: commitSha,
            shaResolvedAt: new Date(),
          },
        });

        return tx.preparedDeployment.create({
          data: {
            projectId,
            requestedByUserId: userId,
            idempotencyKey: input.idempotencyKey,
            target: input.target as DeployTarget,
            status: PreparedDeploymentStatus.PREPARED,
            installationId: binding.installationId,
            githubRepoId: binding.githubRepoId,
            repoFullName: binding.fullName,
            branch: binding.selectedBranch,
            commitSha,
            configVersion: appConfig.version,
            configSnapshot: configSnapshot as unknown as Prisma.InputJsonValue,
            variableRefs: variableRefs as unknown as Prisma.InputJsonValue,
          },
        });
      });

      return this.toPreparedDeploymentDto(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const raced = await this.prisma.preparedDeployment.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (raced) {
          return this.toPreparedDeploymentDto(raced);
        }
      }
      throw error;
    }
  }

  async listPreparedDeployments(
    userId: string,
    projectId: string,
  ): Promise<PreparedDeploymentDto[]> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const records = await this.prisma.preparedDeployment.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
    });
    return records.map((record) => this.toPreparedDeploymentDto(record));
  }

  async queueDeployment(
    userId: string,
    projectId: string,
    input: QueueDeploymentInput,
  ): Promise<DeploymentRunDto> {
    await this.projectsService.findOneForOwner(userId, projectId);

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

    const repoBinding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });

    const resolvedInstallationId =
      prepared.installationId ??
      (repoBinding && repoBinding.githubRepoId === prepared.githubRepoId
        ? repoBinding.installationId
        : null);

    return this.createRunWithOutbox({
      userId,
      projectId,
      prepared,
      installationId: resolvedInstallationId,
      idempotencyKey: input.idempotencyKey,
      autoStartBuild: input.autoStartBuild ?? true,
      deployAfterBuild: input.deployAfterBuild ?? false,
      retryOfRunId: null,
      initialEventMessage: `Queued ${prepared.target} run from prepared snapshot ${prepared.id.slice(0, 8)} (${prepared.repoFullName} @ ${prepared.commitSha.slice(0, 7)}).`,
    });
  }

  async startBuild(
    userId: string,
    projectId: string,
    runId: string,
    _input?: StartBuildInput,
  ): Promise<DeploymentRunDetailResponseDto> {
    const existing = await this.findRunForOwner(userId, projectId, runId);

    if (
      existing.status === DeploymentRunStatus.BUILD_QUEUED ||
      existing.status === DeploymentRunStatus.BUILDING ||
      existing.status === DeploymentRunStatus.SCANNING ||
      existing.status === DeploymentRunStatus.STARTING ||
      existing.status === DeploymentRunStatus.HEALTH_CHECKING ||
      existing.status === DeploymentRunStatus.ROUTING
    ) {
      return this.getRunDetail(userId, projectId, runId);
    }

    if (existing.status !== DeploymentRunStatus.READY_FOR_BUILD) {
      throw new ConflictException({
        code: 'RUN_NOT_BUILD_ELIGIBLE',
        message: `Run in status "${DEPLOYMENT_RUN_STATUS_LABELS[existing.status]}" cannot start a build. Only Ready for build runs can be started manually.`,
      });
    }

    const authCheck = await this.isRepositoryAuthorizedForBuild(existing.repoFullName);
    if (!authCheck.authorized) {
      throw new ForbiddenException({
        code: 'REPOSITORY_EXECUTION_NOT_AUTHORIZED',
        message: authCheck.reason!,
      });
    }

    const correlationId = existing.correlationId || crypto.randomUUID();
    const nextBuildAttempt = existing.buildAttemptNumber + 1;

    try {
      await this.prisma.$transaction(async (tx) => {
        const activeRun = await tx.deploymentRun.findFirst({
          where: {
            projectId,
            target: existing.target,
            id: { not: existing.id },
            status: {
              in: ACTIVE_RUN_DB_STATUSES,
            },
          },
        });

        if (activeRun) {
          throw new ConflictException({
            code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
            message: `An active ${existing.target} run (${activeRun.id.slice(0, 8)}, ${DEPLOYMENT_RUN_STATUS_LABELS[activeRun.status]}) is already active for this project.`,
            details: {
              activeRunId: activeRun.id,
              target: activeRun.target,
              status: activeRun.status,
            },
          });
        }

        const now = new Date();
        const updated = await tx.deploymentRun.updateMany({
          where: {
            id: existing.id,
            status: DeploymentRunStatus.READY_FOR_BUILD,
          },
          data: {
            status: DeploymentRunStatus.BUILD_QUEUED,
            correlationId,
            autoStartBuild: true,
            buildAttemptNumber: nextBuildAttempt,
            buildStartedAt: existing.buildStartedAt ?? now,
            finishedAt: null,
            failureCode: null,
            failureMessage: null,
            failureRetryable: null,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });

        if (updated.count !== 1) {
          throw new ConflictException({
            code: 'RUN_NOT_BUILD_ELIGIBLE',
            message: 'Run state changed before build could be queued.',
          });
        }

        await tx.deploymentEvent.create({
          data: {
            deploymentRunId: existing.id,
            type: 'BUILD_QUEUED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.BUILD_QUEUED,
            attemptNumber: nextBuildAttempt,
            message: `Queued Jenkins application build (build attempt ${nextBuildAttempt}) for ${existing.repoFullName} @ ${existing.commitSha.slice(0, 7)}.`,
            metadata: {
              correlationId,
              buildAttemptNumber: nextBuildAttempt,
            },
          },
        });

        const payload: DeploymentJobPayload = {
          deploymentRunId: existing.id,
          projectId,
          preparedDeploymentId: existing.preparedDeploymentId,
          target: existing.target,
          action: 'BUILD',
        };

        await tx.deploymentOutbox.create({
          data: {
            deploymentRunId: existing.id,
            jobId: `build-${existing.id}-${nextBuildAttempt}`,
            jobName: DEPLOYMENT_EXECUTE_BUILD_JOB_NAME,
            payload: payload as unknown as Prisma.InputJsonValue,
            status: DeploymentOutboxStatus.PENDING,
          },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
          message: `Another ${existing.target} run is currently active for this project.`,
        });
      }
      throw error;
    }

    this.logStructured({
      deploymentId: existing.preparedDeploymentId,
      runId: existing.id,
      projectId,
      attemptNumber: nextBuildAttempt,
      stage: 'BUILD_QUEUED',
      severity: 'INFO',
      message: `Build queued manually from READY_FOR_BUILD.`,
      correlationId,
    });

    await this.outboxRelay.publishRunNow(existing.id).catch(() => false);
    await this.queueService.publishRunEventHint(existing.id).catch(() => undefined);

    return this.getRunDetail(userId, projectId, runId);
  }

  async retryRun(
    userId: string,
    projectId: string,
    runId: string,
    input: RetryDeploymentRunInput,
  ): Promise<DeploymentRunDto> {
    const sourceRun = await this.findRunForOwner(userId, projectId, runId);

    if (
      sourceRun.status !== DeploymentRunStatus.FAILED &&
      sourceRun.status !== DeploymentRunStatus.CANCELLED &&
      sourceRun.status !== DeploymentRunStatus.TIMED_OUT
    ) {
      throw new ConflictException({
        code: 'RUN_NOT_RETRYABLE',
        message: `Runs in status "${DEPLOYMENT_RUN_STATUS_LABELS[sourceRun.status]}" cannot be retried.`,
      });
    }

    const prepared = await this.prisma.preparedDeployment.findFirst({
      where: {
        id: sourceRun.preparedDeploymentId,
        projectId,
      },
    });

    if (!prepared) {
      throw new NotFoundException({
        code: 'PREPARED_DEPLOYMENT_NOT_FOUND',
        message: 'Original prepared deployment snapshot no longer exists.',
      });
    }

    const repoBinding = await this.prisma.projectRepository.findUnique({
      where: { projectId },
    });

    const resolvedInstallationId =
      sourceRun.installationId ??
      prepared.installationId ??
      (repoBinding && repoBinding.githubRepoId === prepared.githubRepoId
        ? repoBinding.installationId
        : null);

    return this.createRunWithOutbox({
      userId,
      projectId,
      prepared,
      installationId: resolvedInstallationId,
      idempotencyKey: input.idempotencyKey,
      autoStartBuild: sourceRun.autoStartBuild,
      deployAfterBuild: sourceRun.deployAfterBuild,
      retryOfRunId: sourceRun.id,
      initialEventMessage: `Queued retry of run ${sourceRun.id.slice(0, 8)} using immutable snapshot ${prepared.id.slice(0, 8)} (${prepared.commitSha.slice(0, 7)}).`,
    });
  }

  private async createRunWithOutbox(params: {
    userId: string;
    projectId: string;
    prepared: PreparedDeployment;
    installationId: string | null;
    idempotencyKey: string;
    autoStartBuild: boolean;
    deployAfterBuild?: boolean;
    retryOfRunId: string | null;
    initialEventMessage: string;
  }): Promise<DeploymentRunDto> {
    const {
      userId,
      projectId,
      prepared,
      installationId,
      idempotencyKey,
      autoStartBuild,
      deployAfterBuild = false,
      retryOfRunId,
      initialEventMessage,
    } = params;

    const correlationId = crypto.randomUUID();
    let createdOrExisting: { run: DeploymentRun; created: boolean };

    try {
      createdOrExisting = await this.prisma.$transaction(async (tx) => {
        const existingByKey = await tx.deploymentRun.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey,
            },
          },
        });

        if (existingByKey) {
          if (
            existingByKey.preparedDeploymentId !== prepared.id ||
            existingByKey.retryOfRunId !== retryOfRunId
          ) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              message:
                'This idempotency key was already used for a different deployment run.',
            });
          }
          return { run: existingByKey, created: false };
        }

        const activeRun = await tx.deploymentRun.findFirst({
          where: {
            projectId,
            target: prepared.target,
            status: {
              in: ACTIVE_RUN_DB_STATUSES,
            },
          },
        });

        if (activeRun) {
          if (activeRun.idempotencyKey === idempotencyKey) {
            if (
              activeRun.preparedDeploymentId !== prepared.id ||
              activeRun.retryOfRunId !== retryOfRunId
            ) {
              throw new ConflictException({
                code: 'IDEMPOTENCY_KEY_CONFLICT',
                message:
                  'This idempotency key was already used for a different deployment run.',
              });
            }
            return { run: activeRun, created: false };
          }

          throw new ConflictException({
            code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
            message: `An active ${prepared.target} run (${activeRun.id.slice(0, 8)}, ${DEPLOYMENT_RUN_STATUS_LABELS[activeRun.status]}) is already running for this project. Wait for it to finish or cancel it first.`,
            details: {
              activeRunId: activeRun.id,
              target: activeRun.target,
              status: activeRun.status,
            },
          });
        }

        const quotas = loadAppConfig().quotas;
        const [ownerActiveCount, ownerQueuedCount, platformActiveCount] = await Promise.all([
          tx.deploymentRun.count({
            where: {
              requestedByUserId: userId,
              status: { in: ACTIVE_RUN_DB_STATUSES },
            },
          }),
          tx.deploymentRun.count({
            where: {
              requestedByUserId: userId,
              status: DeploymentRunStatus.QUEUED,
            },
          }),
          tx.deploymentRun.count({
            where: {
              status: { in: ACTIVE_RUN_DB_STATUSES },
            },
          }),
        ]);

        if (
          ownerActiveCount >= quotas.ownerMaxConcurrentRuns ||
          ownerQueuedCount >= quotas.ownerMaxQueuedRuns ||
          platformActiveCount >= quotas.platformMaxConcurrentRuns
        ) {
          throw new HttpException(
            {
              code: 'CONCURRENCY_QUOTA_EXCEEDED',
              message:
                ownerActiveCount >= quotas.ownerMaxConcurrentRuns
                  ? `You already have ${ownerActiveCount} active deployment runs (owner limit ${quotas.ownerMaxConcurrentRuns}). Wait for one to finish.`
                  : ownerQueuedCount >= quotas.ownerMaxQueuedRuns
                    ? `You already have ${ownerQueuedCount} queued runs (owner limit ${quotas.ownerMaxQueuedRuns}).`
                    : `Platform concurrency capacity (${quotas.platformMaxConcurrentRuns} active runs) is currently full. Retry shortly.`,
              details: {
                ownerActiveCount,
                ownerMaxConcurrentRuns: quotas.ownerMaxConcurrentRuns,
                platformActiveCount,
                platformMaxConcurrentRuns: quotas.platformMaxConcurrentRuns,
              },
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }

        const run = await tx.deploymentRun.create({
          data: {
            projectId,
            preparedDeploymentId: prepared.id,
            requestedByUserId: userId,
            retryOfRunId,
            idempotencyKey,
            correlationId,
            autoStartBuild,
            deployAfterBuild,
            target: prepared.target,
            status: DeploymentRunStatus.QUEUED,
            installationId,
            githubRepoId: prepared.githubRepoId,
            repoFullName: prepared.repoFullName,
            branch: prepared.branch,
            commitSha: prepared.commitSha,
            configVersion: prepared.configVersion,
            configSnapshot: prepared.configSnapshot as Prisma.InputJsonValue,
            variableRefs: prepared.variableRefs as Prisma.InputJsonValue,
            attemptNumber: 0,
            maxAttempts: 3,
          },
        });

        await tx.deploymentEvent.create({
          data: {
            deploymentRunId: run.id,
            type: 'RUN_QUEUED',
            level: DeploymentEventLevel.INFO,
            status: DeploymentRunStatus.QUEUED,
            attemptNumber: 0,
            message: initialEventMessage,
            metadata: {
              preparedDeploymentId: prepared.id,
              retryOfRunId,
              correlationId,
              autoStartBuild,
              deployAfterBuild,
              target: prepared.target,
              commitSha: prepared.commitSha,
              configVersion: prepared.configVersion,
            },
          },
        });

        const payload: DeploymentJobPayload = {
          deploymentRunId: run.id,
          projectId,
          preparedDeploymentId: prepared.id,
          target: prepared.target,
          action: 'VALIDATE',
        };

        await tx.deploymentOutbox.create({
          data: {
            deploymentRunId: run.id,
            jobId: `run-${run.id}`,
            jobName: DEPLOYMENT_VALIDATE_JOB_NAME,
            payload: payload as unknown as Prisma.InputJsonValue,
            status: DeploymentOutboxStatus.PENDING,
          },
        });

        return { run, created: true };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const racedByKey = await this.prisma.deploymentRun.findUnique({
          where: {
            projectId_idempotencyKey: {
              projectId,
              idempotencyKey,
            },
          },
        });
        if (racedByKey) {
          if (
            racedByKey.preparedDeploymentId !== prepared.id ||
            racedByKey.retryOfRunId !== retryOfRunId
          ) {
            throw new ConflictException({
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              message:
                'This idempotency key was already used for a different deployment run.',
            });
          }
          return this.toDeploymentRunDto(racedByKey);
        }

        const activeRun = await this.prisma.deploymentRun.findFirst({
          where: {
            projectId,
            target: prepared.target,
            status: {
              in: ACTIVE_RUN_DB_STATUSES,
            },
          },
        });
        if (activeRun) {
          throw new ConflictException({
            code: 'ACTIVE_DEPLOYMENT_RUN_EXISTS',
            message: `An active ${prepared.target} run (${activeRun.id.slice(0, 8)}, ${DEPLOYMENT_RUN_STATUS_LABELS[activeRun.status]}) is already running for this project. Wait for it to finish or cancel it first.`,
            details: {
              activeRunId: activeRun.id,
              target: activeRun.target,
              status: activeRun.status,
            },
          });
        }
      }
      throw error;
    }

    if (createdOrExisting.created) {
      this.logStructured({
        deploymentId: prepared.id,
        runId: createdOrExisting.run.id,
        projectId,
        attemptNumber: 0,
        stage: 'QUEUED',
        severity: 'INFO',
        message: initialEventMessage,
        correlationId: createdOrExisting.run.correlationId || correlationId,
      });
      await this.outboxRelay.publishRunNow(createdOrExisting.run.id).catch(() => false);
      await this.queueService.publishRunEventHint(createdOrExisting.run.id).catch(() => undefined);
      await this.auditService.record({
        actorUserId: userId,
        actorType: AuditActorType.USER,
        actorLabel: 'owner',
        projectId,
        target: prepared.target,
        action: 'DEPLOYMENT_REQUESTED',
        decision: AuditDecision.ALLOW,
        outcome: AuditOutcome.SUCCEEDED,
        summary: initialEventMessage,
        correlationId: createdOrExisting.run.correlationId || correlationId,
        metadata: { runId: createdOrExisting.run.id, commitSha: prepared.commitSha },
      });
    }

    return this.toDeploymentRunDto(createdOrExisting.run);
  }

  async listRuns(userId: string, projectId: string): Promise<DeploymentRunDto[]> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const runs = await this.prisma.deploymentRun.findMany({
      where: { projectId },
      orderBy: [{ createdAt: 'desc' }],
      include: {
        artifacts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        scanResults: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });
    return runs.map((run) =>
      this.toDeploymentRunDto(
        run,
        run.artifacts[0] ?? null,
        run.scanResults[0] ?? null,
      ),
    );
  }

  async findRunForOwner(
    userId: string,
    projectId: string,
    runId: string,
  ): Promise<DeploymentRun> {
    await this.projectsService.findOneForOwner(userId, projectId);
    if (!UuidSchema.safeParse(runId).success) {
      throw new NotFoundException({
        code: 'DEPLOYMENT_RUN_NOT_FOUND',
        message: 'Deployment run not found.',
      });
    }

    const run = await this.prisma.deploymentRun.findFirst({
      where: { id: runId, projectId },
    });

    if (!run) {
      throw new NotFoundException({
        code: 'DEPLOYMENT_RUN_NOT_FOUND',
        message: 'Deployment run not found.',
      });
    }

    return run;
  }

  async getRunDetail(
    userId: string,
    projectId: string,
    runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    const run = await this.findRunForOwner(userId, projectId, runId);
    const [events, buildAttempts, latestArtifact, latestScan, logs] = await Promise.all([
      this.prisma.deploymentEvent.findMany({
        where: { deploymentRunId: run.id },
        orderBy: { seq: 'asc' },
      }),
      this.prisma.buildAttempt.findMany({
        where: { deploymentRunId: run.id },
        orderBy: { attemptNumber: 'asc' },
      }),
      this.prisma.buildArtifact.findFirst({
        where: { deploymentRunId: run.id },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.vulnerabilityScanResult.findFirst({
        where: { deploymentRunId: run.id },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.buildLogEntry.findMany({
        where: { deploymentRunId: run.id },
        orderBy: { seq: 'asc' },
        take: 2000,
      }),
    ]);

    const latestAttemptId = buildAttempts[buildAttempts.length - 1]?.id ?? null;
    const stages = latestAttemptId
      ? await this.prisma.buildStage.findMany({
          where: { buildAttemptId: latestAttemptId },
          orderBy: { orderIndex: 'asc' },
        })
      : [];

    return {
      run: this.toDeploymentRunDto(run, latestArtifact, latestScan),
      events: events.map((event) => this.toDeploymentEventDto(event)),
      stages: stages.map((stage) => this.toBuildStageDto(stage)),
      buildAttempts: buildAttempts.map((a) => this.toBuildAttemptDto(a)),
      latestArtifact: latestArtifact ? this.toBuildArtifactDto(latestArtifact) : null,
      latestScan: latestScan ? this.toVulnerabilityScanResultDto(latestScan) : null,
      logs: logs.map((entry) => this.toBuildLogEntryDto(entry)),
    };
  }

  async listRunLogs(
    userId: string,
    projectId: string,
    runId: string,
    options: { afterSeq?: number; stage?: string; search?: string; limit?: number },
  ): Promise<BuildLogEntryDto[]> {
    const run = await this.findRunForOwner(userId, projectId, runId);
    const limit = Math.min(2000, Math.max(1, options.limit ?? 1000));

    const logs = await this.prisma.buildLogEntry.findMany({
      where: {
        deploymentRunId: run.id,
        ...(options.afterSeq && options.afterSeq > 0
          ? { seq: { gt: options.afterSeq } }
          : {}),
        ...(options.stage ? { stage: options.stage as BuildStage['stage'] } : {}),
        ...(options.search
          ? { message: { contains: options.search, mode: 'insensitive' } }
          : {}),
      },
      orderBy: { seq: 'asc' },
      take: limit,
    });
    return logs.map((entry) => this.toBuildLogEntryDto(entry));
  }

  async listRunArtifacts(
    userId: string,
    projectId: string,
    runId: string,
  ): Promise<BuildArtifactDto[]> {
    const run = await this.findRunForOwner(userId, projectId, runId);
    const artifacts = await this.prisma.buildArtifact.findMany({
      where: { deploymentRunId: run.id },
      orderBy: { createdAt: 'desc' },
    });
    return artifacts.map((a) => this.toBuildArtifactDto(a));
  }

  async listRunScans(
    userId: string,
    projectId: string,
    runId: string,
  ): Promise<VulnerabilityScanResultDto[]> {
    const run = await this.findRunForOwner(userId, projectId, runId);
    const scans = await this.prisma.vulnerabilityScanResult.findMany({
      where: { deploymentRunId: run.id },
      orderBy: { createdAt: 'desc' },
    });
    return scans.map((s) => this.toVulnerabilityScanResultDto(s));
  }

  async getRunStreamDelta(
    userId: string,
    projectId: string,
    runId: string,
    afterSeq: number,
    afterLogSeq: number,
  ): Promise<{
    run: DeploymentRunDto;
    events: DeploymentEventDto[];
    logs: BuildLogEntryDto[];
    stages: BuildStageDto[];
  }> {
    const run = await this.findRunForOwner(userId, projectId, runId);
    const [events, logs, latestAttempt, latestArtifact, latestScan] = await Promise.all([
      this.prisma.deploymentEvent.findMany({
        where: {
          deploymentRunId: run.id,
          seq: { gt: afterSeq },
        },
        orderBy: { seq: 'asc' },
      }),
      this.prisma.buildLogEntry.findMany({
        where: {
          deploymentRunId: run.id,
          seq: { gt: afterLogSeq },
        },
        orderBy: { seq: 'asc' },
        take: 500,
      }),
      this.prisma.buildAttempt.findFirst({
        where: { deploymentRunId: run.id },
        orderBy: { attemptNumber: 'desc' },
        select: { id: true },
      }),
      this.prisma.buildArtifact.findFirst({
        where: { deploymentRunId: run.id },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.vulnerabilityScanResult.findFirst({
        where: { deploymentRunId: run.id },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const stages = latestAttempt
      ? await this.prisma.buildStage.findMany({
          where: { buildAttemptId: latestAttempt.id },
          orderBy: { orderIndex: 'asc' },
        })
      : [];

    return {
      run: this.toDeploymentRunDto(run, latestArtifact, latestScan),
      events: events.map((event) => this.toDeploymentEventDto(event)),
      logs: logs.map((entry) => this.toBuildLogEntryDto(entry)),
      stages: stages.map((stage) => this.toBuildStageDto(stage)),
    };
  }

  async cancelRun(
    userId: string,
    projectId: string,
    runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    const snapshotBefore = await this.findRunForOwner(userId, projectId, runId);

    await this.prisma.$transaction(async (tx) => {
      const current = await tx.deploymentRun.findFirst({
        where: { id: runId, projectId },
      });
      if (!current) {
        throw new NotFoundException({
          code: 'DEPLOYMENT_RUN_NOT_FOUND',
          message: 'Deployment run not found.',
        });
      }

      if (
        current.status === DeploymentRunStatus.QUEUED ||
        (current.status === DeploymentRunStatus.BUILD_QUEUED && !current.claimToken)
      ) {
        const now = new Date();
        const updated = await tx.deploymentRun.updateMany({
          where: { id: current.id, status: current.status },
          data: {
            status: DeploymentRunStatus.CANCELLED,
            cancelRequestedAt: now,
            cancelledAt: now,
            finishedAt: now,
            claimToken: null,
            leaseExpiresAt: null,
          },
        });
        if (updated.count === 1) {
          await tx.deploymentEvent.create({
            data: {
              deploymentRunId: current.id,
              type: 'RUN_CANCELLED',
              level: DeploymentEventLevel.INFO,
              status: DeploymentRunStatus.CANCELLED,
              attemptNumber: current.attemptNumber,
              message: `Deployment run cancelled while in "${DEPLOYMENT_RUN_STATUS_LABELS[current.status]}".`,
            },
          });
          await tx.deploymentOutbox.updateMany({
            where: {
              deploymentRunId: current.id,
              status: DeploymentOutboxStatus.PENDING,
            },
            data: {
              status: DeploymentOutboxStatus.PUBLISHED,
              publishedAt: now,
              lastError: null,
            },
          });
          await tx.runtimeOperation.updateMany({
            where: {
              deploymentRunId: current.id,
              status: { in: [RuntimeOperationStatus.QUEUED, RuntimeOperationStatus.IN_PROGRESS] },
            },
            data: {
              status: RuntimeOperationStatus.CANCELLED,
              cancelRequestedAt: now,
              finishedAt: now,
              phase: 'CANCELLED',
            },
          });
          return;
        }
        const raced = await tx.deploymentRun.findUnique({ where: { id: current.id } });
        if (
          raced &&
          (raced.status === DeploymentRunStatus.VALIDATING ||
            raced.status === DeploymentRunStatus.BUILD_QUEUED ||
            raced.status === DeploymentRunStatus.BUILDING ||
            raced.status === DeploymentRunStatus.SCANNING ||
            raced.status === DeploymentRunStatus.STARTING ||
            raced.status === DeploymentRunStatus.HEALTH_CHECKING ||
            raced.status === DeploymentRunStatus.ROUTING)
        ) {
          await this.markActiveCancelRequested(tx, raced);
          return;
        }
        if (raced && raced.status === DeploymentRunStatus.CANCELLED) {
          return;
        }
        if (raced) {
          throw new ConflictException({
            code: 'RUN_ALREADY_TERMINAL',
            message: `Deployment run already finished with status "${DEPLOYMENT_RUN_STATUS_LABELS[raced.status]}" and can no longer be cancelled.`,
          });
        }
      }

      if (
        current.status === DeploymentRunStatus.VALIDATING ||
        current.status === DeploymentRunStatus.BUILD_QUEUED ||
        current.status === DeploymentRunStatus.BUILDING ||
        current.status === DeploymentRunStatus.SCANNING ||
        current.status === DeploymentRunStatus.STARTING ||
        current.status === DeploymentRunStatus.HEALTH_CHECKING ||
        current.status === DeploymentRunStatus.ROUTING
      ) {
        await this.markActiveCancelRequested(tx, current);
        return;
      }

      if (current.status === DeploymentRunStatus.CANCELLED) {
        return;
      }

      throw new ConflictException({
        code: 'RUN_ALREADY_TERMINAL',
        message: `Deployment run already finished with status "${DEPLOYMENT_RUN_STATUS_LABELS[current.status]}" and can no longer be cancelled.`,
      });
    });

    if (
      snapshotBefore.jenkinsQueueId ||
      snapshotBefore.jenkinsBuildNumber
    ) {
      await this.bestEffortCancelJenkins(snapshotBefore);
    }

    await this.queueService.publishRunEventHint(runId).catch(() => undefined);
    await this.auditService.record({
      actorUserId: userId,
      actorType: AuditActorType.USER,
      actorLabel: 'owner',
      projectId,
      target: snapshotBefore.target,
      action: 'DEPLOYMENT_CANCELLED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.CANCELLED,
      summary: `Cancelled or requested cancellation for deployment ${snapshotBefore.commitSha.slice(0, 7)}.`,
      correlationId: snapshotBefore.correlationId ?? runId,
      metadata: { runId },
    });
    return this.getRunDetail(userId, projectId, runId);
  }

  private async markActiveCancelRequested(
    tx: Prisma.TransactionClient,
    run: DeploymentRun,
  ): Promise<void> {
    if (run.cancelRequestedAt !== null) {
      return;
    }
    const now = new Date();
    const updated = await tx.deploymentRun.updateMany({
      where: {
        id: run.id,
        status: run.status,
        cancelRequestedAt: null,
      },
      data: {
        cancelRequestedAt: now,
      },
    });
    if (updated.count === 1) {
      await tx.deploymentEvent.create({
        data: {
          deploymentRunId: run.id,
          type: 'CANCEL_REQUESTED',
          level: DeploymentEventLevel.WARN,
          status: run.status,
          attemptNumber: Math.max(run.attemptNumber, run.buildAttemptNumber),
          message: `Cancellation requested during ${DEPLOYMENT_RUN_STATUS_LABELS[run.status]}; stopping active execution cleanly.`,
        },
      });
    }
  }
}
