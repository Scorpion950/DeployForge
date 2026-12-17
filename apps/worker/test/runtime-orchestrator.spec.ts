import * as crypto from 'node:crypto';
import { PrismaClient } from '@deployforge/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerConfig } from '../src/config';
import { RuntimeOrchestrator } from '../src/runtime-orchestrator';
import type { RoutingProvider, RuntimeProvider } from '../src/runtime-provider';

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

describe.skipIf(!RUN_DB_TESTS)('DeployForge Worker RuntimeOrchestrator', () => {
  const prisma = new PrismaClient();
  const encryptionKey = Buffer.from(
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    'hex',
  );
  let config: WorkerConfig;

  beforeAll(async () => {
    await prisma.$connect();
    config = {
      nodeEnv: 'test',
      databaseUrl: process.env.DATABASE_URL!,
      redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      encryptionKey,
      githubAppId: '999001',
      githubPrivateKeyPath: '',
      concurrency: 1,
      leaseMs: 15_000,
      retryDelayMs: 50,
      lockDurationMs: 20_000,
      stalledIntervalMs: 5000,
      preflightTimeoutMs: 5000,
      allowedRepos: ['Scorpion950/DeployForge'],
      jenkinsUrl: 'http://jenkins:8080',
      jenkinsJobName: 'DeployForge-Application-Build',
      jenkinsServiceUser: 'svc',
      jenkinsServicePasswordFile: '',
      registryUrl: 'http://registry:5000',
      registryPublicHost: 'localhost:5050',
      stagingDir: '/tmp',
      buildTimeoutSec: 30,
      scanTimeoutSec: 20,
      smokeRunnerUrl: '',
      smokeTimeoutMs: 5000,
      runtimeRunnerUrl: 'http://runtime-runner:4020',
      runtimeRunnerTokenFile: '',
      appGatewayPort: 8083,
      runtimeHealthTimeoutMs: 5000,
      runtimeStopTimeoutSec: 2,
      maxSourceBytes: 5 * 1024 * 1024,
      maxImageBytes: 100 * 1024 * 1024,
      trivyFailOnCritical: true,
      trivyMaxHigh: -1,
    };
  });

  beforeEach(async () => {
    await prisma.runtimeLogEntry.deleteMany();
    await prisma.runtimeOperationEvent.deleteMany();
    await prisma.runtimeOperation.deleteMany();
    await prisma.applicationRuntime.deleteMany();
    await prisma.deploymentOutbox.deleteMany();
    await prisma.deploymentEvent.deleteMany();
    await prisma.buildArtifact.deleteMany();
    await prisma.vulnerabilityScanResult.deleteMany();
    await prisma.buildAttempt.deleteMany();
    await prisma.deploymentRun.deleteMany();
    await prisma.preparedDeployment.deleteMany();
    await prisma.projectVariableRevision.deleteMany();
    await prisma.projectVariable.deleteMany();
    await prisma.project.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seedRuntimeFixture(options?: { withExistingRunning?: boolean }) {
    const user = await prisma.user.create({
      data: {
        email: `rt-${Date.now()}-${Math.random()}@example.com`,
        displayName: 'Runtime Tester',
        passwordHash: 'hash',
      },
    });
    const project = await prisma.project.create({
      data: {
        ownerId: user.id,
        name: 'Runtime Test App',
        slug: 'runtime-test-app',
      },
    });

    const aad = `var:${project.id}:LOCAL:RUNTIME_SECRET`;
    const encVal = encryptSecretForTest('super-secret-runtime-token-123', aad, encryptionKey);
    const variable = await prisma.projectVariable.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        key: 'RUNTIME_SECRET',
        isSecret: true,
        encryptedValue: encVal,
        version: 1,
      },
    });
    await prisma.projectVariableRevision.create({
      data: {
        variableId: variable.id,
        projectId: project.id,
        target: 'LOCAL',
        key: 'RUNTIME_SECRET',
        isSecret: true,
        encryptedValue: encVal,
        version: 1,
      },
    });

    const prepared = await prisma.preparedDeployment.create({
      data: {
        projectId: project.id,
        requestedByUserId: user.id,
        idempotencyKey: `prep-${Date.now()}`,
        target: 'LOCAL',
        githubRepoId: '123',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: 'a'.repeat(40),
        configVersion: 1,
        configSnapshot: {
          framework: 'NODE_SERVICE',
          repoRoot: 'app',
          buildCommand: null,
          outputDirectory: null,
          startCommand: 'npm start',
          containerPort: 3000,
          dockerfilePath: null,
          healthCheckPath: '/',
        },
        variableRefs: [{ key: 'RUNTIME_SECRET', isSecret: true, version: 1 }],
      },
    });

    const digest = `sha256:${'d'.repeat(64)}`;
    const run = await prisma.deploymentRun.create({
      data: {
        projectId: project.id,
        preparedDeploymentId: prepared.id,
        requestedByUserId: user.id,
        idempotencyKey: `run-${Date.now()}`,
        target: 'LOCAL',
        status: 'STARTING',
        deployAfterBuild: true,
        githubRepoId: '123',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: prepared.commitSha,
        configVersion: 1,
        configSnapshot: prepared.configSnapshot as object,
        variableRefs: prepared.variableRefs as object,
      },
    });

    const artifact = await prisma.buildArtifact.create({
      data: {
        projectId: project.id,
        deploymentRunId: run.id,
        preparedDeploymentId: prepared.id,
        githubRepoId: '123',
        repoFullName: 'Scorpion950/DeployForge',
        commitSha: prepared.commitSha,
        buildAttemptNumber: 1,
        framework: 'NODE_SERVICE',
        imageRepository: `df-${project.id}`,
        imageTag: 't1',
        imageReference: `localhost:5050/df-${project.id}@${digest}`,
        imageDigest: digest,
        localImageId: `sha256:${'e'.repeat(64)}`,
        sizeBytes: BigInt(1024000),
        buildDurationMs: 1200,
        smokeTestStatus: 'PASSED',
        smokeTestHttpStatus: 200,
        verifiedAt: new Date(),
        retained: true,
      },
    });

    await prisma.vulnerabilityScanResult.create({
      data: {
        deploymentRunId: run.id,
        artifactId: artifact.id,
        scannerVersion: 'trivy 0.60.0',
        scannedAt: new Date(),
        policyOutcome: 'PASSED',
        policySummary: '0 critical',
      },
    });

    const runtime = await prisma.applicationRuntime.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        routeHostname: `runtime-test-app-${project.id.slice(0, 8)}.localhost`,
        routePort: 8083,
        applicationUrl: `http://runtime-test-app-${project.id.slice(0, 8)}.localhost:8083`,
        desiredState: 'RUNNING',
        observedState: options?.withExistingRunning ? 'RUNNING' : 'STARTING',
        activeDeploymentRunId: options?.withExistingRunning ? run.id : null,
        activeArtifactId: options?.withExistingRunning ? artifact.id : null,
        activePreparedDeploymentId: options?.withExistingRunning ? prepared.id : null,
        activeCommitSha: options?.withExistingRunning ? prepared.commitSha : null,
        activeGeneration: options?.withExistingRunning ? 1 : 0,
        nextGeneration: options?.withExistingRunning ? 2 : 1,
        currentContainerName: options?.withExistingRunning
          ? `df-app-${project.id.replace(/-/g, '').slice(0, 12)}-g1`
          : null,
        internalPort: 3000,
        healthCheckPath: '/',
      },
    });

    return { user, project, prepared, run, artifact, runtime, digest };
  }

  it('deploys verified build to RUNNING, injects ephemeral secrets safely, redacts runtime logs, and supports stop/start/remove without losing history', async () => {
    const f = await seedRuntimeFixture();
    const op = await prisma.runtimeOperation.create({
      data: {
        runtimeId: f.runtime.id,
        projectId: f.project.id,
        requestedByUserId: f.user.id,
        target: 'LOCAL',
        type: 'DEPLOY',
        status: 'IN_PROGRESS',
        idempotencyKey: 'op-deploy-1',
        correlationId: 'corr-1',
        preparedDeploymentId: f.prepared.id,
        deploymentRunId: f.run.id,
        artifactId: f.artifact.id,
        targetGeneration: 1,
      },
    });

    let capturedEnvVars: Record<string, string> = {};
    let deactivatedCount = 0;
    let stopCalledCount = 0;
    let startExistingCount = 0;
    let containerRunning = true;

    const mockProvider: RuntimeProvider & RoutingProvider = {
      checkHealth: async () => true,
      startRuntime: async (req) => {
        capturedEnvVars = { ...req.envVars };
        containerRunning = true;
        return {
          containerId: 'ctr-g1',
          containerName: `df-app-g${req.generation}`,
          networkName: 'df-net-test',
          imageId: f.artifact.localImageId!,
          imageRef: `${req.imageRepository}@${req.imageDigest}`,
        };
      },
      probeDirect: async () => ({
        healthy: true,
        httpStatus: 200,
        running: containerRunning,
        exitCode: 0,
        imageId: f.artifact.localImageId!,
        errorMessage: null,
      }),
      stopRuntime: async () => {
        stopCalledCount += 1;
        containerRunning = false;
      },
      startExistingRuntime: async (_pid, gen) => {
        startExistingCount += 1;
        containerRunning = true;
        return {
          containerId: 'ctr-g1',
          containerName: `df-app-g${gen}`,
          imageId: f.artifact.localImageId!,
          running: true,
        };
      },
      restartRuntime: async () => {
        containerRunning = true;
      },
      removeRuntime: async () => ({ removedContainers: ['df-app-g1'] }),
      inspectRuntime: async (_pid, gen) => ({
        exists: true,
        containerId: 'ctr-g1',
        containerName: `df-app-g${gen}`,
        running: containerRunning,
        status: containerRunning ? 'running' : 'exited',
        exitCode: containerRunning ? 0 : 0,
        restartCount: 0,
        imageId: f.artifact.localImageId!,
        startedAt: new Date().toISOString(),
      }),
      getLogs: async () => [
        {
          timestamp: new Date().toISOString(),
          stream: 'stdout',
          message: 'Server started with token super-secret-runtime-token-123 ready',
        },
      ],
      listManaged: async () => ({ containers: [], routeFiles: [] }),
      activateRoute: async (req) => ({
        activated: true,
        httpStatus: 200,
        routeHostname: req.routeHostname,
        containerName: `df-app-g${req.generation}`,
      }),
      deactivateRoute: async () => {
        deactivatedCount += 1;
      },
    };

    const orchestrator = new RuntimeOrchestrator({
      prisma,
      runtimeProvider: mockProvider,
      routingProvider: mockProvider,
      artifactRegistry: {
        checkHealth: async () => true,
        verifyManifestAndGetSize: async () => ({
          imageDigest: f.digest,
          configDigest: f.artifact.localImageId!,
          sizeBytes: 1024000,
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
      },
      config,
    });

    await orchestrator.deployBuildArtifactToLocalRuntime({
      runId: f.run.id,
      artifactId: f.artifact.id,
      claimToken: 'claim',
      buildAttemptNumber: 1,
    });

    expect(capturedEnvVars.RUNTIME_SECRET).toBe('super-secret-runtime-token-123');
    const rtAfterDeploy = await prisma.applicationRuntime.findUniqueOrThrow({
      where: { id: f.runtime.id },
    });
    expect(rtAfterDeploy.observedState).toBe('RUNNING');
    expect(rtAfterDeploy.healthStatus).toBe('HEALTHY');
    expect(rtAfterDeploy.activeGeneration).toBe(1);
    const runAfterDeploy = await prisma.deploymentRun.findUniqueOrThrow({
      where: { id: f.run.id },
    });
    expect(runAfterDeploy.status).toBe('RUNNING');
    const opAfterDeploy = await prisma.runtimeOperation.findUniqueOrThrow({
      where: { id: op.id },
    });
    expect(opAfterDeploy.status).toBe('SUCCEEDED');

    // Runtime log collection redacts injected secret values before PostgreSQL storage
    await orchestrator.collectRuntimeLogsTick();
    const persistedLogs = await prisma.runtimeLogEntry.findMany({
      where: { runtimeId: f.runtime.id },
    });
    expect(persistedLogs).toHaveLength(1);
    expect(persistedLogs[0].message).toContain('[redacted-secret]');
    expect(persistedLogs[0].message).not.toContain('super-secret-runtime-token-123');

    // STOP removes traffic first & stops container; desiredState remains STOPPED across reconciliation
    const stopOp = await prisma.runtimeOperation.create({
      data: {
        runtimeId: f.runtime.id,
        projectId: f.project.id,
        requestedByUserId: f.user.id,
        target: 'LOCAL',
        type: 'STOP',
        status: 'QUEUED',
        idempotencyKey: 'op-stop-1',
        correlationId: 'corr-stop',
      },
    });
    await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: stopOp.id,
      runtimeId: f.runtime.id,
      projectId: f.project.id,
      type: 'STOP',
    });
    expect(deactivatedCount).toBe(1);
    expect(stopCalledCount).toBe(1);

    // Even if container claims to be running externally, reconciliation keeps STOPPED desiredState enforced
    containerRunning = true;
    await orchestrator.reconcileRuntimesTick();
    expect(stopCalledCount).toBe(2);

    // START reuses existing container without rebuilding
    const startOp = await prisma.runtimeOperation.create({
      data: {
        runtimeId: f.runtime.id,
        projectId: f.project.id,
        requestedByUserId: f.user.id,
        target: 'LOCAL',
        type: 'START',
        status: 'QUEUED',
        idempotencyKey: 'op-start-1',
        correlationId: 'corr-start',
      },
    });
    await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: startOp.id,
      runtimeId: f.runtime.id,
      projectId: f.project.id,
      type: 'START',
    });
    expect(startExistingCount).toBe(1);
    expect(
      (await prisma.applicationRuntime.findUniqueOrThrow({ where: { id: f.runtime.id } }))
        .observedState,
    ).toBe('RUNNING');

    // REMOVE cleans runtime resources while preserving build artifact & run history
    const removeOp = await prisma.runtimeOperation.create({
      data: {
        runtimeId: f.runtime.id,
        projectId: f.project.id,
        requestedByUserId: f.user.id,
        target: 'LOCAL',
        type: 'REMOVE',
        status: 'QUEUED',
        idempotencyKey: 'op-rm-1',
        correlationId: 'corr-rm',
      },
    });
    await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: removeOp.id,
      runtimeId: f.runtime.id,
      projectId: f.project.id,
      type: 'REMOVE',
    });
    const rtAfterRemove = await prisma.applicationRuntime.findUniqueOrThrow({
      where: { id: f.runtime.id },
    });
    expect(rtAfterRemove.observedState).toBe('REMOVED');
    expect(await prisma.buildArtifact.count({ where: { projectId: f.project.id } })).toBe(1);
    expect(await prisma.deploymentRun.count({ where: { projectId: f.project.id } })).toBe(1);
  });

  it('preserves healthy prior runtime when a candidate redeploy fails health check', async () => {
    const f = await seedRuntimeFixture({ withExistingRunning: true });
    let removedKeepGen: number | null | undefined;

    const op = await prisma.runtimeOperation.create({
      data: {
        runtimeId: f.runtime.id,
        projectId: f.project.id,
        requestedByUserId: f.user.id,
        target: 'LOCAL',
        type: 'REDEPLOY',
        status: 'QUEUED',
        idempotencyKey: 'op-redeploy-fail-1',
        correlationId: 'corr-redeploy',
        preparedDeploymentId: f.prepared.id,
        deploymentRunId: f.run.id,
        artifactId: f.artifact.id,
        targetGeneration: 2,
      },
    });

    const failingCandidateProvider: RuntimeProvider & RoutingProvider = {
      checkHealth: async () => true,
      startRuntime: async (req) => ({
        containerId: 'ctr-g2',
        containerName: `df-app-g${req.generation}`,
        networkName: 'df-net-test',
        imageId: f.artifact.localImageId!,
        imageRef: `${req.imageRepository}@${req.imageDigest}`,
      }),
      probeDirect: async () => ({
        healthy: false,
        httpStatus: 500,
        running: true,
        exitCode: null,
        imageId: null,
        errorMessage: 'Candidate / returned HTTP 500',
      }),
      stopRuntime: async () => undefined,
      startExistingRuntime: async () => ({
        containerId: 'ctr-g1',
        containerName: 'df-app-g1',
        imageId: null,
        running: true,
      }),
      restartRuntime: async () => undefined,
      removeRuntime: async (_pid, opts) => {
        removedKeepGen = opts?.keepGeneration;
        return { removedContainers: ['df-app-g2'] };
      },
      inspectRuntime: async () => ({
        exists: true,
        containerId: 'ctr-g1',
        containerName: 'df-app-g1',
        running: true,
        status: 'running',
        exitCode: 0,
        restartCount: 0,
        imageId: f.artifact.localImageId!,
        startedAt: null,
      }),
      getLogs: async () => [],
      listManaged: async () => ({ containers: [], routeFiles: [] }),
      activateRoute: async () => {
        throw new Error('Must not activate unhealthy candidate route');
      },
      deactivateRoute: async () => {
        throw new Error('Must not deactivate existing healthy route when candidate fails');
      },
    };

    const orchestrator = new RuntimeOrchestrator({
      prisma,
      runtimeProvider: failingCandidateProvider,
      routingProvider: failingCandidateProvider,
      config,
    });

    const result = await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: op.id,
      runtimeId: f.runtime.id,
      projectId: f.project.id,
      type: 'REDEPLOY',
    });
    expect(result.outcome).toBe('failed');
    expect(removedKeepGen).toBe(1);

    const rt = await prisma.applicationRuntime.findUniqueOrThrow({ where: { id: f.runtime.id } });
    expect(rt.observedState).toBe('RUNNING');
    expect(rt.activeGeneration).toBe(1);
    expect(rt.lastErrorCode).toBe('REDEPLOY_CANDIDATE_FAILED');
  });

  it('recovers stalled IN_PROGRESS runtime operations and expired STARTING runs during reconciliation', async () => {
    const f = await seedRuntimeFixture({ withExistingRunning: true });
    let keepGenUsed: number | null | undefined;
    const pastLease = new Date(Date.now() - 60_000);

    await prisma.deploymentRun.update({
      where: { id: f.run.id },
      data: {
        status: 'STARTING',
        claimToken: 'crashed-worker',
        leaseExpiresAt: pastLease,
      },
    });

    const staleOp = await prisma.runtimeOperation.create({
      data: {
        runtimeId: f.runtime.id,
        projectId: f.project.id,
        requestedByUserId: f.user.id,
        target: 'LOCAL',
        type: 'REDEPLOY',
        status: 'IN_PROGRESS',
        phase: 'STARTING',
        claimToken: 'crashed-worker',
        leaseExpiresAt: pastLease,
        idempotencyKey: 'op-stale-crash-1',
        correlationId: 'corr-stale',
        deploymentRunId: f.run.id,
        artifactId: f.artifact.id,
        targetGeneration: 2,
      },
    });

    const mockProvider: RuntimeProvider & RoutingProvider = {
      checkHealth: async () => true,
      startRuntime: async () => {
        throw new Error('Should not start');
      },
      probeDirect: async () => ({
        healthy: true,
        httpStatus: 200,
        running: true,
        exitCode: 0,
        imageId: f.artifact.localImageId!,
        errorMessage: null,
      }),
      stopRuntime: async () => undefined,
      startExistingRuntime: async () => ({
        containerId: 'ctr-g1',
        containerName: 'df-app-g1',
        imageId: null,
        running: true,
      }),
      restartRuntime: async () => undefined,
      removeRuntime: async (_pid, opts) => {
        keepGenUsed = opts?.keepGeneration;
        return { removedContainers: ['df-app-g2'] };
      },
      inspectRuntime: async () => ({
        exists: true,
        containerId: 'ctr-g1',
        containerName: 'df-app-g1',
        running: true,
        status: 'running',
        exitCode: 0,
        restartCount: 0,
        imageId: f.artifact.localImageId!,
        startedAt: null,
      }),
      getLogs: async () => [],
      listManaged: async () => ({ containers: [], routeFiles: [] }),
      activateRoute: async (req) => ({
        activated: true,
        httpStatus: 200,
        routeHostname: req.routeHostname,
        containerName: `df-app-g${req.generation}`,
      }),
      deactivateRoute: async () => undefined,
    };

    const orchestrator = new RuntimeOrchestrator({
      prisma,
      runtimeProvider: mockProvider,
      routingProvider: mockProvider,
      config,
    });

    await orchestrator.reconcileRuntimesTick();

    const recoveredRun = await prisma.deploymentRun.findUniqueOrThrow({ where: { id: f.run.id } });
    expect(recoveredRun.status).toBe('FAILED');
    expect(recoveredRun.failureCode).toBe('RUNTIME_LEASE_EXPIRED');

    const recoveredOp = await prisma.runtimeOperation.findUniqueOrThrow({
      where: { id: staleOp.id },
    });
    expect(recoveredOp.status).toBe('FAILED');
    expect(keepGenUsed).toBeUndefined();

    const rt = await prisma.applicationRuntime.findUniqueOrThrow({ where: { id: f.runtime.id } });
    expect(rt.observedState).toBe('RUNNING');
    expect(rt.activeGeneration).toBe(1);
  });
});
