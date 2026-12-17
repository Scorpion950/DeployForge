import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import cookieParser from 'cookie-parser';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditActorType, AuditDecision, AuditOutcome, NotificationCategory, NotificationSeverity } from '@deployforge/database';
import { AppModule } from '../src/app.module';
import { AuditService } from '../src/audit/audit.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';

const RUN_DB_TESTS = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

function extractCookie(setCookies: string | string[] | undefined, name: string): string | null {
  if (!setCookies) return null;
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  const match = list.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0] : null;
}

describe.skipIf(!RUN_DB_TESTS)('Security isolation, redaction, notifications, and monitoring API', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let auditService: AuditService;
  let notificationsService: NotificationsService;
  let tempPemPath: string;

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-sec-mon-${Date.now()}.pem`);
    fs.writeFileSync(tempPemPath, privateKey.export({ type: 'pkcs1', format: 'pem' }).toString());

    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-session-secret-security-monitoring-32ch';
    process.env.APP_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.COOKIE_SECURE = 'false';
    process.env.APP_ORIGIN = 'http://localhost:8081,http://127.0.0.1:8081';
    process.env.BUILD_ALLOWED_REPOS = 'Scorpion950/DeployForge';
    process.env.GITHUB_APP_ID = '999002';
    process.env.GITHUB_CLIENT_ID = 'test-client';
    process.env.GITHUB_CLIENT_SECRET = 'test-secret';
    process.env.GITHUB_PRIVATE_KEY_PATH = tempPemPath;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    await app.init();

    prisma = moduleRef.get(PrismaService);
    auditService = moduleRef.get(AuditService);
    notificationsService = moduleRef.get(NotificationsService);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (tempPemPath && fs.existsSync(tempPemPath)) fs.rmSync(tempPemPath, { force: true });
  });

  async function signupUser(email: string) {
    const csrfRes = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const csrfCookie = extractCookie(csrfRes.headers['set-cookie'], 'df_csrf')!;
    const csrfToken = csrfRes.body.csrfToken as string;
    const signupRes = await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Origin', 'http://localhost:8081')
      .set('Cookie', [csrfCookie])
      .set('x-csrf-token', csrfToken)
      .send({ email, displayName: email.split('@')[0], password: 'StrongPassword#2026' })
      .expect(201);
    const sessionCookie = extractCookie(signupRes.headers['set-cookie'], 'df_session')!;
    const nextCsrfCookie = extractCookie(signupRes.headers['set-cookie'], 'df_csrf') || csrfCookie;
    return {
      user: signupRes.body.user as { id: string; email: string },
      csrfToken: signupRes.body.csrfToken as string,
      cookies: [sessionCookie, nextCsrfCookie],
    };
  }

  it('enforces cross-owner & operator isolation, redacts secrets, and keeps active release distinct from failed notification', async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const ownerA = await signupUser(`owner-a-${suffix}@example.com`);
    const ownerB = await signupUser(`owner-b-${suffix}@example.com`);

    const projRes = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Origin', 'http://localhost:8081')
      .set('Cookie', ownerA.cookies)
      .set('x-csrf-token', ownerA.csrfToken)
      .send({ name: `Mon Proj ${suffix}`, description: 'Security & Monitoring Spec' })
      .expect(201);
    const projectId = projRes.body.id as string;

    // Seed active release A + healthy runtime + failed latest attempt run B
    const snap = await prisma.preparedDeployment.create({
      data: {
        projectId,
        requestedByUserId: ownerA.user.id,
        idempotencyKey: `snap-${suffix}`,
        target: 'LOCAL',
        repoFullName: 'Scorpion950/DeployForge',
        githubRepoId: '101',
        branch: 'main',
        commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        configVersion: 1,
        configSnapshot: { framework: 'NODE_SERVICE', repoRoot: '.', startCommand: 'node index.js', containerPort: 3000, healthCheckPath: '/health' },
        variableRefs: [],
      },
    });
    const runB = await prisma.deploymentRun.create({
      data: {
        projectId,
        preparedDeploymentId: snap.id,
        requestedByUserId: ownerA.user.id,
        target: 'LOCAL',
        status: 'FAILED',
        idempotencyKey: `fail-b-${suffix}`,
        repoFullName: 'Scorpion950/DeployForge',
        githubRepoId: '101',
        branch: 'main',
        commitSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        configVersion: 1,
        configSnapshot: { framework: 'NODE_SERVICE', repoRoot: '.', startCommand: 'node index.js', containerPort: 3000, healthCheckPath: '/health' },
        variableRefs: [],
        failureCode: 'PRE_SWITCH_FAILED',
        failureMessage: 'Synthetic secret ghp_SecretToken99887766 leaked in raw message',
      },
    });
    const rt = await prisma.applicationRuntime.create({
      data: {
        projectId,
        target: 'LOCAL',
        routeHostname: `mon-${suffix}.localhost`,
        routePort: 8083,
        applicationUrl: `http://mon-${suffix}.localhost:8083`,
        desiredState: 'RUNNING',
        observedState: 'RUNNING',
        activeGeneration: 1,
        activeSlot: 'BLUE',
        activeCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        activeBranch: 'main',
        activeReleaseMarker: 'df-rel-a-g1',
        healthStatus: 'HEALTHY',
        lastHealthHttpStatus: 200,
        lastHealthCheckedAt: new Date(),
      },
    });
    const releaseA = await prisma.deploymentRelease.create({
      data: {
        projectId,
        target: 'LOCAL',
        source: 'MANUAL',
        status: 'ACTIVE',
        rollbackEligibility: 'ELIGIBLE',
        slot: 'BLUE',
        generation: 1,
        releaseMarker: 'df-rel-a-g1',
        repoFullName: 'Scorpion950/DeployForge',
        branch: 'main',
        commitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        framework: 'NODE_SERVICE',
        configVersion: 1,
        configSnapshot: {},
        variableRefs: [],
        imageDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        imageReference: '127.0.0.1:5050/test@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        internalPort: 3000,
        healthCheckPath: '/health',
        activatedAt: new Date(),
      },
    });
    await prisma.applicationRuntime.update({
      where: { id: rt.id },
      data: { servingReleaseId: releaseA.id },
    });

    // Record synthetic secret in audit + idempotent failed-release notification
    const syntheticToken = 'ghp_SyntheticLeak9988776655';
    const syntheticAwsKey = 'AKIATESTLEAK12345678';
    await auditService.record({
      actorUserId: ownerA.user.id,
      actorType: AuditActorType.USER,
      actorLabel: ownerA.user.email,
      projectId,
      projectName: `Mon Proj ${suffix}`,
      action: 'TEST_REDACTION',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.FAILED,
      summary: `Failure token=${syntheticToken} key=${syntheticAwsKey}`,
      correlationId: `corr-${suffix}`,
      metadata: { token: 'should-redact', nested: `Bearer ${syntheticToken}` },
    });

    const n1 = await notificationsService.notifyUser({
      userId: ownerA.user.id,
      projectId,
      deploymentRunId: runB.id,
      severity: NotificationSeverity.WARNING,
      category: NotificationCategory.DEPLOYMENT_FAILED,
      title: 'Release B failed before switch (A stays healthy)',
      message: `Candidate bbbbbbb failed with ${syntheticToken}`,
      linkPath: `/projects/${projectId}/runs/${runB.id}`,
      dedupeKey: `run-failed:${runB.id}`,
    });
    // Repeat exact notification -> must deduplicate cleanly
    const n2 = await notificationsService.notifyUser({
      userId: ownerA.user.id,
      projectId,
      deploymentRunId: runB.id,
      severity: NotificationSeverity.WARNING,
      category: NotificationCategory.DEPLOYMENT_FAILED,
      title: 'Release B failed before switch (A stays healthy)',
      message: 'Duplicate attempt',
      linkPath: `/projects/${projectId}/runs/${runB.id}`,
      dedupeKey: `run-failed:${runB.id}`,
    });
    expect(n1?.id).toBe(n2?.id);

    // Owner A reads monitoring: sees A serving & B failed, no synthetic secrets anywhere
    const monA = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/monitoring?target=LOCAL&range=1h`)
      .set('Cookie', ownerA.cookies)
      .expect(200);
    expect(monA.body.servingRelease.commitSha).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(monA.body.runtime.observedState).toBe('RUNNING');
    expect(monA.body.latestAttemptRun.status).toBe('FAILED');
    expect(JSON.stringify(monA.body)).not.toContain(syntheticToken);
    expect(JSON.stringify(monA.body)).not.toContain(syntheticAwsKey);
    expect(JSON.stringify(monA.body)).not.toContain('ghp_SecretToken99887766');

    // Owner A notification check
    const notifResA = await request(app.getHttpServer())
      .get('/api/v1/notifications')
      .set('Cookie', ownerA.cookies)
      .expect(200);
    expect(notifResA.body.unreadCount).toBe(1);
    expect(notifResA.body.items[0].linkPath).toBe(`/projects/${projectId}/runs/${runB.id}`);
    expect(JSON.stringify(notifResA.body)).not.toContain(syntheticToken);

    // Cross-owner denial & operator denial for Owner B (regular developer)
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/monitoring?target=LOCAL`)
      .set('Cookie', ownerB.cookies)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/activity`)
      .set('Cookie', ownerB.cookies)
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/v1/notifications/${n1!.id}/read`)
      .set('Origin', 'http://localhost:8081')
      .set('Cookie', ownerB.cookies)
      .set('x-csrf-token', ownerB.csrfToken)
      .expect(404);
    await request(app.getHttpServer())
      .get('/api/v1/operator/overview')
      .set('Cookie', ownerB.cookies)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/v1/operator/audit')
      .set('Cookie', ownerB.cookies)
      .expect(403);
  });
});
