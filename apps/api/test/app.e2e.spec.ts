import 'reflect-metadata';
import cookieParser from 'cookie-parser';
import { type INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { QueueService } from '../src/queue/queue.service';

const RUN_DB_TESTS = Boolean(process.env.DATABASE_URL && process.env.REDIS_URL);

function extractCookie(
  setCookies: string | string[] | undefined,
  name: string,
): string | null {
  if (!setCookies) {
    return null;
  }
  const list = Array.isArray(setCookies) ? setCookies : [setCookies];
  const match = list.find((cookie) => cookie.startsWith(`${name}=`));
  if (!match) {
    return null;
  }
  return match.split(';')[0];
}

describe.skipIf(!RUN_DB_TESTS)('DeployForge API Brick 1 integration', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queueService: QueueService;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-session-secret-for-isolated-integration-suite';
    process.env.COOKIE_SECURE = 'false';
    process.env.APP_ORIGIN = 'http://127.0.0.1:8081';
    process.env.AUTH_RATE_LIMIT_TTL_MS = '60000';
    process.env.AUTH_RATE_LIMIT_MAX = '10';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());

    const openApiConfig = new DocumentBuilder()
      .setTitle('DeployForge Platform API')
      .setVersion('1.0.0')
      .build();
    const document = SwaggerModule.createDocument(app, openApiConfig);
    SwaggerModule.setup('api/v1/docs', app, document, {
      jsonDocumentUrl: 'api/v1/docs-json',
    });

    await app.init();
    prisma = app.get(PrismaService);
    queueService = app.get(QueueService);
  });

  beforeEach(async () => {
    await prisma.session.deleteMany();
    await prisma.project.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function getCsrfPair() {
    const res = await request(app.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
    const cookieHeader = res.headers['set-cookie'] as unknown as string | string[] | undefined;
    const csrfCookie = extractCookie(cookieHeader, 'df_csrf');
    return {
      csrfToken: res.body.csrfToken as string,
      csrfCookie: csrfCookie || `df_csrf=${res.body.csrfToken}`,
    };
  }

  async function signupUser(email: string, displayName: string, password: string) {
    const { csrfToken, csrfCookie } = await getCsrfPair();
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({ email, displayName, password });
    const cookieHeader = res.headers['set-cookie'] as unknown as string | string[] | undefined;
    const sessionCookie = extractCookie(cookieHeader, 'df_session') || '';
    const nextCsrfCookie = extractCookie(cookieHeader, 'df_csrf') || csrfCookie;
    return {
      res,
      sessionCookie,
      csrfCookie: nextCsrfCookie,
      csrfToken: res.body.csrfToken as string,
    };
  }

  it('serves liveness, readiness, and OpenAPI docs; returns 503 when Redis is unavailable', async () => {
    const liveRes = await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
    expect(liveRes.body.status).toBe('ok');

    const readyRes = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);
    expect(readyRes.body.status).toBe('ready');
    expect(readyRes.body.checks).toEqual({
      postgres: 'up',
      redis: 'up',
      queue: 'up',
    });

    const docsRes = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    expect(docsRes.body.paths['/api/v1/auth/signup']).toBeDefined();
    expect(docsRes.body.paths['/api/v1/projects']).toBeDefined();

    const originalCheck = queueService.checkHealth.bind(queueService);
    queueService.checkHealth = async () => ({ redis: 'down', queue: 'down' });
    try {
      const degraded = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(503);
      expect(degraded.body.code).toBe('DEPENDENCY_UNAVAILABLE');
    } finally {
      queueService.checkHealth = originalCheck;
    }
  });

  it('handles signup normalization, Argon2id hashing, duplicate email, invalid login, and account update', async () => {
    const { csrfToken, csrfCookie } = await getCsrfPair();

    // Rejects privilege escalation attempt with role field
    await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Cookie', csrfCookie)
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'asha@example.com',
        displayName: 'Asha',
        password: 'password123',
        role: 'ADMINISTRATOR',
      })
      .expect(400);

    const created = await signupUser('  Asha@Example.COM  ', 'Asha Rao', 'password123');
    expect(created.res.status).toBe(201);
    expect(created.res.body.user.email).toBe('asha@example.com');
    expect(created.res.body.user.role).toBe('DEVELOPER');

    const dbUser = await prisma.user.findUnique({ where: { email: 'asha@example.com' } });
    expect(dbUser?.passwordHash.startsWith('$argon2id$')).toBe(true);

    const dbSessions = await prisma.session.findMany({ where: { userId: dbUser!.id } });
    expect(dbSessions).toHaveLength(1);
    const rawToken = created.sessionCookie.split('=')[1];
    expect(dbSessions[0].tokenDigest).not.toBe(rawToken);

    // Duplicate email rejected cleanly with 409
    const duplicate = await signupUser('ASHA@example.com', 'Other', 'password123');
    expect(duplicate.res.status).toBe(409);
    expect(duplicate.res.body.code).toBe('EMAIL_ALREADY_EXISTS');

    // Invalid login rejected with 401
    const csrf2 = await getCsrfPair();
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Cookie', csrf2.csrfCookie)
      .set('X-CSRF-Token', csrf2.csrfToken)
      .send({ email: 'asha@example.com', password: 'wrong-password' })
      .expect(401);

    // CSRF required on state-changing requests
    await request(app.getHttpServer())
      .patch('/api/v1/account')
      .set('Cookie', [created.sessionCookie, created.csrfCookie])
      .send({ displayName: 'Blocked Without CSRF' })
      .expect(403);

    // Update displayName succeeds with valid session + CSRF
    const accountUpdate = await request(app.getHttpServer())
      .patch('/api/v1/account')
      .set('Cookie', [created.sessionCookie, created.csrfCookie])
      .set('X-CSRF-Token', created.csrfToken)
      .send({ displayName: 'Asha R.' })
      .expect(200);
    expect(accountUpdate.body.displayName).toBe('Asha R.');
  });

  it('enforces project CRUD, cross-owner isolation (read/edit/delete fail as 404), and logout revocation', async () => {
    const userA = await signupUser('usera@example.com', 'User A', 'password123');
    const userB = await signupUser('userb@example.com', 'User B', 'password123');

    // Rejects ownerId spoofing on project create
    await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        name: 'Spoofed',
        description: 'Should fail',
        ownerId: userB.res.body.user.id,
      })
      .expect(400);

    // Create project as User A
    const createdProject = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        name: 'Alpha Service',
        description: 'First project description',
      })
      .expect(201);

    const projectId = createdProject.body.id as string;
    expect(createdProject.body.ownerId).toBe(userA.res.body.user.id);

    // Duplicate project name for same owner returns 409
    await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'Alpha Service', description: 'Duplicate' })
      .expect(409);

    // User A edits project
    const edited = await request(app.getHttpServer())
      .patch(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'Alpha Service Updated', description: 'Updated description' })
      .expect(200);
    expect(edited.body.name).toBe('Alpha Service Updated');

    // User B attempts to read, update, and delete User A's project using real projectId
    const readAsB = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userB.sessionCookie, userB.csrfCookie])
      .expect(404);
    expect(readAsB.body.code).toBe('PROJECT_NOT_FOUND');

    const patchAsB = await request(app.getHttpServer())
      .patch(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userB.sessionCookie, userB.csrfCookie])
      .set('X-CSRF-Token', userB.csrfToken)
      .send({ name: 'Hijacked' })
      .expect(404);
    expect(patchAsB.body.code).toBe('PROJECT_NOT_FOUND');

    const deleteAsB = await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userB.sessionCookie, userB.csrfCookie])
      .set('X-CSRF-Token', userB.csrfToken)
      .expect(404);
    expect(deleteAsB.body.code).toBe('PROJECT_NOT_FOUND');

    // Verify User A's original record is completely unchanged
    const readAsA = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .expect(200);
    expect(readAsA.body.name).toBe('Alpha Service Updated');
    expect(readAsA.body.description).toBe('Updated description');

    // User A deletes project
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .expect(404);

    // User A logs out; replay of old cookie must fail with SESSION_REVOKED
    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);

    const replay = await request(app.getHttpServer())
      .get('/api/v1/auth/session')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .expect(401);
    expect(replay.body.code).toBe('SESSION_REVOKED');
  });

  it('rejects expired sessions cleanly and rate-limits repeated login attempts', async () => {
    const user = await signupUser('expiry@example.com', 'Expiry User', 'password123');

    await prisma.session.updateMany({
      where: { userId: user.res.body.user.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const expiredRes = await request(app.getHttpServer())
      .get('/api/v1/auth/session')
      .set('Cookie', [user.sessionCookie, user.csrfCookie])
      .expect(401);
    expect(expiredRes.body.code).toBe('SESSION_EXPIRED');

    // Trigger rate limit on /auth/login (limit is 10 per 60s in test env)
    const { csrfToken, csrfCookie } = await getCsrfPair();
    let hitRateLimit = false;
    for (let i = 0; i < 12; i += 1) {
      const loginRes = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Cookie', csrfCookie)
        .set('X-CSRF-Token', csrfToken)
        .send({ email: 'expiry@example.com', password: 'wrong-password' });
      if (loginRes.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    expect(hitRateLimit).toBe(true);
  });
});
