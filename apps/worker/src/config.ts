import * as fs from 'node:fs';

export interface WorkerConfig {
  nodeEnv: string;
  databaseUrl: string;
  redisUrl: string;
  encryptionKey: Buffer | null;
  githubAppId: string;
  githubPrivateKeyPath: string;
  concurrency: number;
  leaseMs: number;
  retryDelayMs: number;
  lockDurationMs: number;
  stalledIntervalMs: number;
}

export function parseEncryptionKey(
  raw: string | undefined,
  nodeEnv: string,
): Buffer | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    if (nodeEnv === 'test') {
      return Buffer.from(
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        'hex',
      );
    }
    return null;
  }

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const base64Buf = Buffer.from(trimmed, 'base64');
  if (base64Buf.length === 32) {
    return base64Buf;
  }

  throw new Error(
    'APP_ENCRYPTION_KEY must be a 64-character hex string or base64-encoded 32-byte key.',
  );
}

export function loadWorkerConfig(): WorkerConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required for the worker.');
  }

  const redisUrl = (process.env.REDIS_URL || 'redis://127.0.0.1:6379').trim();
  if (!redisUrl) {
    throw new Error('REDIS_URL environment variable is required for the worker.');
  }

  const leaseMs = Math.max(1000, Number(process.env.WORKER_LEASE_MS || 20_000));
  const lockDurationMs = Math.max(
    leaseMs,
    Number(process.env.WORKER_LOCK_DURATION_MS || 25_000),
  );

  return {
    nodeEnv,
    databaseUrl,
    redisUrl,
    encryptionKey: parseEncryptionKey(process.env.APP_ENCRYPTION_KEY, nodeEnv),
    githubAppId: (process.env.GITHUB_APP_ID || '').trim(),
    githubPrivateKeyPath: (
      process.env.GITHUB_PRIVATE_KEY_PATH || '/run/secrets/deployforge-github-app.pem'
    ).trim(),
    concurrency: Math.max(1, Number(process.env.WORKER_CONCURRENCY || 2)),
    leaseMs,
    retryDelayMs: Math.max(100, Number(process.env.WORKER_RETRY_DELAY_MS || 1500)),
    lockDurationMs,
    stalledIntervalMs: Math.max(
      1000,
      Number(process.env.WORKER_STALLED_INTERVAL_MS || 5000),
    ),
  };
}

export function readGitHubPrivateKeyPem(keyPath: string): string | null {
  if (!keyPath) {
    return null;
  }
  try {
    const stat = fs.statSync(keyPath);
    if (!stat.isFile()) {
      return null;
    }
    const contents = fs.readFileSync(keyPath, 'utf8').trim();
    if (!contents.includes('PRIVATE KEY')) {
      return null;
    }
    return contents;
  } catch {
    return null;
  }
}
