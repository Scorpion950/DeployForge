import * as crypto from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import {
  DEPLOYMENT_RUN_STATUS_LABELS,
  type DeploymentHandoffSummaryDto,
  type DeploymentJobPayload,
  type PreparedConfigSnapshotDto,
  type PreparedVariableRefDto,
  isTerminalDeploymentRunStatus,
  validateConfigSnapshotForTarget,
} from '@deployforge/contracts';
import {
  DeploymentEventLevel,
  DeploymentRunStatus,
  Prisma,
  type DeploymentRun,
  type PrismaClient,
} from '@deployforge/database';
import {
  readGitHubPrivateKeyPem,
  type WorkerConfig,
} from './config';
import { verifyEncryptedSecretEnvelope } from './crypto';
import {
  PreflightError,
  sanitizeFailureMessage,
  type WorkerGitHubClient,
} from './github-preflight.client';

export type ProcessRunResult =
  | { outcome: 'ready_for_build'; attemptNumber: number }
  | { outcome: 'cancelled' }
  | { outcome: 'ignored'; reason: string };

export interface ProcessorOptions {
  prisma: PrismaClient;
  githubClient: WorkerGitHubClient;
  config: WorkerConfig;
  notifyEvent?: (runId: string, seq?: number) => Promise<void> | void;
  logger?: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

export class DeploymentValidationProcessor {
  private readonly prisma: PrismaClient;
  private readonly githubClient: WorkerGitHubClient;
  private readonly config: WorkerConfig;
  private readonly notifyEvent?: (runId: string, seq?: number) => Promise<void> | void;
  private readonly logger: {
    log: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };

  constructor(options: ProcessorOptions) {
    this.prisma = options.prisma;
    this.githubClient = options.githubClient;
    this.config = options.config;
    this.notifyEvent = options.notifyEvent;
    this.logger = options.logger ?? {
      log: (msg) => console.log(`[worker] ${msg}`),
      warn: (msg) => console.warn(`[worker] ${msg}`),
      error: (msg) => console.error(`[worker] ${msg}`),
    };
  }

  async processRunJob(payload: DeploymentJobPayload): Promise<ProcessRunResult> {
    const claimToken = crypto.randomUUID();
    const claimResult = await this.claimRun(payload.deploymentRunId, claimToken);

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
    await this.emitNotify(run.id, eventSeq);

    const heartbeatIntervalMs = Math.max(500, Math.floor(this.config.leaseMs / 2));
    const heartbeat = setInterval(() => {
      void this.prisma.deploymentRun
        .updateMany({
          where: {
            id: run.id,
            status: DeploymentRunStatus.VALIDATING,
            claimToken,
          },
          data: {
            leaseExpiresAt: new Date(Date.now() + this.config.leaseMs),
          },
        })
        .catch(() => undefined);
    }, heartbeatIntervalMs);
    heartbeat.unref();

    try {
      // 1. Verify prepared snapshot ownership, target, and immutable identity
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

      // 2. Verify framework configuration snapshot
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

      // 3. Verify versioned variable & encrypted secret references (without exposing values)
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

      // 4. Verify GitHub installation access, repository, and exact commit SHA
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

      // 5. Deterministic completion vs cancellation race commit
      const commitOutcome = await this.commitReadyForBuild({
        run,
        claimToken,
        framework: parsedConfig.framework,
        variableCount: varStats.total,
        secretRefCount: varStats.secretCount,
      });

      if (commitOutcome === 'cancelled') {
        return { outcome: 'cancelled' };
      }

      if (commitOutcome === 'ignored') {
        return { outcome: 'ignored', reason: 'claim_lost' };
      }

      return { outcome: 'ready_for_build', attemptNumber: run.attemptNumber };
    } catch (error) {
      if (await this.finalizeIfCancelled(run.id, claimToken, run.attemptNumber)) {
        return { outcome: 'cancelled' };
      }

      const classified = this.classifyError(error);
      const result = await this.handleValidationFailure(run, claimToken, classified);

      if (result === 'retry') {
        throw new Error(`${classified.code}: ${classified.message}`);
      }
      if (result === 'failed') {
        throw new UnrecoverableError(`${classified.code}: ${classified.message}`);
      }
      return { outcome: 'ignored', reason: 'claim_lost_on_error' };
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async claimRun(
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

      if (isTerminalDeploymentRunStatus(run.status)) {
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

      // Status is VALIDATING: either an active lease (duplicate delivery) or expired lease (crash recovery).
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
    }

    return result.outcome;
  }

  private classifyError(error: unknown): PreflightError {
    if (error instanceof PreflightError) {
      return error;
    }
    const rawMsg = error instanceof Error ? error.message : 'Unexpected preflight failure.';
    this.logger.warn(`Unexpected error during preflight: ${sanitizeFailureMessage(rawMsg)}`);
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
}
