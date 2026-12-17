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
  preflightTimeoutMs: number;
  allowedRepos: string[];
  jenkinsUrl: string;
  jenkinsJobName: string;
  jenkinsServiceUser: string;
  jenkinsServicePasswordFile: string;
  registryUrl: string;
  registryPublicHost: string;
  stagingDir: string;
  buildTimeoutSec: number;
  scanTimeoutSec: number;
  smokeRunnerUrl: string;
  smokeTimeoutMs: number;
  runtimeRunnerUrl: string;
  runtimeRunnerTokenFile: string;
  appGatewayPort: number;
  runtimeHealthTimeoutMs: number;
  runtimeStopTimeoutSec: number;
  runtimeStabilizeProbes?: number;
  runtimeStabilizeIntervalMs?: number;
  maxSourceBytes: number;
  maxImageBytes: number;
  trivyFailOnCritical: boolean;
  trivyMaxHigh: number;
  telemetryIntervalMs?: number;
  telemetryRetentionHours?: number;
  auditRetentionDays?: number;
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
    preflightTimeoutMs: Math.max(
      1000,
      Number(process.env.WORKER_PREFLIGHT_TIMEOUT_MS || 30_000),
    ),
    allowedRepos: (process.env.BUILD_ALLOWED_REPOS || 'Scorpion950/DeployForge')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
    jenkinsUrl: (process.env.JENKINS_URL || 'http://jenkins:8080').trim().replace(/\/+$/, ''),
    jenkinsJobName: (process.env.JENKINS_JOB_NAME || 'DeployForge-Application-Build').trim(),
    jenkinsServiceUser: (process.env.JENKINS_SERVICE_USER || 'deployforge_svc').trim(),
    jenkinsServicePasswordFile: (
      process.env.JENKINS_SERVICE_PASSWORD_FILE || '/run/secrets/jenkins/service_password'
    ).trim(),
    registryUrl: (process.env.REGISTRY_URL || 'http://registry:5000').trim().replace(/\/+$/, ''),
    registryPublicHost: (process.env.REGISTRY_PUBLIC_HOST || 'localhost:5050').trim(),
    stagingDir: (process.env.WORKER_STAGING_DIR || '/var/deployforge-staging').trim(),
    buildTimeoutSec: Math.max(10, Number(process.env.WORKER_BUILD_TIMEOUT_SEC || 600)),
    scanTimeoutSec: Math.max(10, Number(process.env.WORKER_SCAN_TIMEOUT_SEC || 180)),
    smokeRunnerUrl: (process.env.SMOKE_RUNNER_URL || '').trim().replace(/\/+$/, ''),
    smokeTimeoutMs: Math.max(5000, Number(process.env.WORKER_SMOKE_TIMEOUT_MS || 20_000)),
    runtimeRunnerUrl: (process.env.RUNTIME_RUNNER_URL || '').trim().replace(/\/+$/, ''),
    runtimeRunnerTokenFile: (
      process.env.RUNTIME_RUNNER_TOKEN_FILE || '/run/secrets/runtime/runner_token'
    ).trim(),
    appGatewayPort: Number(process.env.APP_GATEWAY_PORT || 8083),
    runtimeHealthTimeoutMs: Math.max(
      3000,
      Number(process.env.RUNTIME_HEALTH_TIMEOUT_MS || 25_000),
    ),
    runtimeStopTimeoutSec: Math.max(2, Number(process.env.RUNTIME_STOP_TIMEOUT_SEC || 10)),
    runtimeStabilizeProbes: Math.min(8, Math.max(1, Number(process.env.RUNTIME_STABILIZE_PROBES || 3))),
    runtimeStabilizeIntervalMs: Math.min(
      5000,
      Math.max(100, Number(process.env.RUNTIME_STABILIZE_INTERVAL_MS || 350)),
    ),
    maxSourceBytes: Math.max(1024, Number(process.env.BUILD_MAX_SOURCE_BYTES || 52_428_800)),
    maxImageBytes: Math.max(1024, Number(process.env.BUILD_MAX_IMAGE_BYTES || 1_073_741_824)),
    trivyFailOnCritical:
      (process.env.TRIVY_FAIL_ON_CRITICAL || 'true').toLowerCase() !== 'false',
    trivyMaxHigh: Number(process.env.TRIVY_MAX_HIGH ?? -1),
    telemetryIntervalMs: Math.max(
      10_000,
      Number(process.env.TELEMETRY_COLLECTION_INTERVAL_MS || 30_000),
    ),
    telemetryRetentionHours: Math.max(
      6,
      Number(process.env.TELEMETRY_RETENTION_HOURS || 48),
    ),
    auditRetentionDays: Math.max(
      7,
      Number(process.env.AUDIT_RETENTION_DAYS || 30),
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

export function readJenkinsServicePassword(passwordFile: string): string | null {
  if (!passwordFile) {
    return null;
  }
  try {
    const contents = fs.readFileSync(passwordFile, 'utf8').trim();
    return contents || null;
  } catch {
    return null;
  }
}

export function readRuntimeRunnerToken(tokenFile: string): string | null {
  const envTok = (process.env.RUNTIME_RUNNER_TOKEN || '').trim();
  if (envTok) {
    return envTok;
  }
  if (!tokenFile) {
    return null;
  }
  try {
    const contents = fs.readFileSync(tokenFile, 'utf8').trim();
    return contents || null;
  } catch {
    return null;
  }
}
