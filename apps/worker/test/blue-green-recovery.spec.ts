import * as crypto from 'node:crypto';
import { PrismaClient } from '@deployforge/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerConfig } from '../src/config';
import { RuntimeOrchestrator } from '../src/runtime-orchestrator';
import type { RoutingProvider, RuntimeProvider } from '../src/runtime-provider';

const RUN_DB_TESTS = Boolean(process.env.DATABASE_URL);

describe.skipIf(!RUN_DB_TESTS)('Worker blue-green stabilization, auto-recovery & generation fencing', () => {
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
      runtimeStabilizeProbes: 2,
      runtimeStabilizeIntervalMs: 100,
      maxSourceBytes: 1024 * 1024,
      maxImageBytes: 100 * 1024 * 1024,
      trivyFailOnCritical: true,
      trivyMaxHigh: -1,
    };
  });

  beforeEach(async () => {
    await prisma.deploymentRelease.deleteMany();
    await prisma.projectAutomationRule.deleteMany();
    await prisma.runtimeOperation.deleteMany();
    await prisma.applicationRuntime.deleteMany();
    await prisma.buildArtifact.deleteMany();
    await prisma.deploymentRun.deleteMany();
    await prisma.preparedDeployment.deleteMany();
    await prisma.project.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seedPriorRunningA() {
    const user = await prisma.user.create({
      data: {
        email: `worker-bg-${Date.now()}@deployforge.test`,
        displayName: 'Worker Tester',
        passwordHash: 'hash',
      },
    });
    const project = await prisma.project.create({
      data: {
        ownerId: user.id,
        name: `bg-worker-${Date.now()}`,
        slug: `bg-worker-${Date.now()}`,
      },
    });
    const prepA = await prisma.preparedDeployment.create({
      data: {
        projectId: project.id,
        requestedByUserId: user.id,
        idempotencyKey: 'prep-a',
        target: 'LOCAL',
        githubRepoId: '1',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: '1111111111111111111111111111111111111111',
        configVersion: 1,
        configSnapshot: {
          framework: 'NODE_SERVICE',
          repoRoot: '.',
          startCommand: 'node server.js',
          containerPort: 8080,
          healthCheckPath: '/health',
        },
        variableRefs: [],
      },
    });
    const runA = await prisma.deploymentRun.create({
      data: {
        projectId: project.id,
        preparedDeploymentId: prepA.id,
        requestedByUserId: user.id,
        idempotencyKey: 'run-a',
        target: 'LOCAL',
        status: 'RUNNING',
        githubRepoId: '1',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: prepA.commitSha,
        configVersion: 1,
        configSnapshot: prepA.configSnapshot as object,
        variableRefs: [],
      },
    });
    const digestA = `sha256:${'a'.repeat(64)}`;
    const artA = await prisma.buildArtifact.create({
      data: {
        projectId: project.id,
        deploymentRunId: runA.id,
        preparedDeploymentId: prepA.id,
        githubRepoId: '1',
        repoFullName: 'Scorpion950/DeployForge',
        commitSha: prepA.commitSha,
        buildAttemptNumber: 1,
        framework: 'NODE_SERVICE',
        imageRepository: `df-${project.id}`,
        imageTag: 'v1',
        imageReference: `localhost:5050/df-${project.id}@${digestA}`,
        imageDigest: digestA,
        sizeBytes: BigInt(1000),
        buildDurationMs: 500,
        smokeTestStatus: 'PASSED',
        verifiedAt: new Date(),
        retained: true,
        scanResults: {
          create: {
            deploymentRunId: runA.id,
            scannerVersion: '0.50.0',
            scannedAt: new Date(),
            policyOutcome: 'PASSED',
            policySummary: '0 critical, 0 high findings',
          },
        },
      },
    });

    const releaseId = crypto.randomUUID();
    const containerA = `df-app-${project.id.replace(/-/g, '').slice(0, 12)}-g1`;
    const runtime = await prisma.applicationRuntime.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        routeHostname: `rt-${project.id.slice(0, 8)}.localhost`,
        applicationUrl: `http://rt-${project.id.slice(0, 8)}.localhost:8083`,
        desiredState: 'RUNNING',
        observedState: 'RUNNING',
        activeGeneration: 1,
        nextGeneration: 2,
        activeSlot: 'BLUE',
        servingReleaseId: releaseId,
        routeGeneration: 1,
        activeArtifactId: artA.id,
        activePreparedDeploymentId: prepA.id,
        activeDeploymentRunId: runA.id,
        activeCommitSha: prepA.commitSha,
        currentContainerName: containerA,
        internalPort: 8080,
        healthCheckPath: '/health',
      },
    });
    const relA = await prisma.deploymentRelease.create({
      data: {
        id: releaseId,
        projectId: project.id,
        target: 'LOCAL',
        source: 'MANUAL',
        status: 'ACTIVE',
        rollbackEligibility: 'ELIGIBLE',
        slot: 'BLUE',
        generation: 1,
        releaseMarker: `df-rel-${project.id.slice(0, 8)}-g1`,
        preparedDeploymentId: prepA.id,
        deploymentRunId: runA.id,
        artifactId: artA.id,
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: prepA.commitSha,
        framework: 'NODE_SERVICE',
        configVersion: 1,
        configSnapshot: prepA.configSnapshot as object,
        variableRefs: [],
        imageRepository: artA.imageRepository,
        imageDigest: digestA,
        imageReference: artA.imageReference,
        containerName: containerA,
        internalPort: 8080,
        healthCheckPath: '/health',
      },
    });

    const prepB = await prisma.preparedDeployment.create({
      data: {
        projectId: project.id,
        requestedByUserId: user.id,
        idempotencyKey: 'prep-b',
        target: 'LOCAL',
        githubRepoId: '1',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: '2222222222222222222222222222222222222222',
        configVersion: 1,
        configSnapshot: prepA.configSnapshot as object,
        variableRefs: [],
      },
    });
    const runB = await prisma.deploymentRun.create({
      data: {
        projectId: project.id,
        preparedDeploymentId: prepB.id,
        requestedByUserId: user.id,
        idempotencyKey: 'run-b',
        target: 'LOCAL',
        status: 'STARTING',
        githubRepoId: '1',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: prepB.commitSha,
        configVersion: 1,
        configSnapshot: prepA.configSnapshot as object,
        variableRefs: [],
      },
    });
    const digestB = `sha256:${'b'.repeat(64)}`;
    const artB = await prisma.buildArtifact.create({
      data: {
        projectId: project.id,
        deploymentRunId: runB.id,
        preparedDeploymentId: prepB.id,
        githubRepoId: '1',
        repoFullName: 'Scorpion950/DeployForge',
        commitSha: prepB.commitSha,
        buildAttemptNumber: 1,
        framework: 'NODE_SERVICE',
        imageRepository: `df-${project.id}`,
        imageTag: 'v2',
        imageReference: `localhost:5050/df-${project.id}@${digestB}`,
        imageDigest: digestB,
        sizeBytes: BigInt(1000),
        buildDurationMs: 500,
        smokeTestStatus: 'PASSED',
        verifiedAt: new Date(),
        retained: true,
        scanResults: {
          create: {
            deploymentRunId: runB.id,
            scannerVersion: '0.50.0',
            scannedAt: new Date(),
            policyOutcome: 'PASSED',
            policySummary: '0 critical, 0 high findings',
          },
        },
      },
    });

    await prisma.projectAutomationRule.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        enabled: true,
        branch: 'main',
        repoFullName: 'Scorpion950/DeployForge',
        githubRepoId: '1',
        installationId: '77001',
        approvedConfigVersion: 1,
      },
    });

    const opB = await prisma.runtimeOperation.create({
      data: {
        runtimeId: runtime.id,
        projectId: project.id,
        requestedByUserId: user.id,
        target: 'LOCAL',
        type: 'DEPLOY',
        status: 'QUEUED',
        idempotencyKey: 'op-b',
        correlationId: crypto.randomUUID(),
        preparedDeploymentId: prepB.id,
        deploymentRunId: runB.id,
        artifactId: artB.id,
        targetGeneration: 2,
        expectedGeneration: 1,
      },
    });

    return { project, runtime, relA, containerA, opB, runB };
  }

  it('automatically restores prior healthy release A on a new generation g3 when candidate B fails post-switch stabilization, and rejects stale replays', async () => {
    const { project, runtime, relA, containerA, opB, runB } = await seedPriorRunningA();
    const activateCalls: Array<{ generation: number; upstreamGeneration?: number; containerName?: string; releaseMarker?: string }> = [];
    const restartCalls: Array<{ generation: number; containerName?: string | null }> = [];

    const provider: RuntimeProvider & RoutingProvider = {
      checkHealth: async () => true,
      startRuntime: async (req) => ({
        containerId: `cid-g${req.generation}`,
        containerName: `df-app-${project.id.replace(/-/g, '').slice(0, 12)}-g${req.generation}`,
        networkName: `df-net-${project.id.slice(0, 12)}`,
        imageId: null,
        imageRef: req.imageRepository,
      }),
      probeDirect: async () => ({
        healthy: true,
        httpStatus: 200,
        running: true,
        exitCode: 0,
        imageId: null,
        errorMessage: null,
      }),
      stopRuntime: async () => undefined,
      startExistingRuntime: async (_pid, g) => ({
        containerId: `cid-g${g}`,
        containerName: containerA,
        imageId: null,
        running: true,
      }),
      restartRuntime: async (_pid, g, _t, cname) => {
        restartCalls.push({ generation: g, containerName: cname ?? null });
      },
      removeRuntime: async () => ({ removedContainers: [] }),
      inspectRuntime: async (_pid, g, cname) => ({
        exists: true,
        containerId: `cid-g${g}`,
        containerName: cname || containerA,
        running: true,
        status: 'running',
        exitCode: 0,
        restartCount: 0,
        imageId: null,
        startedAt: new Date().toISOString(),
      }),
      getLogs: async () => [],
      listManaged: async () => ({ containers: [], routeFiles: [] }),
      activateRoute: async (req) => {
        activateCalls.push({
          generation: req.generation,
          upstreamGeneration: req.upstreamGeneration,
          containerName: req.containerName,
          releaseMarker: req.releaseMarker,
        });
        return {
          activated: true,
          httpStatus: 200,
          releaseMarker: req.releaseMarker,
          slot: req.slot,
          routeHostname: req.routeHostname,
          containerName: containerA,
        };
      },
      probeRouted: async (req) => {
        // B fails immediately after switch; recovery g3 back to A succeeds!
        if (req.expectedReleaseMarker?.endsWith('-g2')) {
          return {
            ok: false,
            httpStatus: 502,
            observedMarker: req.expectedReleaseMarker,
            managedBy: 'local-nginx',
            errorMessage: 'Routed check returned HTTP 502 during stabilization.',
          };
        }
        return {
          ok: true,
          httpStatus: 200,
          observedMarker: req.expectedReleaseMarker ?? null,
          managedBy: 'local-nginx',
          errorMessage: null,
        };
      },
      inspectRoute: async () => ({
        exists: true,
        generation: 1,
        slot: 'BLUE',
        releaseMarker: relA.releaseMarker,
        routeHostname: runtime.routeHostname,
      }),
      deactivateRoute: async () => undefined,
    };

    const orchestrator = new RuntimeOrchestrator({
      prisma,
      runtimeProvider: provider,
      routingProvider: provider,
      config,
    });

    await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: opB.id,
      runtimeId: runtime.id,
      projectId: project.id,
      type: 'DEPLOY',
    });

    // B attempted g2 switch, failed stabilization, and automatically restored A on NEW generation g3!
    expect(activateCalls).toHaveLength(2);
    expect(activateCalls[0]!.generation).toBe(2);
    expect(activateCalls[1]!.generation).toBe(3);
    expect(activateCalls[1]!.upstreamGeneration).toBe(1);

    const updatedRt = await prisma.applicationRuntime.findUniqueOrThrow({ where: { id: runtime.id } });
    expect(updatedRt.observedState).toBe('RUNNING');
    expect(updatedRt.activeGeneration).toBe(3);
    expect(updatedRt.lastAttemptOutcome).toBe('AUTO_RECOVERED');

    const failedRun = await prisma.deploymentRun.findUniqueOrThrow({ where: { id: runB.id } });
    expect(failedRun.status).toBe('FAILED');
    expect(failedRun.failureCode).toBe('POST_SWITCH_STABILIZATION_FAILED');

    const releases = await prisma.deploymentRelease.findMany({
      where: { projectId: project.id },
      orderBy: { generation: 'asc' },
    });
    expect(releases.map((r) => [r.generation, r.status, r.source])).toEqual([
      [1, 'ROLLED_BACK', 'MANUAL'],
      [2, 'FAILED_AFTER_SWITCH', 'MANUAL'],
      [3, 'ACTIVE', 'AUTO_RECOVERY'],
    ]);

    // Automation rule was paused automatically
    const rule = await prisma.projectAutomationRule.findUniqueOrThrow({
      where: { projectId_target: { projectId: project.id, target: 'LOCAL' } },
    });
    expect(rule.paused).toBe(true);

    // Replaying the already-terminal opB cannot switch twice
    const replay = await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: opB.id,
      runtimeId: runtime.id,
      projectId: project.id,
      type: 'DEPLOY',
    });
    expect(replay.outcome).toBe('ignored_terminal');
    expect(activateCalls).toHaveLength(2);

    // Recovery recorded AuditLog & deduplicated UserNotification
    const recoveryAudits = await prisma.auditLog.findMany({
      where: { projectId: project.id, action: 'AUTO_RECOVERY_TRIGGERED' },
    });
    expect(recoveryAudits).toHaveLength(1);
    const recoveryNotifs = await prisma.userNotification.findMany({
      where: { projectId: project.id, category: 'ROLLBACK_RESTORED' },
    });
    expect(recoveryNotifs).toHaveLength(1);

    // Restarting after auto-recovery (activeGeneration=3, container=containerA...-g1) preserves containerA & upstreamGeneration=1
    const opRestart = await prisma.runtimeOperation.create({
      data: {
        runtime: { connect: { id: runtime.id } },
        project: { connect: { id: project.id } },
        requestedBy: { connect: { id: opB.requestedByUserId } },
        target: 'LOCAL',
        type: 'RESTART',
        status: 'QUEUED',
        idempotencyKey: 'restart-after-recover',
        correlationId: crypto.randomUUID(),
        targetGeneration: 3,
      },
    });
    const restarted = await orchestrator.processRuntimeOperationJob({
      kind: 'RUNTIME_OPERATION',
      runtimeOperationId: opRestart.id,
      runtimeId: runtime.id,
      projectId: project.id,
      type: 'RESTART',
    });
    expect(restarted.outcome).toBe('restarted');
    expect(restartCalls).toEqual([{ generation: 3, containerName: containerA }]);
    expect(activateCalls[2]).toMatchObject({
      generation: 3,
      upstreamGeneration: 1,
      containerName: containerA,
    });
  });
});
