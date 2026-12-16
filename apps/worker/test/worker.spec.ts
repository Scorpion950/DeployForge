import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UnrecoverableError } from 'bullmq';
import {
  DeploymentRunStatus,
  PrismaClient,
} from '@deployforge/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerConfig } from '../src/config';
import {
  PreflightError,
  type WorkerGitHubClient,
} from '../src/github-preflight.client';
import { DeploymentValidationProcessor } from '../src/processor';

const RUN_DB_TESTS = Boolean(process.env.DATABASE_URL);

function encryptSecretForTest(
  plaintext: string,
  aadContext: string,
  key: Buffer,
): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aadContext, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    'v1',
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

describe.skipIf(!RUN_DB_TESTS)('DeployForge Worker DeploymentValidationProcessor', () => {
  const prisma = new PrismaClient();
  let tempPemPath: string;
  let config: WorkerConfig;
  const encryptionKey = Buffer.from(
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    'hex',
  );

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-worker-test-${Date.now()}.pem`);
    fs.writeFileSync(
      tempPemPath,
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    );
    config = {
      nodeEnv: 'test',
      databaseUrl: process.env.DATABASE_URL!,
      redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      encryptionKey,
      githubAppId: '999001',
      githubPrivateKeyPath: tempPemPath,
      concurrency: 1,
      leaseMs: 5000,
      retryDelayMs: 100,
      lockDurationMs: 10000,
      stalledIntervalMs: 2000,
    };
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    if (tempPemPath && fs.existsSync(tempPemPath)) {
      fs.unlinkSync(tempPemPath);
    }
  });

  beforeEach(async () => {
    await prisma.deploymentOutbox.deleteMany();
    await prisma.deploymentEvent.deleteMany();
    await prisma.deploymentRun.deleteMany();
    await prisma.preparedDeployment.deleteMany();
    await prisma.projectVariableRevision.deleteMany();
    await prisma.projectVariable.deleteMany();
    await prisma.applicationConfig.deleteMany();
    await prisma.projectRepository.deleteMany();
    await prisma.project.deleteMany();
    await prisma.session.deleteMany();
    await prisma.user.deleteMany();
  });

  async function seedRunFixture(options?: {
    commitSha?: string;
    includeSecret?: boolean;
    secretKey?: string;
    secretValue?: string;
    installationId?: string | null;
  }) {
    const commitSha =
      options?.commitSha ?? '1111111111111111111111111111111111111111';
    const secretKey = options?.secretKey ?? 'API_SECRET';
    const secretValue = options?.secretValue ?? 'top-secret-worker-value-999';

    const user = await prisma.user.create({
      data: {
        email: `worker-test-${Date.now()}-${Math.random()}@example.com`,
        displayName: 'Worker Test User',
        passwordHash: 'not-used-in-worker-test',
      },
    });

    const project = await prisma.project.create({
      data: {
        ownerId: user.id,
        name: `Worker Project ${Date.now()}`,
        slug: `worker-project-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      },
    });

    const variableRefs: Array<{ key: string; isSecret: boolean; version: number }> =
      [];

    if (options?.includeSecret !== false) {
      const aad = `var:${project.id}:LOCAL:${secretKey}`;
      const encryptedValue = encryptSecretForTest(secretValue, aad, encryptionKey);
      const variable = await prisma.projectVariable.create({
        data: {
          projectId: project.id,
          target: 'LOCAL',
          key: secretKey,
          isSecret: true,
          plainValue: null,
          encryptedValue,
          version: 1,
        },
      });
      await prisma.projectVariableRevision.create({
        data: {
          variableId: variable.id,
          projectId: project.id,
          target: 'LOCAL',
          key: secretKey,
          isSecret: true,
          plainValue: null,
          encryptedValue,
          version: 1,
        },
      });
      variableRefs.push({ key: secretKey, isSecret: true, version: 1 });
    }

    const configSnapshot = {
      framework: 'NODE_SERVICE',
      repoRoot: 'app',
      buildCommand: 'npm run build',
      outputDirectory: null,
      startCommand: 'npm start',
      containerPort: 3000,
      dockerfilePath: null,
      healthCheckPath: '/health',
    };

    const installationId =
      options?.installationId === undefined ? '111' : options.installationId;

    const prepared = await prisma.preparedDeployment.create({
      data: {
        projectId: project.id,
        requestedByUserId: user.id,
        idempotencyKey: `prep-${crypto.randomUUID()}`,
        target: 'LOCAL',
        installationId,
        githubRepoId: '55501',
        repoFullName: 'asha-gh/private-service',
        branch: 'main',
        commitSha,
        configVersion: 1,
        configSnapshot,
        variableRefs,
      },
    });

    const run = await prisma.deploymentRun.create({
      data: {
        projectId: project.id,
        preparedDeploymentId: prepared.id,
        requestedByUserId: user.id,
        idempotencyKey: `run-${crypto.randomUUID()}`,
        target: 'LOCAL',
        status: DeploymentRunStatus.QUEUED,
        installationId,
        githubRepoId: prepared.githubRepoId,
        repoFullName: prepared.repoFullName,
        branch: prepared.branch,
        commitSha: prepared.commitSha,
        configVersion: prepared.configVersion,
        configSnapshot,
        variableRefs,
        attemptNumber: 0,
        maxAttempts: 3,
      },
    });

    await prisma.deploymentEvent.create({
      data: {
        deploymentRunId: run.id,
        type: 'RUN_QUEUED',
        level: 'INFO',
        status: DeploymentRunStatus.QUEUED,
        attemptNumber: 0,
        message: 'Queued deployment run.',
      },
    });

    return { user, project, prepared, run, secretValue };
  }

  it('transitions valid run through VALIDATING to READY_FOR_BUILD, verifies exact SHA, and never leaks secrets', async () => {
    const { project, prepared, run, secretValue } = await seedRunFixture();
    let verifiedSha: string | null = null;

    const fakeGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => 'ghs_ephemeral_token_should_never_leak',
      verifyRepositoryAndCommit: async ({ commitSha }) => {
        verifiedSha = commitSha;
        return { commitSha };
      },
    };

    const processor = new DeploymentValidationProcessor({
      prisma,
      githubClient: fakeGitHub,
      config,
    });

    const res = await processor.processRunJob({
      deploymentRunId: run.id,
      projectId: project.id,
      preparedDeploymentId: prepared.id,
      target: 'LOCAL',
    });

    expect(res).toEqual({ outcome: 'ready_for_build', attemptNumber: 1 });
    expect(verifiedSha).toBe(run.commitSha);

    const updated = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: run.id },
    });
    expect(updated.status).toBe(DeploymentRunStatus.READY_FOR_BUILD);
    expect(updated.attemptNumber).toBe(1);
    expect(updated.readyForBuildAt).not.toBeNull();
    expect(updated.handoffSummary).toMatchObject({
      handoffStatus: 'READY_FOR_BUILD',
      commitSha: run.commitSha,
      commitVerified: true,
      installationVerified: true,
    });

    const events = await prisma.deploymentEvent.findMany({
      where: { deploymentRunId: run.id },
      orderBy: { seq: 'asc' },
    });
    expect(events.map((e) => e.type)).toEqual([
      'RUN_QUEUED',
      'PREFLIGHT_STARTED',
      'PREFLIGHT_CHECK_PASSED',
      'PREFLIGHT_CHECK_PASSED',
      'PREFLIGHT_CHECK_PASSED',
      'PREFLIGHT_CHECK_PASSED',
      'RUN_READY_FOR_BUILD',
    ]);

    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain(secretValue);
    expect(serializedEvents).not.toContain('ghs_ephemeral_token_should_never_leak');

    // Duplicate delivery after terminal completion is a clean no-op
    const dup = await processor.processRunJob({
      deploymentRunId: run.id,
      projectId: project.id,
      preparedDeploymentId: prepared.id,
      target: 'LOCAL',
    });
    expect(dup).toEqual({ outcome: 'ignored', reason: 'already_ready_for_build' });
  });

  it('distinguishes temporary rate-limit errors (bounded retries) from permanent repo revocation', async () => {
    const fixture1 = await seedRunFixture();
    let callCount = 0;
    const transientGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => 'ghs_tok',
      verifyRepositoryAndCommit: async ({ commitSha }) => {
        callCount += 1;
        if (callCount < 3) {
          throw new PreflightError(
            'GITHUB_RATE_LIMITED',
            'GitHub API rate limit exceeded during preflight validation.',
            true,
          );
        }
        return { commitSha };
      },
    };

    const proc1 = new DeploymentValidationProcessor({
      prisma,
      githubClient: transientGitHub,
      config,
    });
    const payload1 = {
      deploymentRunId: fixture1.run.id,
      projectId: fixture1.project.id,
      preparedDeploymentId: fixture1.prepared.id,
      target: 'LOCAL' as const,
    };

    // Attempt 1 & 2 throw regular Error (retryable) and reset to QUEUED
    await expect(proc1.processRunJob(payload1)).rejects.toThrow(/GITHUB_RATE_LIMITED/);
    let mid = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: fixture1.run.id },
    });
    expect(mid.status).toBe(DeploymentRunStatus.QUEUED);
    expect(mid.attemptNumber).toBe(1);
    expect(mid.failureRetryable).toBe(true);

    await expect(proc1.processRunJob(payload1)).rejects.toThrow(/GITHUB_RATE_LIMITED/);
    mid = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: fixture1.run.id },
    });
    expect(mid.status).toBe(DeploymentRunStatus.QUEUED);
    expect(mid.attemptNumber).toBe(2);

    // Attempt 3 succeeds
    const successRes = await proc1.processRunJob(payload1);
    expect(successRes).toEqual({ outcome: 'ready_for_build', attemptNumber: 3 });

    // Permanent failure stops immediately with UnrecoverableError
    const fixture2 = await seedRunFixture();
    const revokedGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => {
        throw new PreflightError(
          'GITHUB_INSTALLATION_ACCESS_REVOKED',
          'GitHub App installation no longer has access to the recorded repository.',
          false,
        );
      },
      verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
    };

    const proc2 = new DeploymentValidationProcessor({
      prisma,
      githubClient: revokedGitHub,
      config,
    });
    await expect(
      proc2.processRunJob({
        deploymentRunId: fixture2.run.id,
        projectId: fixture2.project.id,
        preparedDeploymentId: fixture2.prepared.id,
        target: 'LOCAL',
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    const failedRun = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: fixture2.run.id },
    });
    expect(failedRun.status).toBe(DeploymentRunStatus.FAILED);
    expect(failedRun.attemptNumber).toBe(1);
    expect(failedRun.failureCode).toBe('GITHUB_INSTALLATION_ACCESS_REVOKED');
    expect(failedRun.failureRetryable).toBe(false);
  });

  it('recovers from worker interruption during a claimed job and ignores duplicate delivery while lease is active', async () => {
    const { project, prepared, run } = await seedRunFixture();

    let releaseFirstWorker!: () => void;
    let enterVerify!: () => void;
    const enteredVerify = new Promise<void>((resolve) => {
      enterVerify = resolve;
    });

    const slowGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => 'ghs_tok',
      verifyRepositoryAndCommit: async ({ commitSha }) => {
        enterVerify();
        await new Promise<void>((resolve) => {
          releaseFirstWorker = resolve;
        });
        return { commitSha };
      },
    };

    const fastGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => 'ghs_tok2',
      verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
    };

    const procSlow = new DeploymentValidationProcessor({
      prisma,
      githubClient: slowGitHub,
      config,
    });
    const procFast = new DeploymentValidationProcessor({
      prisma,
      githubClient: fastGitHub,
      config,
    });

    const payload = {
      deploymentRunId: run.id,
      projectId: project.id,
      preparedDeploymentId: prepared.id,
      target: 'LOCAL' as const,
    };

    const inFlight = procSlow.processRunJob(payload);
    await enteredVerify;

    // Duplicate delivery while lease is active is safely ignored
    const duplicate = await procFast.processRunJob(payload);
    expect(duplicate).toEqual({
      outcome: 'ignored',
      reason: 'duplicate_delivery_active_lease',
    });

    // Simulate worker crash: expire lease in DB
    await prisma.deploymentRun.update({
      where: { id: run.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1000) },
    });

    // Recovery worker claims and completes the run
    const recovered = await procFast.processRunJob(payload);
    expect(recovered).toEqual({ outcome: 'ready_for_build', attemptNumber: 2 });

    // Even if the stalled original promise later resumes, its stale claimToken commits nothing
    releaseFirstWorker();
    const staleResult = await inFlight;
    expect(staleResult).toEqual({ outcome: 'ignored', reason: 'claim_lost' });

    const finalRun = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: run.id },
    });
    expect(finalRun.status).toBe(DeploymentRunStatus.READY_FOR_BUILD);

    const events = await prisma.deploymentEvent.findMany({
      where: { deploymentRunId: run.id },
      orderBy: { seq: 'asc' },
    });
    expect(events.filter((e) => e.type === 'RUN_READY_FOR_BUILD')).toHaveLength(1);
    expect(events.some((e) => e.type === 'PREFLIGHT_RECOVERED')).toBe(true);
  });

  it('handles cooperative cancellation deterministically during validation', async () => {
    const { project, prepared, run } = await seedRunFixture();

    let enterVerify!: () => void;
    let releaseVerify!: () => void;
    const enteredVerify = new Promise<void>((resolve) => {
      enterVerify = resolve;
    });

    const barrierGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => 'ghs_tok',
      verifyRepositoryAndCommit: async ({ commitSha }) => {
        enterVerify();
        await new Promise<void>((resolve) => {
          releaseVerify = resolve;
        });
        return { commitSha };
      },
    };

    const proc = new DeploymentValidationProcessor({
      prisma,
      githubClient: barrierGitHub,
      config,
    });

    const jobPromise = proc.processRunJob({
      deploymentRunId: run.id,
      projectId: project.id,
      preparedDeploymentId: prepared.id,
      target: 'LOCAL',
    });
    await enteredVerify;

    // Simulate user requesting cooperative cancel while VALIDATING
    await prisma.deploymentRun.update({
      where: { id: run.id },
      data: { cancelRequestedAt: new Date() },
    });

    releaseVerify();
    const outcome = await jobPromise;
    expect(outcome).toEqual({ outcome: 'cancelled' });

    const finalRun = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: run.id },
    });
    expect(finalRun.status).toBe(DeploymentRunStatus.CANCELLED);
    expect(finalRun.readyForBuildAt).toBeNull();
  });
});
