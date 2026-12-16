export interface GitHubAppConfig {
  appId: string;
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
  privateKeyPath: string;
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

  const cookieSecureEnv = process.env.COOKIE_SECURE;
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
      callbackUrl: (
        process.env.GITHUB_CALLBACK_URL ||
        'http://localhost:8081/api/v1/integrations/github/callback'
      ).trim(),
      privateKeyPath: (
        process.env.GITHUB_PRIVATE_KEY_PATH || '/run/secrets/deployforge-github-app.pem'
      ).trim(),
    },
  };
}
