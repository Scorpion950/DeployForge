import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  type ApplicationConfig,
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
} from '@deployforge/database';
import {
  type ApplicationConfigDto,
  type DeployTarget as ContractDeployTarget,
  DEPLOYMENT_RUN_STATUS_LABELS,
  DEPLOYMENT_VALIDATE_JOB_NAME,
  type DeploymentEventDto,
  type DeploymentHandoffSummaryDto,
  type DeploymentJobPayload,
  type DeploymentRunDetailResponseDto,
  type DeploymentRunDto,
  ENV_VAR_KEY_REGEX,
  type PrepareDeploymentInput,
  type PreparedConfigSnapshotDto,
  type PreparedDeploymentDto,
  type PreparedVariableRefDto,
  type ProjectConfigWorkspaceDto,
  type ProjectVariableDto,
  type QueueDeploymentInput,
  type RetryDeploymentRunInput,
  type SaveAppConfigInput,
  type UpsertVariableInput,
} from '@deployforge/contracts';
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
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(CryptoService) private readonly cryptoService: CryptoService,
    @Inject(GitHubService) private readonly githubService: GitHubService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(OutboxRelayService) private readonly outboxRelay: OutboxRelayService,
  ) {}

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

  toDeploymentRunDto(record: DeploymentRun): DeploymentRunDto {
    return {
      id: record.id,
      projectId: record.projectId,
      preparedDeploymentId: record.preparedDeploymentId,
      retryOfRunId: record.retryOfRunId,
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
      maxAttempts: record.maxAttempts,
      cancelRequestedAt: record.cancelRequestedAt?.toISOString() ?? null,
      failureCode: record.failureCode,
      failureMessage: record.failureMessage,
      failureRetryable: record.failureRetryable,
      handoffSummary:
        (record.handoffSummary as unknown as DeploymentHandoffSummaryDto | null) ?? null,
      queuedAt: record.queuedAt.toISOString(),
      startedAt: record.startedAt?.toISOString() ?? null,
      readyForBuildAt: record.readyForBuildAt?.toISOString() ?? null,
      finishedAt: record.finishedAt?.toISOString() ?? null,
      cancelledAt: record.cancelledAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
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
      message: event.message,
      metadata: (event.metadata as Record<string, unknown> | null) ?? null,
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
      retryOfRunId: null,
      initialEventMessage: `Queued ${prepared.target} run from prepared snapshot ${prepared.id.slice(0, 8)} (${prepared.repoFullName} @ ${prepared.commitSha.slice(0, 7)}).`,
    });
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
      sourceRun.status !== DeploymentRunStatus.CANCELLED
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
    retryOfRunId: string | null;
    initialEventMessage: string;
  }): Promise<DeploymentRunDto> {
    const {
      userId,
      projectId,
      prepared,
      installationId,
      idempotencyKey,
      retryOfRunId,
      initialEventMessage,
    } = params;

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
              in: [DeploymentRunStatus.QUEUED, DeploymentRunStatus.VALIDATING],
            },
          },
        });

        if (activeRun) {
          // Re-check idempotency in case a concurrent duplicate committed after our initial lookup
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

        const run = await tx.deploymentRun.create({
          data: {
            projectId,
            preparedDeploymentId: prepared.id,
            requestedByUserId: userId,
            retryOfRunId,
            idempotencyKey,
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
              in: [DeploymentRunStatus.QUEUED, DeploymentRunStatus.VALIDATING],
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
      await this.outboxRelay.publishRunNow(createdOrExisting.run.id).catch(() => false);
      await this.queueService.publishRunEventHint(createdOrExisting.run.id).catch(() => undefined);
    }

    return this.toDeploymentRunDto(createdOrExisting.run);
  }

  async listRuns(userId: string, projectId: string): Promise<DeploymentRunDto[]> {
    await this.projectsService.findOneForOwner(userId, projectId);
    const runs = await this.prisma.deploymentRun.findMany({
      where: { projectId },
      orderBy: [{ createdAt: 'desc' }],
    });
    return runs.map((run) => this.toDeploymentRunDto(run));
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
    const events = await this.prisma.deploymentEvent.findMany({
      where: { deploymentRunId: run.id },
      orderBy: { seq: 'asc' },
    });
    return {
      run: this.toDeploymentRunDto(run),
      events: events.map((event) => this.toDeploymentEventDto(event)),
    };
  }

  async getRunEventsAfter(
    userId: string,
    projectId: string,
    runId: string,
    afterSeq: number,
  ): Promise<{ run: DeploymentRunDto; events: DeploymentEventDto[] }> {
    const run = await this.findRunForOwner(userId, projectId, runId);
    const events = await this.prisma.deploymentEvent.findMany({
      where: {
        deploymentRunId: run.id,
        seq: { gt: afterSeq },
      },
      orderBy: { seq: 'asc' },
    });
    return {
      run: this.toDeploymentRunDto(run),
      events: events.map((event) => this.toDeploymentEventDto(event)),
    };
  }

  async cancelRun(
    userId: string,
    projectId: string,
    runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    await this.findRunForOwner(userId, projectId, runId);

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

      if (current.status === DeploymentRunStatus.QUEUED) {
        const now = new Date();
        const updated = await tx.deploymentRun.updateMany({
          where: { id: current.id, status: DeploymentRunStatus.QUEUED },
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
              message: 'Deployment run cancelled while waiting in queue.',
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
          return;
        }
        // Raced with worker claiming the run; re-read inside transaction below.
        const raced = await tx.deploymentRun.findUnique({ where: { id: current.id } });
        if (raced && raced.status === DeploymentRunStatus.VALIDATING) {
          await this.markValidatingCancelRequested(tx, raced);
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

      if (current.status === DeploymentRunStatus.VALIDATING) {
        await this.markValidatingCancelRequested(tx, current);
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

    await this.queueService.publishRunEventHint(runId).catch(() => undefined);
    return this.getRunDetail(userId, projectId, runId);
  }

  private async markValidatingCancelRequested(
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
        status: DeploymentRunStatus.VALIDATING,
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
          status: DeploymentRunStatus.VALIDATING,
          attemptNumber: run.attemptNumber,
          message:
            'Cancellation requested while validating; worker will stop at the next checkpoint.',
        },
      });
    }
  }
}
