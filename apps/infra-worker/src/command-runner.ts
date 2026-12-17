import { execFile } from 'node:child_process';

export interface CommandRunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  exec(
    binary: string,
    args: readonly string[],
    options?: CommandRunOptions,
  ): Promise<CommandRunResult>;
}

const SCRUBBED_ENV_PREFIXES = [
  'AWS_',
  'TF_',
  'SESSION_SECRET',
  'APP_ENCRYPTION_KEY',
  'GITHUB_',
  'JENKINS_',
  'DATABASE_URL',
  'REDIS_URL',
  'POSTGRES_',
];

export function buildIsolatedSubprocessEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SCRUBBED_ENV_PREFIXES.some((prefix) => k.startsWith(prefix))) {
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
    binary: string,
    args: readonly string[],
    options: CommandRunOptions = {},
  ): Promise<CommandRunResult> {
    const env = buildIsolatedSubprocessEnv(options.env ?? {});
    const timeoutMs = options.timeoutMs ?? 120_000;

    return new Promise<CommandRunResult>((resolve, reject) => {
      execFile(
        binary,
        [...args],
        {
          cwd: options.cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ exitCode: 0, stdout, stderr });
            return;
          }
          const errObj = error as NodeJS.ErrnoException & { code?: number | string };
          if (typeof errObj.code === 'number') {
            resolve({ exitCode: errObj.code, stdout, stderr });
            return;
          }
          reject(
            new Error(
              `Command "${binary}" failed (${errObj.code ?? errObj.message})`,
            ),
          );
        },
      );
    });
  }
}

export function redactAwsOutput(raw: string, extraSecrets: readonly string[] = []): string {
  let out = raw
    .replace(/(ASIA|AKIA)[0-9A-Z]{16}/g, '[redacted-aws-key]')
    .replace(/aws_session_token\s*[=:]\s*\S+/gi, 'aws_session_token=[redacted]')
    .replace(/aws_secret_access_key\s*[=:]\s*\S+/gi, 'aws_secret_access_key=[redacted]')
    .replace(/"SecretAccessKey"\s*:\s*"[^"]+"/gi, '"SecretAccessKey":"[redacted]"')
    .replace(/"SessionToken"\s*:\s*"[^"]+"/gi, '"SessionToken":"[redacted]"')
    .replace(/"AccessKeyId"\s*:\s*"[^"]+"/gi, '"AccessKeyId":"[redacted]"');

  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[redacted-secret]');
    }
  }
  return out;
}
