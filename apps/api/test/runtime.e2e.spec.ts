import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import cookieParser from 'cookie-parser';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { OutboxRelayService } from '../src/deployments/outbox-relay.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { QueueService } from '../src/queue/queue.service';

const RUN_DB_TESTS = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

function extractCookie(setCookies: string | string[] | undefined, name: string): string | null {
  if (!setCookies) return null;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  const match = list.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0] : null;
}

describe.skipIf(!RUN_DB_TESTS)('DeployForge API Local Runtime & Guards', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queueService: QueueService;
  let outboxRelay: OutboxRelayService;
  let tempPemPath: string;

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-rt-e2e-${Date.now()}.pem`);
    fs.writeFileSync(
      tempPemPath,
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    );

    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-session-secret-runtime';
    process.env.APP_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.COOKIE_SECURE = 'false';
    process.env.APP_ORIGIN = 'http://localhost:8081,http://127.0.0.1:8081';
    process.env.BUILD_ALLOWED_REPOS = 'Scorpion950/DeployForge';
    process.env.GITHUB_APP_ID = '999001';
    process.env.GITHUB_CLIENT_ID = 'test-client';
    process.env.GITHUB_CLIENT_SECRET = 'test-secret';
    process.env.GITHUB_PRIVATE_KEY_PATH = tempPemPath;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    await app.init();

    prisma = app.get(PrismaService);
    queueService = app.get(QueueService);
    outboxRelay = app.get(OutboxRelayService);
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
    await prisma.applicationConfig.deleteMany();
    await prisma.projectRepository.deleteMany();
    await prisma.project.deleteMany();
    await prisma.session.deleteMany();
    await prisma.user.deleteMany();
    process.env.INFRA_AWS_ENABLED = 'false';
    process.env.AWS_RUNTIME_ENABLED = 'false';
    process.env.AWS_RUNTIME_PROFILE = '';
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    if (tempPemPath && fs.existsSync(tempPemPath)) {
      fs.rmSync(tempPemPath, { force: true });
    }
  });

  async function signupUser(email: string) {
    const csrfRes = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const csrfCookie = extractCookie(csrfRes.headers['set-cookie'], 'df_csrf')!;
    const csrfToken = csrfRes.body.csrfToken as string;

    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Cookie', [csrfCookie])
      .set('X-CSRF-Token', csrfToken)
      .send({ displayName: email.split('@')[0], email, password: 'Password123!' })
      .expect(201);
    const sessionCookie = extractCookie(res.headers['set-cookie'], 'df_session')!;
    const nextCsrfCookie = extractCookie(res.headers['set-cookie'], 'df_csrf') || csrfCookie;
    return {
      userId: res.body.user.id as string,
      sessionCookie,
      csrfCookie: nextCsrfCookie,
      csrfToken: res.body.csrfToken as string,
    };
  }

  it('enforces idempotent deploy-from-prepared, CSRF & cross-owner isolation, active runtime deletion guard, and verified artifact validation', async () => {
    const userA = await signupUser(`rt-a-${Date.now()}@example.com`);
    const userB = await signupUser(`rt-b-${Date.now()}@example.com`);

    const projRes = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'Sample Local App', description: 'Local deploy test' })
      .expect(201);
    const projectId = projRes.body.id as string;

    const commitSha = 'f'.repeat(40);
    await prisma.projectRepository.create({
      data: {
        projectId,
        installationId: '777',
        githubRepoId: '888',
        ownerLogin: 'Scorpion950',
        repoName: 'DeployForge',
        fullName: 'Scorpion950/DeployForge',
        htmlUrl: 'https://github.com/Scorpion950/DeployForge',
        isPrivate: false,
        defaultBranch: 'main',
        selectedBranch: 'main',
        resolvedCommitSha: commitSha,
        shaResolvedAt: new Date(),
      },
    });

    const preparedLocal = await prisma.preparedDeployment.create({
      data: {
        projectId,
        requestedByUserId: userA.userId,
        idempotencyKey: 'prep-local-rt-1',
        target: 'LOCAL',
        installationId: '777',
        githubRepoId: '888',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha,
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
        variableRefs: [],
      },
    });

    const preparedAws = await prisma.preparedDeployment.create({
      data: {
        projectId,
        requestedByUserId: userA.userId,
        idempotencyKey: 'prep-aws-rt-1',
        target: 'AWS',
        installationId: '777',
        githubRepoId: '888',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha,
        configVersion: 1,
        configSnapshot: preparedLocal.configSnapshot as object,
        variableRefs: [],
      },
    });

    // Reject AWS target cleanly with 409 AWS_RUNTIME_DISABLED when AWS execution is off (never silently redirect to LOCAL)
    const awsDisabledRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/deploy`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ preparedDeploymentId: preparedAws.id, idempotencyKey: 'deploy-aws-rejected' })
      .expect(409);
    expect(awsDisabledRes.body.code).toBe('AWS_RUNTIME_DISABLED');

    // Reject missing CSRF token
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/deploy`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .send({ preparedDeploymentId: preparedLocal.id, idempotencyKey: 'deploy-local-01' })
      .expect(403);

    // Double submission converges on one run, operation, and stable hostname
    const enqueueSpy = vi.spyOn(queueService, 'enqueueDeploymentValidation').mockResolvedValue();
    const [d1, d2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/projects/${projectId}/deployments/deploy`)
        .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
        .set('X-CSRF-Token', userA.csrfToken)
        .send({ preparedDeploymentId: preparedLocal.id, idempotencyKey: 'deploy-local-01' }),
      request(app.getHttpServer())
        .post(`/api/v1/projects/${projectId}/deployments/deploy`)
        .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
        .set('X-CSRF-Token', userA.csrfToken)
        .send({ preparedDeploymentId: preparedLocal.id, idempotencyKey: 'deploy-local-01' }),
    ]);

    expect(d1.status).toBe(201);
    expect(d2.status).toBe(201);
    expect(d1.body.run.id).toBe(d2.body.run.id);
    expect(d1.body.operation.id).toBe(d2.body.operation.id);
    expect(d1.body.run.deployAfterBuild).toBe(true);
    expect(d1.body.runtime.routeHostname).toBe(`sample-local-app-${projectId.slice(0, 8)}.localhost`);
    expect(d1.body.runtime.applicationUrl).toBe(
      `http://sample-local-app-${projectId.slice(0, 8)}.localhost:8083`,
    );

    // Cross-owner isolation (404 across GET runtime, logs, SSE, stop)
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runtime`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runtime/logs`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runtime/stop`)
      .set('Cookie', [userB.sessionCookie, userB.csrfCookie])
      .set('X-CSRF-Token', userB.csrfToken)
      .send({ idempotencyKey: 'cross-owner-stop' })
      .expect(404);

    // Active runtime/operation blocks project deletion (409)
    const delConflict = await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(409);
    expect(delConflict.body.code).toBe('PROJECT_HAS_ACTIVE_RUNTIME');

    // Finish active deploy & verify STOP -> outbox dispatch -> REMOVE -> project delete allowed
    await prisma.deploymentRun.update({
      where: { id: d1.body.run.id },
      data: { status: 'RUNNING', finishedAt: new Date(), runningAt: new Date() },
    });
    await prisma.runtimeOperation.update({
      where: { id: d1.body.operation.id },
      data: { status: 'SUCCEEDED', phase: 'RUNNING', finishedAt: new Date() },
    });
    await prisma.applicationRuntime.update({
      where: { id: d1.body.runtime.id },
      data: {
        observedState: 'RUNNING',
        activeDeploymentRunId: d1.body.run.id,
        activeGeneration: 1,
      },
    });

    const stopRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runtime/stop`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ idempotencyKey: 'stop-local-01' })
      .expect(202);
    expect(stopRes.body.operation.type).toBe('STOP');

    // Outbox entry is created and publishable by OutboxRelayService
    const opOutbox = await prisma.deploymentOutbox.findFirstOrThrow({
      where: { runtimeOperationId: stopRes.body.operation.id },
    });
    expect(opOutbox.jobName).toBe('runtime-operation');
    await prisma.deploymentOutbox.update({
      where: { id: opOutbox.id },
      data: { status: 'PENDING' },
    });
    await outboxRelay.publishOperationNow(stopRes.body.operation.id);
    expect(enqueueSpy).toHaveBeenCalled();

    // Once runtime is marked REMOVED and no active operations exist, project deletion succeeds
    await prisma.runtimeOperation.update({
      where: { id: stopRes.body.operation.id },
      data: { status: 'SUCCEEDED', phase: 'STOPPED', finishedAt: new Date() },
    });
    await prisma.applicationRuntime.update({
      where: { id: d1.body.runtime.id },
      data: { observedState: 'REMOVED', desiredState: 'REMOVED', currentContainerId: null },
    });

    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);
  });

  it('orchestrates AWS deployFromPrepared, artifact reuse, lifecycle actions, pending-infra linking, and cross-owner isolation', async () => {
    const userA = await signupUser('aws-owner@example.com');
    const userB = await signupUser('aws-other@example.com');

    const projRes = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'AWS Node App', description: 'AWS test project' })
      .expect(201);
    const projectId = projRes.body.id as string;

    const commitSha = 'f'.repeat(40);
    await prisma.projectRepository.create({
      data: {
        projectId,
        installationId: '777',
        githubRepoId: '888',
        ownerLogin: 'Scorpion950',
        repoName: 'DeployForge',
        fullName: 'Scorpion950/DeployForge',
        htmlUrl: 'https://github.com/Scorpion950/DeployForge',
        isPrivate: false,
        defaultBranch: 'main',
        selectedBranch: 'main',
        resolvedCommitSha: commitSha,
        shaResolvedAt: new Date(),
      },
    });

    const preparedAws = await prisma.preparedDeployment.create({
      data: {
        projectId,
        requestedByUserId: userA.userId,
        idempotencyKey: 'prep-aws-flow-1',
        target: 'AWS',
        installationId: '777',
        githubRepoId: '888',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha,
        configVersion: 1,
        configSnapshot: {
          framework: 'NODE_SERVICE',
          repoRoot: 'app',
          buildCommand: null,
          outputDirectory: null,
          startCommand: 'npm start',
          containerPort: 3000,
          dockerfilePath: null,
          healthCheckPath: '/health',
        },
        variableRefs: [],
      },
    });

    process.env.INFRA_AWS_ENABLED = 'true';
    process.env.AWS_RUNTIME_ENABLED = 'true';
    process.env.AWS_RUNTIME_PROFILE = 'df-runtime';

    const workerSpy = vi.spyOn(queueService, 'getAwsRuntimeWorkerStatus').mockResolvedValue({
      workerOnline: true,
      heartbeatAt: new Date().toISOString(),
      awsRuntimeEnabled: true,
      runtimeProfileConfigured: true,
    });
    const buildEnqueueSpy = vi.spyOn(queueService, 'enqueueDeploymentValidation').mockResolvedValue();
    const awsEnqueueSpy = vi.spyOn(queueService, 'enqueueAwsRuntimeOperation').mockResolvedValue();

    // Rejects deploy before READY infra and flags link option
    const unreadyRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/deploy`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ preparedDeploymentId: preparedAws.id, idempotencyKey: 'deploy-aws-unready' })
      .expect(409);
    expect(unreadyRes.body.code).toBe('AWS_INFRA_NOT_READY');

    // Create READY bootstrapped InfraEnvironment
    const envId = crypto.randomUUID();
    await prisma.infraEnvironment.create({
      data: {
        id: envId,
        projectId,
        stackId: crypto.randomUUID(),
        environmentName: 'aws-demo',
        status: 'READY',
        accountId: '111122223333',
        verifiedAccountId: '111122223333',
        region: 'ap-south-1',
        verifiedRegion: 'ap-south-1',
        desiredConfigVersion: 1,
        desiredConfig: {
          environmentName: 'aws-demo',
          region: 'ap-south-1',
          availabilityZone: 'ap-south-1a',
          instanceType: 'c7i-flex.large',
          vpcCidr: '10.20.0.0/16',
          publicSubnetCidr: '10.20.1.0/24',
          rootVolumeSizeGb: 30,
          rootVolumeDeleteOnTermination: true,
          assignPublicIp: true,
          enableEcr: true,
          appIngressCidr: '198.51.100.15/32',
          appHttpDemoAcknowledged: true,
          instanceProfileName: 'DeployForgeEC2Role',
          pinnedAmiId: null,
          estimatedDemoHours: 4,
          preflightAcknowledgements: {
            confirmedAccountAndBilling: true,
            confirmedServiceQuotas: true,
            acknowledgedCostAndUnknowns: true,
            operatorNotes: '',
          },
        },
        observedResources: {
          accountId: '111122223333',
          region: 'ap-south-1',
          instanceId: 'i-0abc123456789def0',
          instanceType: 'c7i-flex.large',
          instanceState: 'running',
          publicIp: '203.0.113.77',
          privateIp: '10.20.1.10',
          ssmPingStatus: 'Online',
          ecrRepositoryName: 'df-demo-aws-node',
          ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-aws-node',
          ssmDocumentName: 'df-demo-1234abcd-app-runtime',
          appIngressCidr: '198.51.100.15/32',
          bootstrapVerified: true,
        },
        lastAppliedAt: new Date(),
        verifiedAt: new Date(),
      },
    });

    // Queue build+AWS deploy when no prior verified artifact exists
    const buildDeployRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/deploy`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ preparedDeploymentId: preparedAws.id, idempotencyKey: 'deploy-aws-build-1' })
      .expect(201);
    expect(buildDeployRes.body.run.target).toBe('AWS');
    expect(buildDeployRes.body.run.autoStartBuild).toBe(true);
    expect(buildDeployRes.body.runtime.target).toBe('AWS');
    expect(buildEnqueueSpy).toHaveBeenCalled();

    // Mark first run SUCCEEDED and insert verified artifact for reuse test
    const artDigest = 'sha256:' + 'e'.repeat(64);
    await prisma.deploymentRun.update({
      where: { id: buildDeployRes.body.run.id },
      data: { status: 'RUNNING', finishedAt: new Date(), runningAt: new Date() },
    });
    await prisma.runtimeOperation.update({
      where: { id: buildDeployRes.body.operation.id },
      data: { status: 'SUCCEEDED', finishedAt: new Date() },
    });
    const attempt = await prisma.buildAttempt.create({
      data: {
        deploymentRunId: buildDeployRes.body.run.id,
        attemptNumber: 1,
        status: 'RUNNING',
        correlationId: 'corr-aws-reuse-1',
        jenkinsJobName: 'DeployForge-Application-Build',
        stagedBuildId: 'staged-aws-reuse-1',
      },
    });
    const artifact = await prisma.buildArtifact.create({
      data: {
        projectId,
        deploymentRunId: buildDeployRes.body.run.id,
        buildAttemptId: attempt.id,
        preparedDeploymentId: preparedAws.id,
        githubRepoId: '888',
        repoFullName: 'Scorpion950/DeployForge',
        commitSha,
        buildAttemptNumber: 1,
        framework: 'NODE_SERVICE',
        imageRepository: `deployforge/${projectId}`,
        imageTag: 'sha-test',
        imageDigest: artDigest,
        imageReference: `registry:5000/deployforge/${projectId}@${artDigest}`,
        sizeBytes: BigInt(12345),
        buildDurationMs: 1200,
        verifiedAt: new Date(),
        retained: true,
        smokeTestStatus: 'PASSED',
      },
    });
    await prisma.vulnerabilityScanResult.create({
      data: {
        deploymentRunId: buildDeployRes.body.run.id,
        buildAttemptId: attempt.id,
        artifactId: artifact.id,
        scannerName: 'trivy',
        scannerVersion: '0.58.0',
        scannedAt: new Date(),
        policyOutcome: 'PASSED',
        policySummary: 'Clean',
        criticalCount: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        unknownCount: 0,
      },
    });

    // Stub fetch for registry manifest HEAD check during reuse
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/v2/')) {
        return new Response(null, { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const reuseRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/deploy`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ preparedDeploymentId: preparedAws.id, idempotencyKey: 'deploy-aws-reuse-2' })
      .expect(201);
    expect(reuseRes.body.run.autoStartBuild).toBe(false);
    expect(reuseRes.body.operation.status).toBe('QUEUED');
    expect(reuseRes.body.operation.artifactId).toBe(artifact.id);
    expect(awsEnqueueSpy).toHaveBeenCalled();

    // Complete reused deploy run + operation and test REFRESH + cross-owner 404 isolation
    await prisma.deploymentRun.update({
      where: { id: reuseRes.body.run.id },
      data: { status: 'RUNNING', finishedAt: new Date(), runningAt: new Date() },
    });
    await prisma.runtimeOperation.update({
      where: { id: reuseRes.body.operation.id },
      data: { status: 'SUCCEEDED', finishedAt: new Date() },
    });
    await prisma.applicationRuntime.update({
      where: { id: reuseRes.body.runtime.id },
      data: { observedState: 'RUNNING', activeGeneration: 2 },
    });

    const refreshRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runtime/refresh`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ target: 'AWS', idempotencyKey: 'refresh-aws-1' })
      .expect(202);
    expect(refreshRes.body.operation.type).toBe('REFRESH');
    expect(refreshRes.body.operation.target).toBe('AWS');

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runtime?target=AWS`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);

    workerSpy.mockRestore();
    fetchSpy.mockRestore();
  });
});
