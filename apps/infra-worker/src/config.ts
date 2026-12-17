import * as path from 'node:path';

export interface InfraWorkerConfig {
  nodeEnv: string;
  databaseUrl: string;
  redisUrl: string;
  encryptionKey: Buffer | null;
  awsEnabled: boolean;
  defaultRegion: string;
  allowedRegions: string[];
  allowedAccountId: string;
  stateBucket: string;
  statePrefix: string;
  planProfile: string;
  applyProfile: string;
  allowedRoleArns: string[];
  defaultInstanceProfileName: string;
  awsConfigFile: string;
  awsSharedCredentialsFile: string;
  terraformRootDir: string;
  artifactsDir: string;
  workDir: string;
  terraformBin: string;
  awsBin: string;
  concurrency: number;
  leaseMs: number;
  lockDurationMs: number;
  commandTimeoutMs: number;
  planTtlMinutes: number;
  verifyWaitTimeoutMs: number;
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

export function loadInfraWorkerConfig(): InfraWorkerConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for infra-worker.');
  }

  const redisUrl = (process.env.REDIS_URL || 'redis://127.0.0.1:6379').trim();
  const leaseMs = Math.max(5000, Number(process.env.INFRA_WORKER_LEASE_MS || 45_000));
  const lockDurationMs = Math.max(leaseMs, Number(process.env.INFRA_WORKER_LOCK_MS || 60_000));

  return {
    nodeEnv,
    databaseUrl,
    redisUrl,
    encryptionKey: parseEncryptionKey(process.env.APP_ENCRYPTION_KEY, nodeEnv),
    awsEnabled: (process.env.INFRA_AWS_ENABLED || 'false').toLowerCase() === 'true',
    defaultRegion: (process.env.INFRA_DEFAULT_REGION || 'ap-south-1').trim(),
    allowedRegions: (process.env.INFRA_ALLOWED_REGIONS || 'ap-south-1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowedAccountId: (process.env.INFRA_ALLOWED_ACCOUNT_ID || '').trim(),
    stateBucket: (process.env.INFRA_STATE_BUCKET || '').trim(),
    statePrefix: (process.env.INFRA_STATE_PREFIX || 'projects').trim(),
    planProfile: (process.env.INFRA_AWS_PLAN_PROFILE || '').trim(),
    applyProfile: (process.env.INFRA_AWS_APPLY_PROFILE || '').trim(),
    allowedRoleArns: (process.env.INFRA_ALLOWED_ROLE_ARNS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    defaultInstanceProfileName: (
      process.env.INFRA_DEFAULT_INSTANCE_PROFILE_NAME || 'DeployForgeEC2Role'
    ).trim(),
    awsConfigFile: (
      process.env.INFRA_AWS_CONFIG_FILE || '/run/secrets/aws-session/config'
    ).trim(),
    awsSharedCredentialsFile: (
      process.env.INFRA_AWS_SHARED_CREDENTIALS_FILE || '/run/secrets/aws-session/credentials'
    ).trim(),
    terraformRootDir: (
      process.env.INFRA_TERRAFORM_ROOT ||
      path.resolve(__dirname, '../../../infra/terraform/environments/aws-demo')
    ).trim(),
    artifactsDir: (
      process.env.INFRA_ARTIFACTS_DIR || '/var/deployforge-infra-artifacts'
    ).trim(),
    workDir: (process.env.INFRA_WORK_DIR || '/var/deployforge-infra-work').trim(),
    terraformBin: (process.env.TERRAFORM_BIN || 'terraform').trim(),
    awsBin: (process.env.AWS_CLI_BIN || 'aws').trim(),
    concurrency: 1,
    leaseMs,
    lockDurationMs,
    commandTimeoutMs: Math.max(30_000, Number(process.env.INFRA_COMMAND_TIMEOUT_MS || 480_000)),
    planTtlMinutes: Math.max(
      5,
      Math.min(120, Number.parseInt(process.env.INFRA_PLAN_TTL_MINUTES || '30', 10) || 30),
    ),
    verifyWaitTimeoutMs: Math.max(
      10_000,
      Number(process.env.INFRA_VERIFY_WAIT_TIMEOUT_MS || 90_000),
    ),
  };
}
