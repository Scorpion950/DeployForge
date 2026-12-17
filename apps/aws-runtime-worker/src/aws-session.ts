import * as fs from 'node:fs';
import { z } from 'zod';
import type { CommandRunner } from './command-runner';
import { type AwsRuntimeWorkerConfig, redactAwsRuntimeOutput } from './config';

export class AwsRuntimeCredentialError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AwsRuntimeCredentialError';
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

export interface VerifiedAwsRuntimeSession {
  profile: string;
  accountId: string;
  arn: string;
  region: string;
  expirationIso: string | null;
  scopedAwsEnv: Record<string, string>;
  secretsToRedact: string[];
}

export async function verifyAwsRuntimeSession(params: {
  runner: CommandRunner;
  config: AwsRuntimeWorkerConfig;
  region: string;
  expectedAccountId?: string | null;
}): Promise<VerifiedAwsRuntimeSession> {
  const { runner, config, region } = params;
  const profile = config.runtimeProfile;
  if (!profile) {
    throw new AwsRuntimeCredentialError(
      'AWS_RUNTIME_PROFILE_MISSING',
      'AWS_RUNTIME_PROFILE is not configured on aws-runtime-worker.',
    );
  }

  if (!config.allowedRegions.includes(region)) {
    throw new AwsRuntimeCredentialError(
      'AWS_REGION_REJECTED',
      `Region "${region}" is not allowed on this installation.`,
    );
  }

  if (!fs.existsSync(config.awsConfigFile)) {
    throw new AwsRuntimeCredentialError(
      'AWS_SESSION_MISSING',
      `Private AWS session store not found at ${config.awsConfigFile}. Sign in via scripts/aws/login.ps1 before running AWS deployments.`,
    );
  }

  const baseCliEnv: Record<string, string> = {
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_SDK_LOAD_CONFIG: '1',
    AWS_CONFIG_FILE: config.awsConfigFile,
    AWS_SHARED_CREDENTIALS_FILE: config.awsSharedCredentialsFile,
  };

  const exported = await runner.exec(
    config.awsBin,
    ['configure', 'export-credentials', '--profile', profile, '--format', 'process'],
    { env: baseCliEnv, timeoutMs: 20_000 },
  );

  if (exported.exitCode !== 0) {
    const safeErr = redactAwsRuntimeOutput(exported.stderr || exported.stdout);
    throw new AwsRuntimeCredentialError(
      /expired|refresh|login/i.test(safeErr) ? 'AWS_SESSION_EXPIRED' : 'AWS_CREDENTIALS_MISSING',
      `Unable to resolve short-lived AWS runtime credentials for profile "${profile}". Re-run browser login (${safeErr.slice(0, 200)}).`,
    );
  }

  let parsedCreds: z.infer<typeof ExportedCredsSchema>;
  try {
    parsedCreds = ExportedCredsSchema.parse(JSON.parse(exported.stdout));
  } catch {
    throw new AwsRuntimeCredentialError(
      'AWS_CREDENTIALS_INVALID',
      'Exported AWS runtime credentials did not return temporary STS session credentials with SessionToken.',
    );
  }

  if (parsedCreds.Expiration) {
    const expiresAtMs = Date.parse(parsedCreds.Expiration);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs - Date.now() < 120_000) {
      throw new AwsRuntimeCredentialError(
        'AWS_SESSION_EXPIRED',
        'Short-lived AWS runtime session is expired or has under 2 minutes remaining. Refresh console login first.',
      );
    }
  }

  const secretsToRedact = [
    parsedCreds.AccessKeyId,
    parsedCreds.SecretAccessKey,
    parsedCreds.SessionToken,
  ];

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
    throw new AwsRuntimeCredentialError(
      'AWS_IDENTITY_FAILED',
      `AWS STS caller identity check failed (${redactAwsRuntimeOutput(identityRes.stderr, secretsToRedact).slice(0, 200)}).`,
    );
  }

  let caller: z.infer<typeof CallerIdentitySchema>;
  try {
    caller = CallerIdentitySchema.parse(JSON.parse(identityRes.stdout));
  } catch {
    throw new AwsRuntimeCredentialError(
      'AWS_IDENTITY_INVALID',
      'STS caller identity response was malformed.',
    );
  }

  if (/:root$/.test(caller.Arn)) {
    throw new AwsRuntimeCredentialError(
      'AWS_ROOT_IDENTITY_REJECTED',
      'AWS root account credentials are forbidden for DeployForge operations.',
    );
  }

  const requiredAccount = params.expectedAccountId || config.allowedAccountId;
  if (!requiredAccount) {
    throw new AwsRuntimeCredentialError(
      'AWS_ACCOUNT_NOT_PINNED',
      'Set INFRA_ALLOWED_ACCOUNT_ID before running AWS operations so account mismatches fail closed.',
    );
  }
  if (caller.Account !== requiredAccount) {
    throw new AwsRuntimeCredentialError(
      'AWS_ACCOUNT_MISMATCH',
      `Active AWS account does not match expected account (ending in ${requiredAccount.slice(-4)}).`,
    );
  }

  if (config.allowedRoleArns.length > 0 && !config.allowedRoleArns.includes(caller.Arn)) {
    throw new AwsRuntimeCredentialError(
      'AWS_ROLE_REJECTED',
      'Authenticated AWS IAM ARN is not in AWS_RUNTIME_ALLOWED_ROLE_ARNS.',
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
