export interface GitHubAppConfig {
  appId: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  callbackUrl: string;
  privateKeyPath: string;
}

export interface BuildPlatformConfig {
  allowedRepos: string[];
  jenkinsUrl: string;
  jenkinsJobName: string;
  jenkinsServiceUser: string;
  jenkinsServicePasswordFile: string;
  registryUrl: string;
  buildkitAddr: string;
}

export interface LocalRuntimeConfig {
  runnerUrl: string;
  runnerTokenFile: string;
  appGatewayPort: number;
  healthTimeoutMs: number;
  stopTimeoutSec: number;
}

export interface AwsInfraConfig {
  awsEnabled: boolean;
  awsRuntimeEnabled: boolean;
  awsRuntimeProfile: string;
  defaultRegion: string;
  allowedRegions: string[];
  allowedAccountId: string;
  stateBucket: string;
  statePrefix: string;
  planProfile: string;
  applyProfile: string;
  defaultInstanceProfileName: string;
  activeEnvironmentCap: number;
  planTtlMinutes: number;
  operatorEmails: string[];
}

export interface ObservabilityConfig {
  cloudwatchMetricsEnabled: boolean;
  cloudwatchLogsEnabled: boolean;
  cloudwatchLogRetentionDays: number;
  telemetryIntervalMs: number;
  telemetryRetentionHours: number;
  auditRetentionDays: number;
}

export interface RateLimitPolicyConfig {
  mutationTtlMs: number;
  mutationMax: number;
  readTtlMs: number;
  readMax: number;
  webhookTtlMs: number;
  webhookMax: number;
  maxConcurrentStreamsPerUser: number;
}

export interface ExecutionQuotaConfig {
  ownerMaxConcurrentRuns: number;
  ownerMaxQueuedRuns: number;
  platformMaxConcurrentRuns: number;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  appOrigins: string[];
  sessionSecret: string;
  sessionCookieName: string;
  csrfCookieName: string;
  sessionTtlHours: number;
  cookieSecure: boolean;
  redisUrl: string;
  authRateLimitTtlMs: number;
  authRateLimitMax: number;
  encryptionKey: Buffer | null;
  github: GitHubAppConfig;
  build: BuildPlatformConfig;
  runtime: LocalRuntimeConfig;
  infra: AwsInfraConfig;
  observability: ObservabilityConfig;
  rateLimit: RateLimitPolicyConfig;
  quotas: ExecutionQuotaConfig;
}

