import * as fs from 'node:fs';
import { z } from 'zod';
import { type CommandRunner, redactAwsOutput } from './command-runner';
import type { InfraWorkerConfig } from './config';

export class AwsCredentialError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AwsCredentialError';
  }
}

const ExportedCredsSchema = z.object({
  Version: z.number().optional(),
  AccessKeyId: z.string().min(8),
  SecretAccessKey: z.string().min(8),
  SessionToken: z.string().min(8),
  Expiration: z.string().optional(),
});

const CallerIdentitySchema = z.object({
  UserId: z.string(),
  Account: z.string().regex(/^\d{12}$/),
  Arn: z.string().min(10),
});

export interface VerifiedAwsSession {
  profile: string;
  accountId: string;
  arn: string;
  region: string;
  expirationIso: string | null;
  scopedAwsEnv: Record<string, string>;
  secretsToRedact: string[];
}

export function buildScopedAwsCliEnv(
  config: InfraWorkerConfig,
  region: string,
): Record<string, string> {
  const env: Record<string, string> = {
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_SDK_LOAD_CONFIG: '1',
    AWS_CONFIG_FILE: config.awsConfigFile,
    AWS_SHARED_CREDENTIALS_FILE: config.awsSharedCredentialsFile,
  };
  return env;
}

export async function verifyAwsProfileAndBackend(params: {
  runner: CommandRunner;
  config: InfraWorkerConfig;
  profile: string;
  region: string;
  expectedAccountId?: string | null;
  stateBucket: string;
}): Promise<VerifiedAwsSession> {
  const { runner, config, profile, region, stateBucket } = params;
  if (!profile) {
    throw new AwsCredentialError(
      'AWS_PROFILE_MISSING',
      'No AWS login profile is configured for this infrastructure operation.',
    );
  }

  if (!config.allowedRegions.includes(region)) {
    throw new AwsCredentialError(
      'AWS_REGION_REJECTED',
      `Region "${region}" is not allowed on this installation.`,
    );
  }

  if (!fs.existsSync(config.awsConfigFile)) {
    throw new AwsCredentialError(
      'AWS_SESSION_MISSING',
      `Private AWS session store not found at ${config.awsConfigFile}. Sign in via scripts/aws/login.ps1 before running AWS operations.`,
    );
  }

  const baseCliEnv = buildScopedAwsCliEnv(config, region);
  const exported = await runner.exec(
    config.awsBin,
    ['configure', 'export-credentials', '--profile', profile, '--format', 'process'],
    { env: baseCliEnv, timeoutMs: 20_000 },
  );

  if (exported.exitCode !== 0) {
    const safeErr = redactAwsOutput(exported.stderr || exported.stdout);
    throw new AwsCredentialError(
      /expired|refresh|login/i.test(safeErr) ? 'AWS_SESSION_EXPIRED' : 'AWS_CREDENTIALS_MISSING',
      `Unable to resolve short-lived AWS credentials for profile "${profile}". Re-run browser login (${safeErr.slice(0, 200)}).`,
    );
  }

  let parsedCreds: z.infer<typeof ExportedCredsSchema>;
  try {
    parsedCreds = ExportedCredsSchema.parse(JSON.parse(exported.stdout));
  } catch {
    throw new AwsCredentialError(
      'AWS_CREDENTIALS_INVALID',
      'Exported AWS credentials did not return temporary STS session credentials with SessionToken.',
    );
  }

  if (parsedCreds.Expiration) {
    const expiresAtMs = Date.parse(parsedCreds.Expiration);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs - Date.now() < 120_000) {
      throw new AwsCredentialError(
        'AWS_SESSION_EXPIRED',
        'Short-lived AWS session is expired or has under 2 minutes remaining. Refresh console login first.',
      );
    }
  }

  const secretsToRedact = [
    parsedCreds.AccessKeyId,
    parsedCreds.SecretAccessKey,
    parsedCreds.SessionToken,
  ];

  // Put short-lived STS credentials ONLY in scoped subprocess env (never argv, DB, Redis, or logs)
  const scopedAwsEnv: Record<string, string> = {
    AWS_ACCESS_KEY_ID: parsedCreds.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: parsedCreds.SecretAccessKey,
    AWS_SESSION_TOKEN: parsedCreds.SessionToken,
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    AWS_EC2_METADATA_DISABLED: 'true',
  };

  const identityRes = await runner.exec(
    config.awsBin,
    ['sts', 'get-caller-identity', '--output', 'json'],
    { env: scopedAwsEnv, timeoutMs: 20_000 },
  );

  if (identityRes.exitCode !== 0) {
    throw new AwsCredentialError(
      'AWS_IDENTITY_FAILED',
      `AWS STS caller identity check failed (${redactAwsOutput(identityRes.stderr, secretsToRedact).slice(0, 200)}).`,
    );
  }

  let caller: z.infer<typeof CallerIdentitySchema>;
  try {
    caller = CallerIdentitySchema.parse(JSON.parse(identityRes.stdout));
  } catch {
    throw new AwsCredentialError(
      'AWS_IDENTITY_INVALID',
      'STS caller identity response was malformed.',
    );
  }

  if (/:root$/.test(caller.Arn)) {
    throw new AwsCredentialError(
      'AWS_ROOT_IDENTITY_REJECTED',
      'AWS root account credentials are forbidden for DeployForge operations.',
    );
  }

  const requiredAccount = params.expectedAccountId || config.allowedAccountId;
  if (!requiredAccount) {
    throw new AwsCredentialError(
      'AWS_ACCOUNT_NOT_PINNED',
      'Set INFRA_ALLOWED_ACCOUNT_ID before running AWS operations so account mismatches fail closed.',
    );
  }
  if (caller.Account !== requiredAccount) {
    throw new AwsCredentialError(
      'AWS_ACCOUNT_MISMATCH',
      `Active AWS account does not match configured allowed account (ending in ${requiredAccount.slice(-4)}).`,
    );
  }

  if (config.allowedRoleArns.length > 0 && !config.allowedRoleArns.includes(caller.Arn)) {
    throw new AwsCredentialError(
      'AWS_ROLE_REJECTED',
      'Authenticated AWS IAM ARN is not in INFRA_ALLOWED_ROLE_ARNS.',
    );
  }

  // Verify backend S3 state bucket access separately
  const headBucketRes = await runner.exec(
    config.awsBin,
    ['s3api', 'head-bucket', '--bucket', stateBucket, '--region', region],
    { env: scopedAwsEnv, timeoutMs: 20_000 },
  );
  if (headBucketRes.exitCode !== 0) {
    const safeBucketErr = redactAwsOutput(headBucketRes.stderr || headBucketRes.stdout, secretsToRedact);
    throw new AwsCredentialError(
      'AWS_BACKEND_BUCKET_UNAVAILABLE',
      `Terraform S3 state bucket check failed for configured backend (${safeBucketErr.slice(0, 200)}). Verify bootstrap and S3 permissions.`,
    );
  }

  return {
    profile,
    accountId: caller.Account,
    arn: caller.Arn,
    region,
    expirationIso: parsedCreds.Expiration ?? null,
    scopedAwsEnv,
    secretsToRedact,
  };
}
