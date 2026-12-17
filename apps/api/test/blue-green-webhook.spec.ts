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

function signGitHubPayload(secret: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

function extractCookie(setCookies: string | string[] | undefined, name: string): string | null {
  if (!setCookies) return null;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  const match = list.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0] : null;
}

describe.skipIf(!RUN_DB_TESTS)('Blue-green rollback authorization & signed GitHub push webhooks', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queueService: QueueService;
  let outboxRelay: OutboxRelayService;
  let tempPemPath: string;
  const webhookSecret = 'df-test-webhook-hmac-secret-9988';

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-bg-api-${Date.now()}.pem`);
    fs.writeFileSync(
      tempPemPath,
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    );

    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-session-secret-bluegreen';
    process.env.APP_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.COOKIE_SECURE = 'false';
    process.env.APP_ORIGIN = 'http://localhost:8081,http://127.0.0.1:8081';
    process.env.BUILD_ALLOWED_REPOS = 'Scorpion950/DeployForge';
    process.env.GITHUB_APP_ID = '999001';
    process.env.GITHUB_CLIENT_ID = 'test-client';
    process.env.GITHUB_CLIENT_SECRET = 'test-secret';
    process.env.GITHUB_WEBHOOK_SECRET = webhookSecret;
    process.env.GITHUB_PRIVATE_KEY_PATH = tempPemPath;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    await app.init();

    prisma = app.get(PrismaService);
    queueService = app.get(QueueService);
    outboxRelay = app.get(OutboxRelayService);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.deploymentOutbox.deleteMany();
    await prisma.webhookDeploymentIntent.deleteMany();
    await prisma.gitHubWebhookDelivery.deleteMany();
    await prisma.projectAutomationRule.deleteMany();
    await prisma.deploymentRelease.deleteMany();
    await prisma.runtimeOperation.deleteMany();
    await prisma.applicationRuntime.deleteMany();
    await prisma.buildArtifact.deleteMany();
    await prisma.deploymentRun.deleteMany();
    await prisma.preparedDeployment.deleteMany();
    await prisma.applicationConfig.deleteMany();
    await prisma.projectRepository.deleteMany();
    await prisma.project.deleteMany();
    await prisma.session.deleteMany();
    await prisma.user.deleteMany();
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
      .send({
        email,
        displayName: 'Test Developer',
        password: 'StrongPassword#2026',
      })
      .expect(201);
    const sessionCookie = extractCookie(res.headers['set-cookie'], 'df_session')!;
    const nextCsrfCookie = extractCookie(res.headers['set-cookie'], 'df_csrf') || csrfCookie;
    const nextCsrfToken = (res.body.csrfToken as string) || csrfToken;
    return {
      user: res.body.user as { id: string },
      cookieHeader: `${sessionCookie}; ${nextCsrfCookie}`,
      csrfToken: nextCsrfToken,
    };
  }

  async function seedProjectWithReleases(userId: string) {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const project = await prisma.project.create({
      data: {
        ownerId: userId,
        name: `bg-app-${suffix}`,
        slug: `bg-app-${suffix}`,
      },
    });
    const repo = await prisma.projectRepository.create({
      data: {
        projectId: project.id,
        installationId: '77001',
        githubRepoId: '88001',
        ownerLogin: 'Scorpion950',
        repoName: 'DeployForge',
        fullName: 'Scorpion950/DeployForge',
        htmlUrl: 'https://github.com/Scorpion950/DeployForge',
        isPrivate: false,
        defaultBranch: 'main',
        selectedBranch: 'main',
        resolvedCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        shaResolvedAt: new Date(),
      },
    });
    const cfg = await prisma.applicationConfig.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        version: 1,
        framework: 'NODE_SERVICE',
        repoRoot: '.',
        startCommand: 'node server.js',
        containerPort: 8080,
        healthCheckPath: '/health',
      },
    });

    const prepA = await prisma.preparedDeployment.create({
      data: {
        projectId: project.id,
        requestedByUserId: userId,
        idempotencyKey: 'prep-a',
        target: 'LOCAL',
        installationId: '77001',
        githubRepoId: '88001',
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
        requestedByUserId: userId,
        idempotencyKey: 'run-a',
        target: 'LOCAL',
        status: 'RUNNING',
        installationId: '77001',
        githubRepoId: '88001',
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
        githubRepoId: '88001',
        repoFullName: 'Scorpion950/DeployForge',
        commitSha: prepA.commitSha,
        buildAttemptNumber: 1,
        framework: 'NODE_SERVICE',
        imageRepository: `df-${project.id}`,
        imageTag: 'v1',
        imageReference: `localhost:5050/df-${project.id}@${digestA}`,
        imageDigest: digestA,
        sizeBytes: BigInt(1024),
        buildDurationMs: 1000,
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

    const runtime = await prisma.applicationRuntime.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        routeHostname: `app-${project.id.slice(0, 8)}.localhost`,
        applicationUrl: `http://app-${project.id.slice(0, 8)}.localhost:8083`,
        desiredState: 'RUNNING',
        observedState: 'RUNNING',
        activeGeneration: 2,
        nextGeneration: 2,
        activeSlot: 'GREEN',
        activeCommitSha: '2222222222222222222222222222222222222222',
        activeArtifactId: artA.id,
        activePreparedDeploymentId: prepA.id,
      },
    });

    const releaseA = await prisma.deploymentRelease.create({
      data: {
        projectId: project.id,
        target: 'LOCAL',
        source: 'MANUAL',
        status: 'RETAINED',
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
        internalPort: 8080,
        healthCheckPath: '/health',
      },
    });

    return { project, repo, cfg, runtime, releaseA, artA };
  }

  it('verifies raw-body HMAC signatures, deduplicates identical deliveries/content, ignores unrelated branches, and blocks late pushes after rollback', async () => {
    vi.spyOn(queueService, 'enqueueDeploymentValidation').mockResolvedValue(undefined);
    vi.spyOn(outboxRelay, 'publishWebhookIntentNow').mockResolvedValue(true);

    const owner = await signupUser('owner-webhook@deployforge.test');
    const otherUser = await signupUser('other-user@deployforge.test');
    const { project, runtime, releaseA } = await seedProjectWithReleases(owner.user.id);

    // Mock local registry manifest verification for rollback check
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, { status: 200 }),
    );

    // Enable branch automation explicitly
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${project.id}/automation`)
      .set('Cookie', owner.cookieHeader)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        target: 'LOCAL',
        enabled: true,
        branch: 'main',
        confirmPolicy: true,
      })
      .expect(200);

    const pushBody = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      deleted: false,
      forced: false,
      repository: { id: 88001, full_name: 'Scorpion950/DeployForge' },
      installation: { id: 77001 },
    });
    const sig = signGitHubPayload(webhookSecret, pushBody);

    // 1. Valid signed push -> creates 1 intent
    const res1 = await request(app.getHttpServer())
      .post('/api/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-GitHub-Delivery', 'deliv-001')
      .set('X-Hub-Signature-256', sig)
      .send(pushBody)
      .expect(202);
    expect(res1.body.outcome).toBe('accepted');

    // 2. Duplicate delivery GUID -> ignored as duplicate without creating a second intent
    const resDup = await request(app.getHttpServer())
      .post('/api/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-GitHub-Delivery', 'deliv-001')
      .set('X-Hub-Signature-256', sig)
      .send(pushBody)
      .expect(202);
    expect(resDup.body.outcome).toBe('duplicate');

    // 3. Different GUID with identical signed content -> deduplicated by content fingerprint
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-GitHub-Delivery', 'deliv-002')
      .set('X-Hub-Signature-256', sig)
      .send(pushBody)
      .expect(202);

    // 4. Modified body reusing old signature -> rejected 401
    const tamperedBody = pushBody.replace('bbbbbbbb', 'cccccccc');
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-GitHub-Delivery', 'deliv-003')
      .set('X-Hub-Signature-256', sig)
      .send(tamperedBody)
      .expect(401);

    // 5. Unrelated branch signed push -> ignored cleanly
    const otherBranchBody = JSON.stringify({
      ref: 'refs/heads/feature/unwatched',
      after: 'dddddddddddddddddddddddddddddddddddddddd',
      deleted: false,
      repository: { id: 88001, full_name: 'Scorpion950/DeployForge' },
      installation: { id: 77001 },
    });
    const otherBranchRes = await request(app.getHttpServer())
      .post('/api/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-GitHub-Delivery', 'deliv-004')
      .set('X-Hub-Signature-256', signGitHubPayload(webhookSecret, otherBranchBody))
      .send(otherBranchBody)
      .expect(202);
    expect(otherBranchRes.body.outcome).toBe('ignored');

    const intentsAfterPushes = await prisma.webhookDeploymentIntent.findMany({
      where: { projectId: project.id },
    });
    expect(intentsAfterPushes).toHaveLength(1);
    expect(intentsAfterPushes[0]!.commitSha).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    // 6. Cross-account rollback rejected with 404
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${project.id}/releases/${releaseA.id}/rollback`)
      .set('Cookie', otherUser.cookieHeader)
      .set('X-CSRF-Token', otherUser.csrfToken)
      .send({
        target: 'LOCAL',
        expectedCurrentGeneration: runtime.activeGeneration,
        idempotencyKey: 'cross-owner-rb',
        confirmRollback: true,
      })
      .expect(404);

    // 7. Stale expectedCurrentGeneration rejected with 409
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${project.id}/releases/${releaseA.id}/rollback`)
      .set('Cookie', owner.cookieHeader)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        target: 'LOCAL',
        expectedCurrentGeneration: 99,
        idempotencyKey: 'stale-gen-rb',
        confirmRollback: true,
      })
      .expect(409);

    // 8. Authorized rollback queues generation g3, pauses automation, cancels prior queued webhook intents
    const rbRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${project.id}/releases/${releaseA.id}/rollback`)
      .set('Cookie', owner.cookieHeader)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        target: 'LOCAL',
        expectedCurrentGeneration: 2,
        idempotencyKey: 'owner-rb-001',
        confirmRollback: true,
      })
      .expect(202);
    expect(rbRes.body.operation.type).toBe('ROLLBACK');
    expect(rbRes.body.operation.targetGeneration).toBe(3);

    // Idempotent replay with same key returns same operation without creating another
    const rbReplay = await request(app.getHttpServer())
      .post(`/api/v1/projects/${project.id}/releases/${releaseA.id}/rollback`)
      .set('Cookie', owner.cookieHeader)
      .set('X-CSRF-Token', owner.csrfToken)
      .send({
        target: 'LOCAL',
        expectedCurrentGeneration: 2,
        idempotencyKey: 'owner-rb-001',
        confirmRollback: true,
      })
      .expect(202);
    expect(rbReplay.body.operation.id).toBe(rbRes.body.operation.id);

    // Complete/clear active operation then verify late push is BLOCKED while paused
    await prisma.runtimeOperation.update({
      where: { id: rbRes.body.operation.id },
      data: { status: 'SUCCEEDED' },
    });

    const latePushBody = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      deleted: false,
      repository: { id: 88001, full_name: 'Scorpion950/DeployForge' },
      installation: { id: 77001 },
    });
    const lateRes = await request(app.getHttpServer())
      .post('/api/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-GitHub-Delivery', 'deliv-005')
      .set('X-Hub-Signature-256', signGitHubPayload(webhookSecret, latePushBody))
      .send(latePushBody)
      .expect(202);
    expect(lateRes.body.outcome).toBe('blocked');

    const intentsAfterLate = await prisma.webhookDeploymentIntent.findMany({
      where: { projectId: project.id },
    });
    expect(intentsAfterLate).toHaveLength(1);
    expect(intentsAfterLate[0]!.status).toBe('CANCELLED');
    expect(fetchSpy).toHaveBeenCalled();
  });
});
