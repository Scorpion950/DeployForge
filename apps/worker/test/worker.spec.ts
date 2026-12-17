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
import type { ArtifactRegistry } from '../src/artifact-registry';
import type { WorkerConfig } from '../src/config';
import {
  PreflightError,
  type WorkerGitHubClient,
} from '../src/github-preflight.client';
import type { BuildProvider } from '../src/jenkins-build.provider';
import { DeploymentValidationProcessor } from '../src/processor';
import { createTarGzBuffer } from '../src/tar-archive';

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
  let tempStagingDir: string;
  let config: WorkerConfig;
  const encryptionKey = Buffer.from(
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    'hex',
  );

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-worker-test-${Date.now()}.pem`);
    tempStagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-worker-stage-'));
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
      preflightTimeoutMs: 10_000,
      allowedRepos: ['Scorpion950/DeployForge'],
      jenkinsUrl: 'http://jenkins:8080',
      jenkinsJobName: 'DeployForge-Application-Build',
      jenkinsServiceUser: 'deployforge_svc',
      jenkinsServicePasswordFile: tempPemPath,
      registryUrl: 'http://registry:5000',
      registryPublicHost: 'localhost:5050',
      stagingDir: tempStagingDir,
      buildTimeoutSec: 30,
      scanTimeoutSec: 30,
      smokeRunnerUrl: '',
      smokeTimeoutMs: 15_000,
      runtimeRunnerUrl: '',
      runtimeRunnerTokenFile: '',
      appGatewayPort: 8083,
      runtimeHealthTimeoutMs: 10_000,
      runtimeStopTimeoutSec: 5,
      maxSourceBytes: 10 * 1024 * 1024,
      maxImageBytes: 500 * 1024 * 1024,
      trivyFailOnCritical: true,
      trivyMaxHigh: -1,
    };
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    if (tempPemPath && fs.existsSync(tempPemPath)) {
      fs.unlinkSync(tempPemPath);
    }
    if (tempStagingDir && fs.existsSync(tempStagingDir)) {
      fs.rmSync(tempStagingDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await prisma.vulnerabilityScanResult.deleteMany();
    await prisma.buildArtifact.deleteMany();
    await prisma.buildLogEntry.deleteMany();
    await prisma.buildStage.deleteMany();
    await prisma.buildAttempt.deleteMany();
    await prisma.trustedRepository.deleteMany();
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
    repoFullName?: string;
    autoStartBuild?: boolean;
  }) {
    const commitSha =
      options?.commitSha ?? '1111111111111111111111111111111111111111';
    const secretKey = options?.secretKey ?? 'API_SECRET';
    const secretValue = options?.secretValue ?? 'top-secret-worker-value-999';
    const repoFullName = options?.repoFullName ?? 'asha-gh/private-service';
    const autoStartBuild = options?.autoStartBuild ?? false;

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
        repoFullName,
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
        correlationId: crypto.randomUUID(),
        autoStartBuild,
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
      downloadCommitTarball: async () => Buffer.alloc(0),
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
      downloadCommitTarball: async () => Buffer.alloc(0),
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
      downloadCommitTarball: async () => Buffer.alloc(0),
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
      downloadCommitTarball: async () => Buffer.alloc(0),
    };

    const fastGitHub: WorkerGitHubClient = {
      createInstallationAccessToken: async () => 'ghs_tok2',
      verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
      downloadCommitTarball: async () => Buffer.alloc(0),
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
      downloadCommitTarball: async () => Buffer.alloc(0),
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

  it('rejects untrusted repositories from executing builds even when preflight passes', async () => {
    const { project, prepared, run } = await seedRunFixture({
      repoFullName: 'untrusted-org/public-repo',
      autoStartBuild: true,
    });

    let triggeredJenkins = false;
    const mockBuildProvider: BuildProvider = {
      isConfigured: () => true,
      triggerBuild: async () => {
        triggeredJenkins = true;
        return { queueId: '1' };
      },
      getQueueItem: async () => ({ state: 'queued' }),
      findBuildByCorrelationId: async () => null,
      getBuildInfo: async () => ({ building: false, result: 'SUCCESS', durationMs: 100, url: '' }),
      getProgressiveLog: async () => ({ text: '', nextOffset: 0, hasMore: false }),
      fetchArtifactJson: async () => null,
      cancelQueueItem: async () => undefined,
      stopBuild: async () => undefined,
    };
    const mockRegistry: ArtifactRegistry = {
      checkHealth: async () => true,
      verifyManifestAndGetSize: async () => ({
        imageDigest: 'sha256:abc',
        configDigest: null,
        sizeBytes: 100,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
      }),
    };

    const proc = new DeploymentValidationProcessor({
      prisma,
      githubClient: {
        createInstallationAccessToken: async () => 'ghs_tok',
        verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
        downloadCommitTarball: async () => Buffer.alloc(0),
      },
      buildProvider: mockBuildProvider,
      artifactRegistry: mockRegistry,
      buildPollIntervalMs: 50,
      config,
    });

    await expect(
      proc.processRunJob({
        deploymentRunId: run.id,
        projectId: project.id,
        preparedDeploymentId: prepared.id,
        target: 'LOCAL',
      }),
    ).rejects.toThrow(/REPOSITORY_EXECUTION_NOT_AUTHORIZED/);

    expect(triggeredJenkins).toBe(false);
    const updated = await prisma.deploymentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(updated.status).toBe(DeploymentRunStatus.FAILED);
    expect(updated.failureCode).toBe('REPOSITORY_EXECUTION_NOT_AUTHORIZED');
  });

  it('executes authorized Jenkins build lifecycle to IMAGE_READY, redacts split secrets, verifies digest, and records Trivy scan', async () => {
    const splitSecret = 'super-secret-split-token-xyz';
    const { project, prepared, run } = await seedRunFixture({
      repoFullName: 'Scorpion950/DeployForge',
      autoStartBuild: true,
      secretValue: splitSecret,
    });

    const sampleTar = createTarGzBuffer([
      {
        path: 'Scorpion950-DeployForge-1111111/app/package.json',
        content: Buffer.from('{"name":"app","scripts":{"start":"node server.js"}}'),
      },
      {
        path: 'Scorpion950-DeployForge-1111111/app/server.js',
        content: Buffer.from('console.log("ok")'),
      },
    ]);

    const digest = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    let logCall = 0;

    const mockBuildProvider: BuildProvider = {
      isConfigured: () => true,
      triggerBuild: async () => ({ queueId: '77' }),
      getQueueItem: async () => ({
        state: 'started',
        buildNumber: 12,
        buildUrl: 'http://jenkins:8080/job/DeployForge-Application-Build/12/',
      }),
      findBuildByCorrelationId: async () => null,
      getBuildInfo: async () => ({
        building: logCall < 2,
        result: logCall < 2 ? null : 'SUCCESS',
        durationMs: 2450,
        url: 'http://jenkins:8080/job/DeployForge-Application-Build/12/',
      }),
      getProgressiveLog: async () => {
        logCall += 1;
        if (logCall === 1) {
          // Split the secret across chunk 1 and chunk 2!
          return {
            text:
              '[DF_STAGE:DEPENDENCY_INSTALL] npm install done\n[DF_STAGE:IMAGE_GENERATION] leaking=super-secret-',
            nextOffset: 90,
            hasMore: true,
          };
        }
        return {
          text:
            'split-token-xyz\n[DF_STAGE:VULNERABILITY_SCAN] scanning image\n[DF_STAGE:VULNERABILITY_SCAN] Summary CRITICAL=0 HIGH=1 MEDIUM=0 LOW=2 UNKNOWN=0\n',
          nextOffset: 240,
          hasMore: false,
        };
      },
      fetchArtifactJson: async (_job, _num, artifactPath) => {
        if (artifactPath === 'build-result.json') {
          return {
            digest,
            imageRepository: `df-${project.id}`,
            imageTag: `run-${run.id.slice(0, 8)}-1111111-a1`,
            imageReference: `registry:5000/df-${project.id}@${digest}`,
            buildDurationMs: 2450,
            trivyVersion: 'Version: 0.60.0',
            scanCompleted: true,
            scanError: null,
          } as never;
        }
        if (artifactPath === 'trivy-report.json') {
          return {
            Results: [
              {
                Target: 'node:24-alpine',
                Vulnerabilities: [
                  {
                    VulnerabilityID: 'CVE-2026-0001',
                    PkgName: 'openssl',
                    Severity: 'HIGH',
                    InstalledVersion: '3.0.0',
                    FixedVersion: '3.0.1',
                  },
                ],
              },
            ],
          } as never;
        }
        return null;
      },
      cancelQueueItem: async () => undefined,
      stopBuild: async () => undefined,
    };

    const mockRegistry: ArtifactRegistry = {
      checkHealth: async () => true,
      verifyManifestAndGetSize: async () => ({
        imageDigest: digest,
        configDigest: 'sha256:0000111122223333444455556666777788889999aaaabbbbccccddddeeeeffff',
        sizeBytes: 42_000_000,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
      }),
    };

    const mockSmokeRunner = {
      checkHealth: async () => true,
      runSmokeTest: async () => ({
        passed: true,
        httpStatus: 200,
        localImageId: 'sha256:feedface0000111122223333444455556666777788889999aaaabbbbccccdddd',
        checkedAt: new Date().toISOString(),
        durationMs: 120,
        summary: 'Smoke container responded HTTP 200 on / (port 3000) and was removed.',
      }),
    };

    const proc = new DeploymentValidationProcessor({
      prisma,
      githubClient: {
        createInstallationAccessToken: async () => 'ghs_tok_build',
        verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
        downloadCommitTarball: async () => sampleTar,
      },
      buildProvider: mockBuildProvider,
      artifactRegistry: mockRegistry,
      smokeRunner: mockSmokeRunner,
      buildPollIntervalMs: 50,
      config,
    });

    const result = await proc.processRunJob({
      deploymentRunId: run.id,
      projectId: project.id,
      preparedDeploymentId: prepared.id,
      target: 'LOCAL',
    });

    expect(result).toEqual({
      outcome: 'image_ready',
      buildAttemptNumber: 1,
      digest,
    });

    const finalRun = await prisma.deploymentRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(finalRun.status).toBe(DeploymentRunStatus.IMAGE_READY);
    expect(finalRun.jenkinsBuildNumber).toBe(12);

    const logs = await prisma.buildLogEntry.findMany({
      where: { deploymentRunId: run.id },
      orderBy: { seq: 'asc' },
    });
    expect(logs.length).toBeGreaterThan(2);
    const combinedLogs = logs.map((l) => l.message).join('\n');
    expect(combinedLogs).not.toContain(splitSecret);
    expect(combinedLogs).toContain('[redacted-secret]');

    const artifact = await prisma.buildArtifact.findFirstOrThrow({
      where: { deploymentRunId: run.id },
    });
    expect(artifact.imageDigest).toBe(digest);
    expect(artifact.localImageId).toBe(
      'sha256:feedface0000111122223333444455556666777788889999aaaabbbbccccdddd',
    );
    expect(artifact.archiveChecksum).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(artifact.smokeTestStatus).toBe('PASSED');
    expect(artifact.smokeTestHttpStatus).toBe(200);
    expect(Number(artifact.sizeBytes)).toBe(42_000_000);

    const scan = await prisma.vulnerabilityScanResult.findFirstOrThrow({
      where: { deploymentRunId: run.id },
    });
    expect(scan.policyOutcome).toBe('PASSED');
    expect(scan.highCount).toBe(1);
    expect(scan.criticalCount).toBe(0);
  });

  it('blocks release on Trivy CRITICAL policy violation, distinguishes scanner infra failure, reconciles restarts, and handles running build cancellation', async () => {
    const sampleTar = createTarGzBuffer([
      {
        path: 'Scorpion950-DeployForge-1111111/app/package.json',
        content: Buffer.from('{"name":"app","scripts":{"start":"node server.js"}}'),
      },
      {
        path: 'Scorpion950-DeployForge-1111111/app/server.js',
        content: Buffer.from('console.log("ok")'),
      },
    ]);
    const digest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    // 1. Trivy CRITICAL policy block
    const f1 = await seedRunFixture({
      repoFullName: 'Scorpion950/DeployForge',
      autoStartBuild: true,
    });
    const procPolicy = new DeploymentValidationProcessor({
      prisma,
      githubClient: {
        createInstallationAccessToken: async () => 'ghs_tok',
        verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
        downloadCommitTarball: async () => sampleTar,
      },
      buildProvider: {
        isConfigured: () => true,
        triggerBuild: async () => ({ queueId: '88' }),
        getQueueItem: async () => ({ state: 'started', buildNumber: 21 }),
        findBuildByCorrelationId: async () => null,
        getBuildInfo: async () => ({ building: false, result: 'SUCCESS', durationMs: 500, url: '' }),
        getProgressiveLog: async () => ({ text: '[DF_STAGE:VULNERABILITY_SCAN] done\n', nextOffset: 40, hasMore: false }),
        fetchArtifactJson: async (_j, _n, p) =>
          p === 'build-result.json'
            ? ({
                digest,
                imageRepository: `df-${f1.project.id}`,
                imageTag: 't1',
                imageReference: `registry:5000/df-${f1.project.id}@${digest}`,
                buildDurationMs: 500,
                trivyVersion: '0.60.0',
                scanCompleted: true,
                scanError: null,
              } as never)
            : ({
                Results: [
                  {
                    Vulnerabilities: [
                      { VulnerabilityID: 'CVE-2026-9999', PkgName: 'lib', Severity: 'CRITICAL' },
                    ],
                  },
                ],
              } as never),
        cancelQueueItem: async () => undefined,
        stopBuild: async () => undefined,
      },
      artifactRegistry: {
        checkHealth: async () => true,
        verifyManifestAndGetSize: async () => ({
          imageDigest: digest,
          configDigest: null,
          sizeBytes: 1000,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
      },
      buildPollIntervalMs: 50,
      config,
    });

    await expect(
      procPolicy.processRunJob({
        deploymentRunId: f1.run.id,
        projectId: f1.project.id,
        preparedDeploymentId: f1.prepared.id,
        target: 'LOCAL',
      }),
    ).rejects.toThrow(/VULNERABILITY_POLICY_FAILED/);

    const blockedScan = await prisma.vulnerabilityScanResult.findFirstOrThrow({
      where: { deploymentRunId: f1.run.id },
    });
    expect(blockedScan.policyOutcome).toBe('FAILED_POLICY');
    expect(blockedScan.criticalCount).toBe(1);
    expect(await prisma.buildArtifact.count({ where: { deploymentRunId: f1.run.id } })).toBe(0);

    // 2. Running build cancellation + Jenkins stopBuild invocation
    const f2 = await seedRunFixture({
      repoFullName: 'Scorpion950/DeployForge',
      autoStartBuild: true,
    });
    let stopCalledWith: number | null = null;
    let enteredPolling!: () => void;
    const pollingReady = new Promise<void>((resolve) => {
      enteredPolling = resolve;
    });

    const procCancel = new DeploymentValidationProcessor({
      prisma,
      githubClient: {
        createInstallationAccessToken: async () => 'ghs_tok',
        verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
        downloadCommitTarball: async () => sampleTar,
      },
      buildProvider: {
        isConfigured: () => true,
        triggerBuild: async () => ({ queueId: '99' }),
        getQueueItem: async () => ({ state: 'started', buildNumber: 33 }),
        findBuildByCorrelationId: async () => null,
        getBuildInfo: async () => {
          enteredPolling();
          return { building: true, result: null, durationMs: 0, url: '' };
        },
        getProgressiveLog: async () => ({ text: '', nextOffset: 0, hasMore: true }),
        fetchArtifactJson: async () => null,
        cancelQueueItem: async () => undefined,
        stopBuild: async (_job, num) => {
          stopCalledWith = num;
        },
      },
      artifactRegistry: {
        checkHealth: async () => true,
        verifyManifestAndGetSize: async () => ({
          imageDigest: digest,
          configDigest: null,
          sizeBytes: 1000,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
      },
      buildPollIntervalMs: 50,
      config,
    });

    const runPromise = procCancel.processRunJob({
      deploymentRunId: f2.run.id,
      projectId: f2.project.id,
      preparedDeploymentId: f2.prepared.id,
      target: 'LOCAL',
    });
    await pollingReady;

    await prisma.deploymentRun.update({
      where: { id: f2.run.id },
      data: { cancelRequestedAt: new Date() },
    });
    const cancelRes = await runPromise;
    expect(cancelRes).toEqual({ outcome: 'cancelled' });
    expect(stopCalledWith).toBe(33);

    // 3. Worker restart & Jenkins build reconciliation without duplicate triggerBuild
    const f3 = await seedRunFixture({
      repoFullName: 'Scorpion950/DeployForge',
      autoStartBuild: true,
    });
    await prisma.deploymentRun.update({
      where: { id: f3.run.id },
      data: {
        status: DeploymentRunStatus.BUILDING,
        buildAttemptNumber: 1,
        leaseExpiresAt: new Date(Date.now() - 1000),
      },
    });
    await prisma.buildAttempt.create({
      data: {
        deploymentRunId: f3.run.id,
        attemptNumber: 1,
        correlationId: f3.run.correlationId!,
        status: DeploymentRunStatus.BUILDING,
        jenkinsJobName: 'DeployForge-Application-Build',
        stagedBuildId: crypto.randomUUID(),
      },
    });

    let triggerCalledOnRecovery = false;
    const procRecover = new DeploymentValidationProcessor({
      prisma,
      githubClient: {
        createInstallationAccessToken: async () => 'ghs_tok',
        verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
        downloadCommitTarball: async () => sampleTar,
      },
      buildProvider: {
        isConfigured: () => true,
        triggerBuild: async () => {
          triggerCalledOnRecovery = true;
          return { queueId: '999' };
        },
        getQueueItem: async () => ({ state: 'started', buildNumber: 44 }),
        findBuildByCorrelationId: async () => ({
          buildNumber: 44,
          buildUrl: 'http://jenkins:8080/job/DeployForge-Application-Build/44/',
          building: false,
          result: 'SUCCESS',
        }),
        getBuildInfo: async () => ({ building: false, result: 'SUCCESS', durationMs: 300, url: '' }),
        getProgressiveLog: async () => ({ text: '[DF_STAGE:IMAGE_GENERATION] ok\n', nextOffset: 30, hasMore: false }),
        fetchArtifactJson: async (_j, _n, p) =>
          p === 'build-result.json'
            ? ({
                digest,
                imageRepository: `df-${f3.project.id}`,
                imageTag: 't3',
                imageReference: `registry:5000/df-${f3.project.id}@${digest}`,
                buildDurationMs: 300,
                trivyVersion: '0.60.0',
                scanCompleted: true,
                scanError: null,
              } as never)
            : ({ Results: [] } as never),
        cancelQueueItem: async () => undefined,
        stopBuild: async () => undefined,
      },
      artifactRegistry: {
        checkHealth: async () => true,
        verifyManifestAndGetSize: async () => ({
          imageDigest: digest,
          configDigest: null,
          sizeBytes: 1200,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
      },
      buildPollIntervalMs: 50,
      config,
    });

    const recoverRes = await procRecover.processRunJob({
      deploymentRunId: f3.run.id,
      projectId: f3.project.id,
      preparedDeploymentId: f3.prepared.id,
      target: 'LOCAL',
      action: 'BUILD',
    });
    expect(recoverRes).toEqual({
      outcome: 'image_ready',
      buildAttemptNumber: 1,
      digest,
    });
    expect(triggerCalledOnRecovery).toBe(false);

    // 4. Failed isolated smoke test blocks IMAGE_READY and creates zero BuildArtifact records
    const f4 = await seedRunFixture({
      repoFullName: 'Scorpion950/DeployForge',
      autoStartBuild: true,
    });
    const procSmokeFail = new DeploymentValidationProcessor({
      prisma,
      githubClient: {
        createInstallationAccessToken: async () => 'ghs_tok',
        verifyRepositoryAndCommit: async ({ commitSha }) => ({ commitSha }),
        downloadCommitTarball: async () => sampleTar,
      },
      buildProvider: {
        isConfigured: () => true,
        triggerBuild: async () => ({ queueId: '101' }),
        getQueueItem: async () => ({ state: 'started', buildNumber: 55 }),
        findBuildByCorrelationId: async () => null,
        getBuildInfo: async () => ({ building: false, result: 'SUCCESS', durationMs: 250, url: '' }),
        getProgressiveLog: async () => ({ text: '[DF_STAGE:IMAGE_GENERATION] ok\n', nextOffset: 30, hasMore: false }),
        fetchArtifactJson: async (_j, _n, p) =>
          p === 'build-result.json'
            ? ({
                digest,
                imageRepository: `df-${f4.project.id}`,
                imageTag: 't4',
                imageReference: `registry:5000/df-${f4.project.id}@${digest}`,
                buildDurationMs: 250,
                trivyVersion: '0.60.0',
                scanCompleted: true,
                scanError: null,
              } as never)
            : ({ Results: [] } as never),
        cancelQueueItem: async () => undefined,
        stopBuild: async () => undefined,
      },
      artifactRegistry: {
        checkHealth: async () => true,
        verifyManifestAndGetSize: async () => ({
          imageDigest: digest,
          configDigest: 'sha256:1234',
          sizeBytes: 1200,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
      },
      smokeRunner: {
        checkHealth: async () => true,
        runSmokeTest: async () => ({
          passed: false,
          httpStatus: 500,
          localImageId: 'sha256:1234',
          checkedAt: new Date().toISOString(),
          durationMs: 200,
          summary: 'HTTP 500 from /',
          errorMessage: 'Smoke container returned HTTP 500 on health check.',
        }),
      },
      buildPollIntervalMs: 50,
      config,
    });

    await expect(
      procSmokeFail.processRunJob({
        deploymentRunId: f4.run.id,
        projectId: f4.project.id,
        preparedDeploymentId: f4.prepared.id,
        target: 'LOCAL',
      }),
    ).rejects.toThrow(/Smoke container returned HTTP 500/);
    expect(await prisma.buildArtifact.count({ where: { deploymentRunId: f4.run.id } })).toBe(0);
    const failedSmokeRun = await prisma.deploymentRun.findUniqueOrThrow({ where: { id: f4.run.id } });
    expect(failedSmokeRun.status).toBe(DeploymentRunStatus.FAILED);
    expect(failedSmokeRun.failureCode).toBe('SMOKE_TEST_FAILED');
  });
});
