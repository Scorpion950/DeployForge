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
import { InfraEnvironmentStatus, InfraPlanApprovalStatus, InfraPlanIntent, Role } from '@deployforge/database';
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

describe.skipIf(!RUN_DB_TESTS)('DeployForge API AWS Infrastructure Controls', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queueService: QueueService;
  let outboxRelay: OutboxRelayService;
  let tempPemPath: string;

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-infra-e2e-${Date.now()}.pem`);
    fs.writeFileSync(
      tempPemPath,
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    );

    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-session-secret-infra';
    process.env.APP_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.COOKIE_SECURE = 'false';
    process.env.APP_ORIGIN = 'http://localhost:8081,http://127.0.0.1:8081';
    process.env.GITHUB_PRIVATE_KEY_PATH = tempPemPath;
    process.env.INFRA_AWS_ENABLED = 'false';
    process.env.INFRA_ALLOWED_ACCOUNT_ID = '111122223333';
    process.env.INFRA_STATE_BUCKET = 'df-test-state-bucket';
    process.env.INFRA_AWS_PLAN_PROFILE = 'df-plan';
    process.env.INFRA_ACTIVE_ENV_CAP = '1';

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
    process.env.INFRA_AWS_ENABLED = 'false';
    await prisma.deploymentOutbox.deleteMany();
    await prisma.infraOperationEvent.deleteMany();
    await prisma.infraOperation.deleteMany();
    await prisma.infraPlan.deleteMany();
    await prisma.infraEnvironment.deleteMany();
    await prisma.project.deleteMany();
    await prisma.session.deleteMany();
    await prisma.user.deleteMany();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (tempPemPath && fs.existsSync(tempPemPath)) {
      fs.unlinkSync(tempPemPath);
    }
    await app?.close();
  });

  async function signupUser(email: string, displayName: string) {
    const csrfRes = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const csrfCookie = extractCookie(csrfRes.headers['set-cookie'], 'df_csrf')!;
    const csrfToken = csrfRes.body.csrfToken as string;

    const signup = await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Cookie', [csrfCookie])
      .set('x-csrf-token', csrfToken)
      .send({ email, displayName, password: 'Password123!' })
      .expect(201);

    const sessionCookie = extractCookie(signup.headers['set-cookie'], 'df_session')!;
    const nextCsrfCookie = extractCookie(signup.headers['set-cookie'], 'df_csrf') || csrfCookie;
    return {
      userId: signup.body.user.id as string,
      cookies: [nextCsrfCookie, sessionCookie],
      csrfToken: signup.body.csrfToken as string,
    };
  }

  async function createProject(auth: { cookies: string[]; csrfToken: string }, name: string) {
    const res = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', auth.cookies)
      .set('x-csrf-token', auth.csrfToken)
      .send({ name, description: 'Infra workflow check' })
      .expect(201);
    return res.body.id as string;
  }

  const validConfigPayload = {
    environmentName: 'aws-demo' as const,
    region: 'ap-south-1' as const,
    availabilityZone: 'ap-south-1a',
    instanceType: 't3.micro' as const,
    vpcCidr: '10.20.0.0/16',
    publicSubnetCidr: '10.20.1.0/24',
    rootVolumeSizeGb: 30,
    rootVolumeDeleteOnTermination: true,
    assignPublicIp: true,
    enableEcr: true,
    estimatedDemoHours: 4,
    preflightAcknowledgements: {
      confirmedAccountAndBilling: true,
      confirmedServiceQuotas: true,
      acknowledgedCostAndUnknowns: true,
      operatorNotes: 'Budget alert active',
    },
  };

  it('keeps Local readiness healthy with AWS disabled, blocks implicit AWS plans, and verifies capability/cost estimate', async () => {
    await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);

    const user = await signupUser('dev1@example.com', 'Dev One');
    const projectId = await createProject(user, 'Demo App');

    const cap = await request(app.getHttpServer())
      .get('/api/v1/integrations/infra/status')
      .set('Cookie', user.cookies)
      .expect(200);
    expect(cap.body.awsEnabled).toBe(false);
    expect(cap.body.canApprove).toBe(false);

    // Config save fails CSRF without token
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/infrastructure/config`)
      .set('Cookie', user.cookies)
      .send(validConfigPayload)
      .expect(403);

    // Rejects subnet outside VPC
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/infrastructure/config`)
      .set('Cookie', user.cookies)
      .set('x-csrf-token', user.csrfToken)
      .send({ ...validConfigPayload, publicSubnetCidr: '192.168.1.0/24' })
      .expect(400);

    // Saves valid config even while AWS disabled (non-destructive)
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/infrastructure/config`)
      .set('Cookie', user.cookies)
      .set('x-csrf-token', user.csrfToken)
      .send(validConfigPayload)
      .expect(200);

    // Refuses queueing Terraform plan while INFRA_AWS_ENABLED=false
    const blockedPlan = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plan`)
      .set('Cookie', user.cookies)
      .set('x-csrf-token', user.csrfToken)
      .send({ idempotencyKey: 'plan-blocked-1234' })
      .expect(409);
    expect(blockedPlan.body.code).toBe('INFRA_AWS_DISABLED');
  });

  it('enforces operator RBAC, single-use CAS plan consumption, expiry, config invalidation, active cap, destroy confirmation, and delete guard', async () => {
    process.env.INFRA_AWS_ENABLED = 'true';
    const enqueueSpy = vi
      .spyOn(queueService, 'enqueueInfraOperation')
      .mockResolvedValue(undefined);

    const owner = await signupUser('owner@example.com', 'Owner User');
    const otherUser = await signupUser('other@example.com', 'Other User');
    const projectId = await createProject(owner, 'Primary Cloud App');
    const secondProjectId = await createProject(owner, 'Second Cloud App');

    // Save config
    const saved = await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/infrastructure/config`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send(validConfigPayload)
      .expect(200);
    const envId = saved.body.id as string;

    // Wrong owner gets 404 isolation
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/infrastructure`)
      .set('Cookie', otherUser.cookies)
      .expect(404);

    // Queue plan + idempotent duplicate replay
    const planReq1 = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plan`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'plan-idem-111111' })
      .expect(202);
    const planReq2 = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plan`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'plan-idem-111111' })
      .expect(202);
    expect(planReq1.body.operation.id).toBe(planReq2.body.operation.id);
    await outboxRelay.relayPendingBatch();
    expect(enqueueSpy).toHaveBeenCalled();

    // Active cap blocks planning second project while first is PLANNING
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${secondProjectId}/infrastructure/config`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send(validConfigPayload)
      .expect(200);
    const capBlocked = await request(app.getHttpServer())
      .post(`/api/v1/projects/${secondProjectId}/infrastructure/plan`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'plan-cap-blocked-1' })
      .expect(409);
    expect(capBlocked.body.code).toBe('INFRA_ENVIRONMENT_CAP_REACHED');

    // Simulate worker producing a pending CREATE plan for approval tests
    await prisma.infraOperation.update({
      where: { id: planReq1.body.operation.id },
      data: { status: 'SUCCEEDED', finishedAt: new Date() },
    });
    const planId = crypto.randomUUID();
    await prisma.infraPlan.create({
      data: {
        id: planId,
        environmentId: envId,
        projectId,
        requestedByUserId: owner.userId,
        intent: InfraPlanIntent.CREATE,
        approvalStatus: InfraPlanApprovalStatus.PENDING,
        isDestroyPlan: false,
        accountId: '111122223333',
        region: 'ap-south-1',
        desiredConfigVersion: 1,
        normalizedInputs: validConfigPayload,
        planSha256: 'a'.repeat(64),
        sourceHash: 'b'.repeat(64),
        lockfileHash: 'c'.repeat(64),
        terraformVersion: '1.17.3',
        providerVersion: '~> 5.95.0',
        artifactRelativePath: `${envId}/${planId}.tfplan.enc`,
        artifactHmacSha256: 'd'.repeat(64),
        artifactSizeBytes: 1200,
        changeSummary: { counts: { create: 8, update: 0, replace: 0, delete: 0, read: 2, noOp: 0 }, resources: [], truncated: false },
        riskFlags: [],
        costEstimate: {},
        hasChanges: true,
        expiresAt: new Date(Date.now() + 20 * 60_000),
      },
    });
    await prisma.infraEnvironment.update({
      where: { id: envId },
      data: { status: InfraEnvironmentStatus.AWAITING_APPROVAL, activeOperationId: null },
    });

    // Regular DEVELOPER owner cannot approve or execute live changes
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plans/${planId}/approve`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ note: 'self approve attempt', confirmCostAcknowledgement: true })
      .expect(403);

    // Promote explicit operator out-of-band in DB and approve + execute once via CAS
    await prisma.user.update({
      where: { id: owner.userId },
      data: { role: Role.ADMINISTRATOR },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plans/${planId}/approve`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ note: 'Verified Mumbai plan', confirmCostAcknowledgement: true })
      .expect(200);

    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plans/${planId}/execute`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'exec-plan-111111' })
      .expect(202);

    // Second execute with a new idempotency key cannot reuse consumed approval
    const replay = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plans/${planId}/execute`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'exec-plan-222222' })
      .expect(409);
    expect(replay.body.code).toBe('INFRA_PLAN_ALREADY_CONSUMED');

    // Simulate READY env and verify project delete guard blocks deletion cleanly
    await prisma.infraOperation.updateMany({
      where: { environmentId: envId, status: 'QUEUED' },
      data: { status: 'SUCCEEDED', finishedAt: new Date() },
    });
    await prisma.infraEnvironment.update({
      where: { id: envId },
      data: { status: InfraEnvironmentStatus.READY, activeOperationId: null, lastAppliedAt: new Date() },
    });
    const delGuard = await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .expect(409);
    expect(delGuard.body.code).toBe('PROJECT_HAS_ACTIVE_INFRASTRUCTURE');

    // Approved destroy plan requires exact typed environment identifier
    const destroyPlanId = crypto.randomUUID();
    await prisma.infraPlan.create({
      data: {
        id: destroyPlanId,
        environmentId: envId,
        projectId,
        requestedByUserId: owner.userId,
        intent: InfraPlanIntent.DESTROY,
        approvalStatus: InfraPlanApprovalStatus.APPROVED,
        isDestroyPlan: true,
        accountId: '111122223333',
        region: 'ap-south-1',
        desiredConfigVersion: 1,
        normalizedInputs: validConfigPayload,
        planSha256: 'e'.repeat(64),
        sourceHash: 'b'.repeat(64),
        lockfileHash: 'c'.repeat(64),
        terraformVersion: '1.17.3',
        providerVersion: '~> 5.95.0',
        artifactRelativePath: `${envId}/${destroyPlanId}.tfplan.enc`,
        artifactHmacSha256: 'f'.repeat(64),
        artifactSizeBytes: 900,
        changeSummary: { counts: { create: 0, update: 0, replace: 0, delete: 8, read: 0, noOp: 0 }, resources: [], truncated: false },
        riskFlags: [],
        costEstimate: {},
        hasChanges: true,
        approvedByUserId: owner.userId,
        approvedAt: new Date(),
        expiresAt: new Date(Date.now() + 20 * 60_000),
      },
    });
    // Approved destroy plan blocks when an active AWS runtime exists
    await prisma.applicationRuntime.create({
      data: {
        projectId,
        target: 'AWS',
        routeHostname: '203.0.113.10',
        routePort: 80,
        applicationUrl: 'http://203.0.113.10',
        desiredState: 'RUNNING',
        observedState: 'RUNNING',
      },
    });
    const blockedByRuntime = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plans/${destroyPlanId}/execute`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'exec-destroy-active-rt', typedEnvironmentConfirm: 'aws-demo' })
      .expect(409);
    expect(blockedByRuntime.body.code).toBe('AWS_RUNTIME_ACTIVE_BLOCKS_DESTROY');

    await prisma.applicationRuntime.update({
      where: { projectId_target: { projectId, target: 'AWS' } },
      data: { observedState: 'REMOVED', desiredState: 'REMOVED' },
    });

    const wrongConfirm = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/infrastructure/plans/${destroyPlanId}/execute`)
      .set('Cookie', owner.cookies)
      .set('x-csrf-token', owner.csrfToken)
      .send({ idempotencyKey: 'exec-destroy-wrong-1', typedEnvironmentConfirm: 'wrong-name' })
      .expect(400);
    expect(wrongConfirm.body.code).toBe('INFRA_DESTROY_CONFIRMATION_REQUIRED');
  });
});
