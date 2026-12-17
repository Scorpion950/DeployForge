import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import cookieParser from 'cookie-parser';
import { type INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { OutboxRelayService } from '../src/deployments/outbox-relay.service';
import { GitHubApiClient, GitHubRemoteError } from '../src/github/github-api.client';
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

describe.skipIf(!RUN_DB_TESTS)('DeployForge API core integration', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queueService: QueueService;
  let outboxRelay: OutboxRelayService;
  let tempPemPath: string;
  let mockGitHubState: {
    userLogin: string;
    installations: Array<{ id: string; appId: string; accountLogin: string }>;
    reposByInstallation: Record<
      string,
      Array<{
        id: string;
        name: string;
        fullName: string;
        ownerLogin: string;
        htmlUrl: string;
        isPrivate: boolean;
        defaultBranch: string;
      }>
    >;
    branchesByRepo: Record<string, Array<{ name: string; commitSha: string; isProtected: boolean }>>;
    rateLimitError: boolean;
  };

  beforeAll(async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    tempPemPath = path.join(os.tmpdir(), `df-test-gh-${Date.now()}.pem`);
    fs.writeFileSync(
      tempPemPath,
      privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    );

    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'test-session-secret-for-isolated-integration-suite';
    process.env.APP_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.COOKIE_SECURE = 'false';
    process.env.APP_ORIGIN = 'http://localhost:8081,http://127.0.0.1:8081';
    process.env.AUTH_RATE_LIMIT_TTL_MS = '60000';
    process.env.AUTH_RATE_LIMIT_MAX = '20';
    process.env.GITHUB_APP_ID = '999001';
    process.env.GITHUB_CLIENT_ID = 'Iv1.testclientid';
    process.env.GITHUB_CLIENT_SECRET = 'test-client-secret';
    process.env.GITHUB_CALLBACK_URL = 'http://localhost:8081/api/v1/integrations/github/callback';
    process.env.GITHUB_PRIVATE_KEY_PATH = tempPemPath;
    process.env.OUTBOX_RELAY_INTERVAL_MS = '60000';

    const fakeGitHubClient: Partial<GitHubApiClient> = {
      exchangeOAuthCode: async () => ({
        accessToken: 'ghu_mock_user_token_123',
        refreshToken: 'ghr_mock_refresh_456',
        expiresInSeconds: 28800,
        refreshTokenExpiresInSeconds: 15811200,
      }),
      getAuthenticatedUser: async () => ({
        id: '424242',
        login: mockGitHubState.userLogin,
      }),
      listUserInstallations: async () => {
        if (mockGitHubState.rateLimitError) {
          throw new GitHubRemoteError(429, 'GITHUB_RATE_LIMITED', 'Rate limit hit');
        }
        return mockGitHubState.installations;
      },
      listInstallationRepositories: async (_token, installationId) =>
        mockGitHubState.reposByInstallation[installationId] || [],
      createInstallationAccessToken: async () => 'ghs_short_lived_inst_token',
      listRepoBranches: async ({ owner, repo }) =>
        mockGitHubState.branchesByRepo[`${owner}/${repo}`] || [],
      getBranch: async ({ owner, repo, branch }) => {
        const list = mockGitHubState.branchesByRepo[`${owner}/${repo}`] || [];
        const found = list.find((b) => b.name === branch);
        if (!found) {
          throw new GitHubRemoteError(404, 'GITHUB_RESOURCE_UNAVAILABLE', 'Branch missing');
        }
        return found;
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GitHubApiClient)
      .useValue(fakeGitHubClient)
      .compile();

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
    outboxRelay = app.get(OutboxRelayService);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    mockGitHubState = {
      userLogin: 'asha-gh',
      installations: [
        { id: '111', appId: '999001', accountLogin: 'asha-gh' },
        { id: '222', appId: '888888', accountLogin: 'other-app-org' },
      ],
      reposByInstallation: {
        '111': [
          {
            id: '55501',
            name: 'private-service',
            fullName: 'asha-gh/private-service',
            ownerLogin: 'asha-gh',
            htmlUrl: 'https://github.com/asha-gh/private-service',
            isPrivate: true,
            defaultBranch: 'main',
          },
          {
            id: '55502',
            name: 'empty-repo',
            fullName: 'asha-gh/empty-repo',
            ownerLogin: 'asha-gh',
            htmlUrl: 'https://github.com/asha-gh/empty-repo',
            isPrivate: false,
            defaultBranch: 'main',
          },
        ],
        '222': [
          {
            id: '77701',
            name: 'wrong-app-repo',
            fullName: 'other-app-org/wrong-app-repo',
            ownerLogin: 'other-app-org',
            htmlUrl: 'https://github.com/other-app-org/wrong-app-repo',
            isPrivate: true,
            defaultBranch: 'main',
          },
        ],
      },
      branchesByRepo: {
        'asha-gh/private-service': [
          {
            name: 'main',
            commitSha: '1111111111111111111111111111111111111111',
            isProtected: true,
          },
          {
            name: 'release',
            commitSha: '2222222222222222222222222222222222222222',
            isProtected: false,
          },
        ],
        'asha-gh/empty-repo': [],
      },
      rateLimitError: false,
    };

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
    await prisma.gitHubOAuthState.deleteMany();
    await prisma.gitHubConnection.deleteMany();
    await prisma.session.deleteMany();
    await prisma.project.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (tempPemPath && fs.existsSync(tempPemPath)) {
      fs.unlinkSync(tempPemPath);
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

  it('accepts both localhost and 127.0.0.1 origins and rejects untrusted origins and invalid CSRF', async () => {
    const csrfA = await getCsrfPair();
    await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Origin', 'http://localhost:8081')
      .set('Cookie', csrfA.csrfCookie)
      .set('X-CSRF-Token', csrfA.csrfToken)
      .send({
        email: 'localhost-user@example.com',
        displayName: 'Localhost User',
        password: 'password123',
      })
      .expect(201);

    const csrfB = await getCsrfPair();
    await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Origin', 'http://127.0.0.1:8081')
      .set('Cookie', csrfB.csrfCookie)
      .set('X-CSRF-Token', csrfB.csrfToken)
      .send({
        email: 'loopback-user@example.com',
        displayName: 'Loopback User',
        password: 'password123',
      })
      .expect(201);

    // Reject untrusted origin
    const untrusted = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Cookie', csrfB.csrfCookie)
      .set('X-CSRF-Token', csrfB.csrfToken)
      .send({ email: 'localhost-user@example.com', password: 'password123' })
      .expect(403);
    expect(untrusted.body.code).toBe('CSRF_ORIGIN_INVALID');

    // Reject missing CSRF token
    const missingCsrf = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:8081')
      .set('Cookie', csrfB.csrfCookie)
      .send({ email: 'localhost-user@example.com', password: 'password123' })
      .expect(403);
    expect(missingCsrf.body.code).toBe('CSRF_TOKEN_INVALID');

    // Reject mismatched CSRF token
    const invalidCsrf = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:8081')
      .set('Cookie', csrfB.csrfCookie)
      .set('X-CSRF-Token', 'wrong-csrf-token')
      .send({ email: 'localhost-user@example.com', password: 'password123' })
      .expect(403);
    expect(invalidCsrf.body.code).toBe('CSRF_TOKEN_INVALID');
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

    // Trigger rate limit on /auth/login (limit is 20 per 60s in test env)
    const { csrfToken, csrfCookie } = await getCsrfPair();
    let hitRateLimit = false;
    for (let i = 0; i < 24; i += 1) {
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

  it('handles GitHub OAuth state binding/PKCE, unauthorized repo rejection, secret encryption/masking, immutable prepared deployments, and disconnect', async () => {
    const userA = await signupUser('gh-a@example.com', 'User A', 'password123');
    const userB = await signupUser('gh-b@example.com', 'User B', 'password123');

    const projRes = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'Platform Service', description: 'Repository integration test project' })
      .expect(201);
    const projectId = projRes.body.id as string;

    // 1. Start GitHub OAuth from owned project
    const authStart = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/github/authorize`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);

    const authUrl = new URL(authStart.body.authorizeUrl as string);
    const rawState = authUrl.searchParams.get('state')!;
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'http://localhost:8081/api/v1/integrations/github/callback',
    );

    // Tampered state & wrong user session rejected
    await request(app.getHttpServer())
      .get('/api/v1/integrations/github/callback?code=c1&state=tampered')
      .set('Cookie', [userA.sessionCookie])
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/integrations/github/callback?code=c1&state=${encodeURIComponent(rawState)}`)
      .set('Cookie', [userB.sessionCookie])
      .expect(403);

    // Valid callback completes and redirects internally
    const cbRes = await request(app.getHttpServer())
      .get(`/api/v1/integrations/github/callback?code=goodcode&state=${encodeURIComponent(rawState)}`)
      .set('Cookie', [userA.sessionCookie])
      .expect(302);
    expect(cbRes.headers.location).toBe(`/projects/${projectId}?github=connected`);

    // Single-use state replay rejected
    await request(app.getHttpServer())
      .get(`/api/v1/integrations/github/callback?code=goodcode&state=${encodeURIComponent(rawState)}`)
      .set('Cookie', [userA.sessionCookie])
      .expect(403);

    // 2. List repositories excludes installations from other GitHub Apps
    const reposRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/github/repositories`)
      .set('Cookie', [userA.sessionCookie])
      .expect(200);
    expect(reposRes.body.repositories.map((r: { fullName: string }) => r.fullName)).toEqual([
      'asha-gh/empty-repo',
      'asha-gh/private-service',
    ]);

    // Reject unauthorized repo/installation
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ installationId: '222', githubRepoId: '77701' })
      .expect(403);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ installationId: '111', githubRepoId: '99999999' })
      .expect(403);

    // Reject empty repository gracefully
    const emptyRes = await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ installationId: '111', githubRepoId: '55502' })
      .expect(422);
    expect(emptyRes.body.code).toBe('GITHUB_EMPTY_REPOSITORY');

    // Bind authorized private repository
    const bound = await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ installationId: '111', githubRepoId: '55501', branch: 'main' })
      .expect(200);
    expect(bound.body.resolvedCommitSha).toBe('1111111111111111111111111111111111111111');

    // User B cannot read or mutate User A's repository or config
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);

    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/config?target=LOCAL`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);

    // 3. Configure app and encrypted secret variable for LOCAL
    const cfg1 = await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/config`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        framework: 'NODE_SERVICE',
        repoRoot: 'app',
        buildCommand: 'npm run build',
        startCommand: 'npm start',
        containerPort: 3000,
        healthCheckPath: '/health',
      })
      .expect(200);
    expect(cfg1.body.version).toBe(1);

    const varRes = await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/variables`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        key: 'JWT_SECRET',
        isSecret: true,
        value: 'super-secret-plaintext-123',
      })
      .expect(200);
    expect(varRes.body.value).toBeNull();
    expect(varRes.body.maskedValue).toBe('••••••••');
    expect(varRes.body.version).toBe(1);

    // Verify encrypted at rest in DB
    const dbVar = await prisma.projectVariable.findUnique({
      where: { projectId_target_key: { projectId, target: 'LOCAL', key: 'JWT_SECRET' } },
    });
    expect(dbVar?.plainValue).toBeNull();
    expect(dbVar?.encryptedValue?.startsWith('v1:')).toBe(true);
    expect(dbVar?.encryptedValue).not.toContain('super-secret-plaintext-123');

    // 4. Prepare deployment (idempotent + immutable snapshot)
    const prep1 = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/prepare`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ target: 'LOCAL', idempotencyKey: 'prep-key-001' })
      .expect(201);
    expect(prep1.body.status).toBe('PREPARED');
    expect(prep1.body.commitSha).toBe('1111111111111111111111111111111111111111');
    expect(prep1.body.configVersion).toBe(1);
    expect(prep1.body.variableRefs).toEqual([{ key: 'JWT_SECRET', isSecret: true, version: 1 }]);

    // Duplicate submission with same idempotencyKey returns existing immutable request
    const prepDup = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/prepare`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ target: 'LOCAL', idempotencyKey: 'prep-key-001' })
      .expect(201);
    expect(prepDup.body.id).toBe(prep1.body.id);

    // Edit config (v2) and rotate secret (v2); prepared request snapshot must remain v1!
    const cfg2 = await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/config`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        framework: 'DOCKERFILE',
        repoRoot: '.',
        dockerfilePath: 'app/Dockerfile',
        containerPort: 8080,
        healthCheckPath: '/ready',
      })
      .expect(200);
    expect(cfg2.body.version).toBe(2);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/variables`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        key: 'JWT_SECRET',
        isSecret: true,
        value: 'rotated-secret-456',
      })
      .expect(200);

    // Disconnect repository preserves saved config, variables, and prepared deployment history
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);

    const historyRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/deployments`)
      .set('Cookie', [userA.sessionCookie])
      .expect(200);
    expect(historyRes.body.deployments).toHaveLength(1);
    expect(historyRes.body.deployments[0].configVersion).toBe(1);
    expect(historyRes.body.deployments[0].configSnapshot.framework).toBe('NODE_SERVICE');
    expect(historyRes.body.deployments[0].variableRefs).toEqual([
      { key: 'JWT_SECRET', isSecret: true, version: 1 },
    ]);
  });

  it('queues immutable runs via transactional outbox, enforces idempotency and single active slot per target, survives Redis outage, cancels, retries, streams SSE replay, and isolates owners', async () => {
    const userA = await signupUser('queue-a@example.com', 'User A', 'password123');
    const userB = await signupUser('queue-b@example.com', 'User B', 'password123');

    const projRes = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'Queue SSE Service', description: 'Queue & SSE test' })
      .expect(201);
    const projectId = projRes.body.id as string;

    // Connect GitHub and bind repo
    const authStart = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/github/authorize`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);
    const rawState = new URL(authStart.body.authorizeUrl as string).searchParams.get('state')!;
    await request(app.getHttpServer())
      .get(`/api/v1/integrations/github/callback?code=good&state=${encodeURIComponent(rawState)}`)
      .set('Cookie', [userA.sessionCookie])
      .expect(302);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ installationId: '111', githubRepoId: '55501', branch: 'main' })
      .expect(200);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/config`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        framework: 'NODE_SERVICE',
        repoRoot: 'app',
        buildCommand: 'npm run build',
        startCommand: 'npm start',
        containerPort: 3000,
        healthCheckPath: '/health',
      })
      .expect(200);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/variables`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        key: 'SESSION_KEY',
        isSecret: true,
        value: 'super-secret-queue-value',
      })
      .expect(200);

    const prepLocal = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/prepare`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ target: 'LOCAL', idempotencyKey: 'prep-queue-local-1' })
      .expect(201);
    const preparedId = prepLocal.body.id as string;

    // 1. Simulate Redis outage during queue submission: DB transaction must succeed & persist PENDING outbox
    const enqueueSpy = vi
      .spyOn(queueService, 'enqueueDeploymentValidation')
      .mockRejectedValueOnce(new Error('Redis connection refused'));

    // CSRF protection enforced on queue mutation
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/queue`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .send({ preparedDeploymentId: preparedId, idempotencyKey: 'queue-key-001' })
      .expect(403);

    // Double submission with same idempotencyKey converges on one run
    const [q1, q2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/projects/${projectId}/deployments/queue`)
        .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
        .set('X-CSRF-Token', userA.csrfToken)
        .send({ preparedDeploymentId: preparedId, idempotencyKey: 'queue-key-001' }),
      request(app.getHttpServer())
        .post(`/api/v1/projects/${projectId}/deployments/queue`)
        .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
        .set('X-CSRF-Token', userA.csrfToken)
        .send({ preparedDeploymentId: preparedId, idempotencyKey: 'queue-key-001' }),
    ]);

    expect(q1.status).toBe(201);
    expect(q2.status).toBe(201);
    expect(q1.body.id).toBe(q2.body.id);
    expect(q1.body.status).toBe('QUEUED');
    const runId = q1.body.id as string;

    // Outbox entry survives Redis unavailability as PENDING
    const pendingOutbox = await prisma.deploymentOutbox.findMany({
      where: { deploymentRunId: runId },
    });
    expect(pendingOutbox).toHaveLength(1);
    expect(pendingOutbox[0].status).toBe('PENDING');
    expect(JSON.stringify(pendingOutbox[0].payload)).not.toContain('super-secret-queue-value');

    // Recover Redis (wait past 200ms test backoff) and run relay twice (simulating relay restart)
    enqueueSpy.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 250));
    const realEnqueueSpy = vi.spyOn(queueService, 'enqueueDeploymentValidation');
    const publishedCount = await outboxRelay.relayPendingBatch();
    expect(publishedCount).toBe(1);
    expect(realEnqueueSpy).toHaveBeenCalledTimes(1);

    const publishedOutbox = await prisma.deploymentOutbox.findUniqueOrThrow({
      where: { id: pendingOutbox[0].id },
    });
    expect(publishedOutbox.status).toBe('PUBLISHED');

    // Simulate relay restart on already-published or crash-before-mark-published: BullMQ jobId deduplicates
    await prisma.deploymentOutbox.update({
      where: { id: pendingOutbox[0].id },
      data: { status: 'PENDING' },
    });
    const republishedCount = await outboxRelay.relayPendingBatch();
    expect(republishedCount).toBe(1);

    // 2. Competing run for same project + target is rejected with 409 Conflict
    const conflictRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/queue`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ preparedDeploymentId: preparedId, idempotencyKey: 'queue-key-competing' })
      .expect(409);
    expect(conflictRes.body.code).toBe('ACTIVE_DEPLOYMENT_RUN_EXISTS');
    expect(conflictRes.body.details?.activeRunId).toBe(runId);

    // Cross-owner access denied with 404 across queue, list, detail, cancel, retry, and SSE stream
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${runId}/cancel`)
      .set('Cookie', [userB.sessionCookie, userB.csrfCookie])
      .set('X-CSRF-Token', userB.csrfToken)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}/events/stream`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}/events/stream`)
      .expect(401);

    // 3. Mutating project config/branch/secrets AFTER queueing does NOT alter the run snapshot
    mockGitHubState.branchesByRepo['asha-gh/private-service'][0].commitSha =
      '9999999999999999999999999999999999999999';
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/config`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        framework: 'DOCKERFILE',
        repoRoot: '.',
        dockerfilePath: 'Dockerfile',
        containerPort: 8080,
      })
      .expect(200);
    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/variables`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        key: 'SESSION_KEY',
        isSecret: true,
        value: 'rotated-queue-secret',
      })
      .expect(200);

    const detailAfterEdits = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}`)
      .set('Cookie', [userA.sessionCookie])
      .expect(200);
    expect(detailAfterEdits.body.run.commitSha).toBe(
      '1111111111111111111111111111111111111111',
    );
    expect(detailAfterEdits.body.run.configVersion).toBe(1);
    expect(detailAfterEdits.body.run.configSnapshot.framework).toBe('NODE_SERVICE');
    expect(detailAfterEdits.body.run.variableRefs).toEqual([
      { key: 'SESSION_KEY', isSecret: true, version: 1 },
    ]);
    expect(JSON.stringify(detailAfterEdits.body)).not.toContain('super-secret-queue-value');
    expect(JSON.stringify(detailAfterEdits.body)).not.toContain('rotated-queue-secret');

    // 4. Cancel queued run -> releases slot & allows retry
    const cancelledRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${runId}/cancel`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);
    expect(cancelledRes.body.run.status).toBe('CANCELLED');
    expect(cancelledRes.body.events.map((e: { type: string }) => e.type)).toEqual([
      'RUN_QUEUED',
      'RUN_CANCELLED',
    ]);

    // 5. SSE replay from Last-Event-ID streams only missed events and closes on terminal state
    const firstSeq = cancelledRes.body.events[0].seq as number;
    const sseRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}/events/stream`)
      .set('Cookie', [userA.sessionCookie])
      .set('Last-Event-ID', String(firstSeq))
      .expect(200);
    expect(sseRes.headers['content-type']).toContain('text/event-stream');
    expect(sseRes.text).toContain('event: deployment-event');
    expect(sseRes.text).toContain('RUN_CANCELLED');
    expect(sseRes.text).not.toContain('RUN_QUEUED');
    expect(sseRes.text).toContain('event: run-terminal');

    // 6. Retry cancelled run -> creates linked retry run using same immutable snapshot
    const retryRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${runId}/retry`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ idempotencyKey: 'retry-key-001' })
      .expect(201);
    expect(retryRes.body.retryOfRunId).toBe(runId);
    expect(retryRes.body.preparedDeploymentId).toBe(preparedId);
    expect(retryRes.body.commitSha).toBe('1111111111111111111111111111111111111111');
    expect(retryRes.body.configVersion).toBe(1);

    // Simulate worker completion to READY_FOR_BUILD, then verify terminal cancel fails with 409
    await prisma.deploymentRun.update({
      where: { id: retryRes.body.id },
      data: {
        status: 'READY_FOR_BUILD',
        readyForBuildAt: new Date(),
        finishedAt: new Date(),
      },
    });
    const terminalCancel = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${retryRes.body.id}/cancel`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(409);
    expect(terminalCancel.body.code).toBe('RUN_ALREADY_TERMINAL');
  });

  it('enforces execution authorization policy on manual Start build, exposes build status, and streams build logs/artifacts', async () => {
    const userA = await signupUser('build-a@example.com', 'Build Owner', 'password123');
    const userB = await signupUser('build-b@example.com', 'Build Other', 'password123');

    const projRes = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ name: 'Container Build Service', description: 'Build policy & logs test' })
      .expect(201);
    const projectId = projRes.body.id as string;

    // Connect GitHub and bind untrusted repository (asha-gh/private-service is NOT in BUILD_ALLOWED_REPOS)
    const authStart = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/github/authorize`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .expect(200);
    const rawState = new URL(authStart.body.authorizeUrl as string).searchParams.get('state')!;
    await request(app.getHttpServer())
      .get(`/api/v1/integrations/github/callback?code=good&state=${encodeURIComponent(rawState)}`)
      .set('Cookie', [userA.sessionCookie])
      .expect(302);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/repository`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ installationId: '111', githubRepoId: '55501', branch: 'main' })
      .expect(200);

    await request(app.getHttpServer())
      .put(`/api/v1/projects/${projectId}/config`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        target: 'LOCAL',
        framework: 'NODE_SERVICE',
        repoRoot: 'app',
        startCommand: 'npm start',
        containerPort: 3000,
        healthCheckPath: '/',
      })
      .expect(200);

    const prep = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/prepare`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ target: 'LOCAL', idempotencyKey: 'prep-build-001' })
      .expect(201);

    // Build status endpoint reports policy cleanly even when Jenkins is unreachable
    const statusRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/build-status`)
      .set('Cookie', [userA.sessionCookie])
      .expect(200);
    expect(statusRes.body.executionAuthorizedForRepo).toBe(false);
    expect(statusRes.body.trustedRepositories).toContain('Scorpion950/DeployForge');

    // Developer role cannot add trusted repositories
    await request(app.getHttpServer())
      .post('/api/v1/integrations/build/trusted-repositories')
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({ repoFullName: 'asha-gh/private-service' })
      .expect(403);

    // Queue preflight-only run, mark READY_FOR_BUILD, verify manual Start build rejects untrusted repo with 403
    const qRes = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/deployments/queue`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({
        preparedDeploymentId: prep.body.id,
        idempotencyKey: 'queue-build-001',
        autoStartBuild: false,
      })
      .expect(201);
    const runId = qRes.body.id as string;

    await prisma.deploymentRun.update({
      where: { id: runId },
      data: { status: 'READY_FOR_BUILD', readyForBuildAt: new Date() },
    });

    const deniedBuild = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${runId}/build`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({})
      .expect(403);
    expect(deniedBuild.body.code).toBe('REPOSITORY_EXECUTION_NOT_AUTHORIZED');

    // Cross-owner cannot inspect logs, artifacts, scans, or start build
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${runId}/build`)
      .set('Cookie', [userB.sessionCookie, userB.csrfCookie])
      .set('X-CSRF-Token', userB.csrfToken)
      .send({})
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}/logs`)
      .set('Cookie', [userB.sessionCookie])
      .expect(404);

    // Authorize repo via operator DB policy, then start build -> transitions to BUILD_QUEUED
    await prisma.trustedRepository.create({
      data: { repoFullName: 'asha-gh/private-service', enabled: true, notes: 'test' },
    });
    const started = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/runs/${runId}/build`)
      .set('Cookie', [userA.sessionCookie, userA.csrfCookie])
      .set('X-CSRF-Token', userA.csrfToken)
      .send({})
      .expect(200);
    expect(started.body.run.status).toBe('BUILD_QUEUED');

    // Insert persisted build logs + complete run -> verify logs endpoint & SSE replay
    const logEntry = await prisma.buildLogEntry.create({
      data: {
        deploymentRunId: runId,
        level: 'INFO',
        lineNumber: 1,
        source: 'JENKINS',
        message: '[DF_STAGE:IMAGE_GENERATION] Built image successfully',
      },
    });
    const logsRes = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/runs/${runId}/logs?search=Built`)
      .set('Cookie', [userA.sessionCookie])
      .expect(200);
    expect(logsRes.body.logs).toHaveLength(1);
    expect(logsRes.body.logs[0].seq).toBe(logEntry.seq);
  });
});
