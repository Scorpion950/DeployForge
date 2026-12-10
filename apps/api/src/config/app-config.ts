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
}

export function loadAppConfig(): AppConfig {
  const rawOrigins = process.env.APP_ORIGIN || 'http://127.0.0.1:8081';
  const appOrigins = rawOrigins
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const cookieSecureEnv = process.env.COOKIE_SECURE;
  const cookieSecure =
    cookieSecureEnv !== undefined
      ? cookieSecureEnv.toLowerCase() === 'true'
      : process.env.NODE_ENV === 'production';

  const sessionSecret =
    process.env.SESSION_SECRET ||
    (process.env.NODE_ENV === 'test'
      ? 'deployforge-test-session-secret-do-not-use-in-production'
      : '');

  if (!sessionSecret) {
    throw new Error('SESSION_SECRET environment variable is required.');
  }

  return {
    port: Number(process.env.PORT || 3001),
    nodeEnv: process.env.NODE_ENV || 'development',
    appOrigins,
    sessionSecret,
    sessionCookieName: process.env.SESSION_COOKIE_NAME || 'df_session',
    csrfCookieName: process.env.CSRF_COOKIE_NAME || 'df_csrf',
    sessionTtlHours: Number(process.env.SESSION_TTL_HOURS || 24),
    cookieSecure,
    redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    authRateLimitTtlMs: Number(process.env.AUTH_RATE_LIMIT_TTL_MS || 60_000),
    authRateLimitMax: Number(process.env.AUTH_RATE_LIMIT_MAX || 20),
  };
}
