import { spawn } from 'node:child_process';

export interface CommandRunOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  exec(
    bin: string,
    args: readonly string[],
    options?: CommandRunOptions,
  ): Promise<CommandRunResult>;
}

const STRIPPED_ENV_KEYS = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'DATABASE_URL',
  'REDIS_URL',
  'APP_ENCRYPTION_KEY',
  'SESSION_SECRET',
]);

export function buildIsolatedSubprocessEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIPPED_ENV_KEYS.has(k)) {
      continue;
    }
    clean[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

export class ProcessCommandRunner implements CommandRunner {
  exec(
    bin: string,
    args: readonly string[],
    options: CommandRunOptions = {},
  ): Promise<CommandRunResult> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const maxOutputBytes = 4 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const child = spawn(bin, [...args], {
        cwd: options.cwd,
        env: buildIsolatedSubprocessEnv(options.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2500).unref();
      }, timeoutMs);
      timer.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutLen < maxOutputBytes) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrLen < maxOutputBytes) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (timedOut) {
          resolve({
            exitCode: 124,
            stdout,
            stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
          });
          return;
        }
        resolve({
          exitCode: code ?? 1,
          stdout,
          stderr,
        });
      });

      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    });
  }
}
