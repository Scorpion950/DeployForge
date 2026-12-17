import * as crypto from 'node:crypto';
import { redactSensitiveText } from '@deployforge/contracts';

export interface AwsRuntimeWorkerConfig {
  nodeEnv: string;
  databaseUrl: string;
  redisUrl: string;
  encryptionKey: Buffer | null;
  awsInfraEnabled: boolean;
  awsRuntimeEnabled: boolean;
  cloudwatchMetricsEnabled?: boolean;
  cloudwatchLogsEnabled?: boolean;
  cloudwatchLogRetentionDays?: number;
  cloudwatchCollectionIntervalMs?: number;
  defaultRegion: string;
  allowedRegions: string[];
  allowedAccountId: string;
  runtimeProfile: string;
  allowedRoleArns: string[];
  awsConfigFile: string;
  awsSharedCredentialsFile: string;
  registryUrl: string;
  allowedRepos: string[];
  workDir: string;
  awsBin: string;
  skopeoBin: string;
  concurrency: number;
  leaseMs: number;
  lockDurationMs: number;
  commandTimeoutMs: number;
  reconcileIntervalMs: number;
}

export function parseEncryptionKey(raw: string | undefined, nodeEnv: string): Buffer | null {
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

export function decryptSecretEnvelope(
  envelope: string,
  aad: string,
  key: Buffer,
): string {
  const parts = envelope.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted secret envelope format.');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

export function redactAwsRuntimeOutput(
  raw: string,
  extraSecrets: readonly string[] = [],
): string {
  const pre = raw
    .replace(/ASIA[0-9A-Z]{16}/g, '[redacted-aws-key]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted-aws-key]')
    .replace(/(aws_secret_access_key|aws_session_token|SecretAccessKey|SessionToken)\s*[:=]\s*[^\s"']+/gi, '$1=[redacted]');
  return redactSensitiveText(pre, extraSecrets);
}

export function loadAwsRuntimeWorkerConfig(): AwsRuntimeWorkerConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for aws-runtime-worker.');
  }

  const redisUrl = (process.env.REDIS_URL || 'redis://127.0.0.1:6379').trim();
  const leaseMs = Math.max(10_000, Number(process.env.AWS_RUNTIME_LEASE_MS || 60_000));
  const lockDurationMs = Math.max(leaseMs, Number(process.env.AWS_RUNTIME_LOCK_MS || 75_000));

  return {
    nodeEnv,
    databaseUrl,
    redisUrl,
    encryptionKey: parseEncryptionKey(process.env.APP_ENCRYPTION_KEY, nodeEnv),
    awsInfraEnabled: (process.env.INFRA_AWS_ENABLED || 'false').toLowerCase() === 'true',
    awsRuntimeEnabled: (process.env.AWS_RUNTIME_ENABLED || 'false').toLowerCase() === 'true',
    cloudwatchMetricsEnabled:
      (process.env.CLOUDWATCH_METRICS_ENABLED || 'false').toLowerCase() === 'true',
    cloudwatchLogsEnabled:
      (process.env.CLOUDWATCH_LOGS_ENABLED || 'false').toLowerCase() === 'true',
    cloudwatchLogRetentionDays: Number(process.env.CLOUDWATCH_LOG_RETENTION_DAYS || 7),
    cloudwatchCollectionIntervalMs: Math.max(
      30_000,
      Number(process.env.CLOUDWATCH_COLLECTION_INTERVAL_MS || 60_000),
    ),
    defaultRegion: (process.env.INFRA_DEFAULT_REGION || 'ap-south-1').trim(),
    allowedRegions: (process.env.INFRA_ALLOWED_REGIONS || 'ap-south-1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowedAccountId: (
      process.env.AWS_RUNTIME_ALLOWED_ACCOUNT_ID ||
      process.env.INFRA_ALLOWED_ACCOUNT_ID ||
      ''
    ).trim(),
    runtimeProfile: (process.env.AWS_RUNTIME_PROFILE || '').trim(),
    allowedRoleArns: (
      process.env.AWS_RUNTIME_ALLOWED_ROLE_ARNS ||
      process.env.INFRA_ALLOWED_ROLE_ARNS ||
      ''
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    awsConfigFile: (
      process.env.INFRA_AWS_CONFIG_FILE || '/run/secrets/aws-session/config'
    ).trim(),
    awsSharedCredentialsFile: (
      process.env.INFRA_AWS_SHARED_CREDENTIALS_FILE || '/run/secrets/aws-session/credentials'
    ).trim(),
    registryUrl: (process.env.REGISTRY_URL || 'http://registry:5000')
      .trim()
      .replace(/\/+$/, ''),
    allowedRepos: (process.env.BUILD_ALLOWED_REPOS || 'Scorpion950/DeployForge')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    workDir: (process.env.AWS_RUNTIME_WORK_DIR || '/var/deployforge-aws-work').trim(),
    awsBin: (process.env.AWS_CLI_BIN || 'aws').trim(),
    skopeoBin: (process.env.SKOPEO_BIN || 'skopeo').trim(),
    concurrency: 1,
    leaseMs,
    lockDurationMs,
    commandTimeoutMs: Math.max(30_000, Number(process.env.AWS_RUNTIME_COMMAND_TIMEOUT_MS || 300_000)),
    reconcileIntervalMs: Math.max(10_000, Number(process.env.AWS_RUNTIME_RECONCILE_INTERVAL_MS || 30_000)),
  };
}
