import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  CreateProjectSchema,
  normalizeEmail,
  SignupSchema,
  slugifyProjectName,
} from '@deployforge/contracts';
import { AuthService } from '../src/auth/auth.service';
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
});
