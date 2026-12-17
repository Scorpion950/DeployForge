import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  CreateProjectSchema,
  normalizeEmail,
  SaveAppConfigSchema,
  SignupSchema,
  slugifyProjectName,
} from '@deployforge/contracts';
import { AuthService } from '../src/auth/auth.service';
import { loadAppConfig } from '../src/config/app-config';
import { CryptoService } from '../src/crypto/crypto.service';
import { HealthController } from '../src/health/health.controller';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { QueueService } from '../src/queue/queue.service';

describe('DeployForge contracts & core unit checks', () => {
  it('normalizes email and rejects extra role/ownerId fields in schemas', () => {
    expect(normalizeEmail('  Dev.User@Example.COM ')).toBe('dev.user@example.com');
    expect(slugifyProjectName('  My Sample API! v2  ')).toBe('my-sample-api-v2');

    const badSignup = SignupSchema.safeParse({
      displayName: 'Dev',
      email: 'dev@example.com',
      password: 'password123',
      role: 'ADMINISTRATOR',
    });
    expect(badSignup.success).toBe(false);

    const badProject = CreateProjectSchema.safeParse({
      name: 'App',
      description: 'Desc',
      ownerId: 'some-other-user',
    });
    expect(badProject.success).toBe(false);
  });

  it('validates framework-specific application configs and blocks path traversal', () => {
    expect(
      SaveAppConfigSchema.safeParse({
        target: 'LOCAL',
        framework: 'REACT_VITE',
        repoRoot: '../outside',
        buildCommand: 'npm run build',
        outputDirectory: 'dist',
      }).success,
    ).toBe(false);

    expect(
      SaveAppConfigSchema.safeParse({
        target: 'AWS',
        framework: 'NODE_SERVICE',
        repoRoot: 'app',
        buildCommand: 'npm run build',
        startCommand: 'npm start',
        containerPort: 3000,
        healthCheckPath: '/health',
      }).success,
    ).toBe(true);

    expect(
      SaveAppConfigSchema.safeParse({
        target: 'LOCAL',
        framework: 'DOCKERFILE',
        repoRoot: '.',
        dockerfilePath: 'app/Dockerfile',
        containerPort: 8080,
        healthCheckPath: '/',
      }).success,
    ).toBe(true);
  });

  it('encrypts and authenticates secrets with AES-256-GCM and distinct nonces', () => {
    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'unit-test-secret';
    const cryptoService = new CryptoService();
    const aad = 'var:proj-1:LOCAL:API_SECRET';

    const cipher1 = cryptoService.encrypt('super-secret-value', aad);
    const cipher2 = cryptoService.encrypt('super-secret-value', aad);
    expect(cipher1).not.toBe(cipher2);
    expect(cipher1.startsWith('v1:')).toBe(true);
    expect(cryptoService.decrypt(cipher1, aad)).toBe('super-secret-value');
    expect(() => cryptoService.decrypt(cipher1, 'var:proj-2:LOCAL:API_SECRET')).toThrow();
  });

  it('hashes and verifies passwords with Argon2id and stores HMAC digest', async () => {
    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = 'unit-test-secret';

    const authService = new AuthService({} as PrismaService);
    const hash = await authService.hashPassword('correct-horse-battery');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await authService.verifyPassword(hash, 'correct-horse-battery')).toBe(true);
    expect(await authService.verifyPassword(hash, 'wrong-password')).toBe(false);

    const raw = authService.generateOpaqueToken();
    const digest = authService.hashSessionToken(raw);
    expect(digest).toHaveLength(64);
    expect(digest).not.toBe(raw);
  });

  it('returns 503 from readiness probe when Postgres or Redis is down', async () => {
    const fakePrisma = { isHealthy: async () => true } as unknown as PrismaService;
    const fakeQueue = {
      checkHealth: async () => ({ redis: 'down' as const, queue: 'down' as const }),
    } as unknown as QueueService;

    const controller = new HealthController(fakePrisma, fakeQueue);
    expect(controller.getLive().status).toBe('ok');
    await expect(controller.getReady()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('honors custom staging cookie names and AUTH_COOKIE_SECURE fallback in loadAppConfig', () => {
    const prevEnv = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      process.env.APP_ORIGIN = 'http://localhost:9081,http://127.0.0.1:9081';
      process.env.SESSION_SECRET = '0123456789abcdef0123456789abcdef';
      process.env.APP_ENCRYPTION_KEY =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      delete process.env.COOKIE_SECURE;
      process.env.AUTH_COOKIE_SECURE = 'false';
      process.env.SESSION_COOKIE_NAME = 'df_staging_session';
      process.env.CSRF_COOKIE_NAME = 'df_staging_csrf';

      const cfg = loadAppConfig();
      expect(cfg.cookieSecure).toBe(false);
      expect(cfg.sessionCookieName).toBe('df_staging_session');
      expect(cfg.csrfCookieName).toBe('df_staging_csrf');
    } finally {
      process.env = prevEnv;
    }
  });
});