function parseAllowedOrigins(raw: string): string[] {
  const entries = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error('APP_ORIGIN must contain at least one explicit origin.');
  }

  return entries.map((entry) => {
    if (entry === '*' || entry.includes('*')) {
      throw new Error('Wildcard values are not permitted in APP_ORIGIN.');
    }
    const parsed = new URL(entry);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported origin protocol in APP_ORIGIN: ${parsed.protocol}`);
    }
    return parsed.origin;
  });
}

export function parseEncryptionKey(raw: string | undefined, nodeEnv: string): Buffer | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    if (nodeEnv === 'test') {
      return Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');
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

export function loadAppConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || 'development';
  const defaultLocalOrigins = 'http://localhost:8081,http://127.0.0.1:8081';
  const rawOrigins =
    process.env.APP_ORIGIN ||
    (nodeEnv === 'production' ? '' : defaultLocalOrigins);

  if (!rawOrigins) {
    throw new Error('APP_ORIGIN environment variable is required in production.');
  }

  const appOrigins = parseAllowedOrigins(rawOrigins);

  const cookieSecureEnv = process.env.COOKIE_SECURE ?? process.env.AUTH_COOKIE_SECURE;
  const cookieSecure =
    cookieSecureEnv !== undefined
      ? cookieSecureEnv.toLowerCase() === 'true'
      : nodeEnv === 'production';

  const sessionSecret =
    process.env.SESSION_SECRET ||
    (nodeEnv === 'test'
      ? 'deployforge-test-session-secret-do-not-use-in-production'
      : '');

  if (!sessionSecret) {
    throw new Error('SESSION_SECRET environment variable is required.');
  }
  if (nodeEnv === 'production' && sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters in production.');
  }

  return {
    port: Number(process.env.PORT || 3001),
    nodeEnv,
    appOrigins,
    sessionSecret,
    sessionCookieName: process.env.SESSION_COOKIE_NAME || 'df_session',
    csrfCookieName: process.env.CSRF_COOKIE_NAME || 'df_csrf',
    sessionTtlHours: Number(process.env.SESSION_TTL_HOURS || 24),
    cookieSecure,
    redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    authRateLimitTtlMs: Number(process.env.AUTH_RATE_LIMIT_TTL_MS || 60_000),
    authRateLimitMax: Number(process.env.AUTH_RATE_LIMIT_MAX || 20),
    encryptionKey: parseEncryptionKey(process.env.APP_ENCRYPTION_KEY, nodeEnv),
    github: {
      appId: (process.env.GITHUB_APP_ID || '').trim(),
      clientId: (process.env.GITHUB_CLIENT_ID || '').trim(),
      clientSecret: (process.env.GITHUB_CLIENT_SECRET || '').trim(),
      webhookSecret: (process.env.GITHUB_WEBHOOK_SECRET || '').trim(),
      callbackUrl: (
        process.env.GITHUB_CALLBACK_URL ||
        'http://localhost:8081/api/v1/integrations/github/callback'
      ).trim(),
      privateKeyPath: (
        process.env.GITHUB_PRIVATE_KEY_PATH || '/run/secrets/deployforge-github-app.pem'
      ).trim(),
    },
    build: {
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
      buildkitAddr: (process.env.BUILDKIT_ADDR || 'tcp://buildkit:1234').trim(),
    },
    runtime: {
      runnerUrl: (process.env.RUNTIME_RUNNER_URL || 'http://runtime-runner:4020')
        .trim()
        .replace(/\/+$/, ''),
      runnerTokenFile: (
        process.env.RUNTIME_RUNNER_TOKEN_FILE || '/run/secrets/runtime/runner_token'
      ).trim(),
      appGatewayPort: Number(process.env.APP_GATEWAY_PORT || 8083),
      healthTimeoutMs: Math.max(3000, Number(process.env.RUNTIME_HEALTH_TIMEOUT_MS || 25_000)),
      stopTimeoutSec: Math.max(2, Number(process.env.RUNTIME_STOP_TIMEOUT_SEC || 10)),
    },
    infra: {
      awsEnabled: (process.env.INFRA_AWS_ENABLED || 'false').toLowerCase() === 'true',
      awsRuntimeEnabled: (process.env.AWS_RUNTIME_ENABLED || 'false').toLowerCase() === 'true',
      awsRuntimeProfile: (process.env.AWS_RUNTIME_PROFILE || '').trim(),
      defaultRegion: (process.env.INFRA_DEFAULT_REGION || 'ap-south-1').trim(),
      allowedRegions: (process.env.INFRA_ALLOWED_REGIONS || 'ap-south-1')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
      allowedAccountId: (process.env.INFRA_ALLOWED_ACCOUNT_ID || '').trim(),
      stateBucket: (process.env.INFRA_STATE_BUCKET || '').trim(),
      statePrefix: (process.env.INFRA_STATE_PREFIX || 'projects').trim(),
      planProfile: (process.env.INFRA_AWS_PLAN_PROFILE || '').trim(),
      applyProfile: (process.env.INFRA_AWS_APPLY_PROFILE || '').trim(),
      defaultInstanceProfileName: (
        process.env.INFRA_DEFAULT_INSTANCE_PROFILE_NAME || 'DeployForgeEC2Role'
      ).trim(),
      activeEnvironmentCap: Math.max(
        1,
        Number.parseInt(process.env.INFRA_ACTIVE_ENV_CAP || '1', 10) || 1,
      ),
      planTtlMinutes: Math.max(
        5,
        Math.min(120, Number.parseInt(process.env.INFRA_PLAN_TTL_MINUTES || '30', 10) || 30),
      ),
      operatorEmails: (process.env.INFRA_OPERATOR_EMAILS || '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean),
    },
    observability: {
      cloudwatchMetricsEnabled:
        (process.env.CLOUDWATCH_METRICS_ENABLED || 'false').toLowerCase() === 'true',
      cloudwatchLogsEnabled:
        (process.env.CLOUDWATCH_LOGS_ENABLED || 'false').toLowerCase() === 'true',
      cloudwatchLogRetentionDays: Number(process.env.CLOUDWATCH_LOG_RETENTION_DAYS || 7),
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
    },
    rateLimit: {
      mutationTtlMs: Math.max(5_000, Number(process.env.MUTATION_RATE_LIMIT_TTL_MS || 60_000)),
      mutationMax: Math.max(5, Number(process.env.MUTATION_RATE_LIMIT_MAX || 40)),
      readTtlMs: Math.max(5_000, Number(process.env.READ_RATE_LIMIT_TTL_MS || 60_000)),
      readMax: Math.max(20, Number(process.env.READ_RATE_LIMIT_MAX || 180)),
      webhookTtlMs: Math.max(5_000, Number(process.env.WEBHOOK_RATE_LIMIT_TTL_MS || 60_000)),
      webhookMax: Math.max(10, Number(process.env.WEBHOOK_RATE_LIMIT_MAX || 60)),
      maxConcurrentStreamsPerUser: Math.max(
        2,
        Number(process.env.MAX_CONCURRENT_SSE_STREAMS_PER_USER || 6),
      ),
    },
    quotas: {
      ownerMaxConcurrentRuns: Math.max(
        1,
        Number(process.env.OWNER_MAX_CONCURRENT_RUNS || 2),
      ),
      ownerMaxQueuedRuns: Math.max(
        1,
        Number(process.env.OWNER_MAX_QUEUED_RUNS || 6),
      ),
      platformMaxConcurrentRuns: Math.max(
        1,
        Number(process.env.PLATFORM_MAX_CONCURRENT_RUNS || 4),
      ),
    },
  };
}
