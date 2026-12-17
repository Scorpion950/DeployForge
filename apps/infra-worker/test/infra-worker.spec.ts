import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeploymentEventLevel,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  InfraOperationType,
  InfraPlanApprovalStatus,
  InfraPlanIntent,
} from '@deployforge/database';
import {
  loadVerifiedPlanArtifact,
  PlanArtifactError,
  saveEncryptedPlanArtifact,
} from '../src/artifact-store';
import {
  AwsCredentialError,
  verifyAwsProfileAndBackend,
} from '../src/aws-credentials';
import {
  buildIsolatedSubprocessEnv,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
  redactAwsOutput,
} from '../src/command-runner';
import type { InfraWorkerConfig } from '../src/config';
import { InfraValidationProcessor } from '../src/infra-processor';
import { sanitizeTerraformShowJson, UnsafePlanError } from '../src/plan-parser';

function makeTempConfig(baseDir: string): InfraWorkerConfig {
  const tfDir = path.join(baseDir, 'tf-root');
  fs.mkdirSync(tfDir, { recursive: true });
  fs.writeFileSync(path.join(tfDir, 'main.tf'), '# stub root\n');
  fs.writeFileSync(path.join(tfDir, '.terraform.lock.hcl'), '# lock stub\n');

  const cfgFile = path.join(baseDir, 'aws-config');
  fs.writeFileSync(cfgFile, '[profile df-plan]\nregion = ap-south-1\n');

  return {
    nodeEnv: 'test',
    databaseUrl: 'postgresql://localhost/test',
    redisUrl: 'redis://127.0.0.1:6379',
    encryptionKey: Buffer.from(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'hex',
    ),
    awsEnabled: true,
    defaultRegion: 'ap-south-1',
    allowedRegions: ['ap-south-1'],
    allowedAccountId: '111122223333',
    stateBucket: 'df-state-demo',
    statePrefix: 'projects',
    planProfile: 'df-plan',
    applyProfile: 'df-apply',
    allowedRoleArns: ['arn:aws:iam::111122223333:role/DeployForgeTerraform'],
    defaultInstanceProfileName: 'DeployForgeEC2Role',
    awsConfigFile: cfgFile,
    awsSharedCredentialsFile: path.join(baseDir, 'aws-creds'),
    terraformRootDir: tfDir,
    artifactsDir: path.join(baseDir, 'artifacts'),
    workDir: path.join(baseDir, 'work'),
    terraformBin: 'terraform',
    awsBin: 'aws',
    concurrency: 1,
    leaseMs: 30_000,
    lockDurationMs: 45_000,
    commandTimeoutMs: 60_000,
    planTtlMinutes: 30,
    verifyWaitTimeoutMs: 10_000,
  };
}

describe('infra-worker infrastructure controls', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('encrypts plan artifacts with AES-256-GCM + HMAC and fails closed on tampering or absence', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-art-'));
    tempDirs.push(tmp);
    const key = Buffer.from(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'hex',
    );
    const raw = Buffer.from('terraform-binary-plan-payload-123');
    const meta = saveEncryptedPlanArtifact({
      artifactsRoot: tmp,
      encryptionKey: key,
      environmentId: 'env-1',
      planId: 'plan-1',
      rawPlanBytes: raw,
    });

    const loaded = loadVerifiedPlanArtifact({
      artifactsRoot: tmp,
      encryptionKey: key,
      environmentId: 'env-1',
      planId: 'plan-1',
      relativePath: meta.relativePath,
      expectedPlanSha256: meta.planSha256,
      expectedHmacSha256: meta.artifactHmacSha256,
    });
    expect(loaded.equals(raw)).toBe(true);

    // Tamper encrypted artifact on disk
    const full = path.join(tmp, meta.relativePath);
    const corrupted = fs.readFileSync(full);
    corrupted[corrupted.length - 1] ^= 0xff;
    fs.writeFileSync(full, corrupted);

    expect(() =>
      loadVerifiedPlanArtifact({
        artifactsRoot: tmp,
        encryptionKey: key,
        environmentId: 'env-1',
        planId: 'plan-1',
        relativePath: meta.relativePath,
        expectedPlanSha256: meta.planSha256,
        expectedHmacSha256: meta.artifactHmacSha256,
      }),
    ).toThrowError(PlanArtifactError);

    fs.rmSync(full);
    expect(() =>
      loadVerifiedPlanArtifact({
        artifactsRoot: tmp,
        encryptionKey: key,
        environmentId: 'env-1',
        planId: 'plan-1',
        relativePath: meta.relativePath,
        expectedPlanSha256: meta.planSha256,
        expectedHmacSha256: meta.artifactHmacSha256,
      }),
    ).toThrowError(/could not be found/i);
  });

  it('parses terraform show -json allowlist safely and rejects unexpected resources or unsafe unknowns', () => {
    const validShow = JSON.stringify({
      terraform_version: '1.17.3',
      resource_changes: [
        {
          address: 'module.compute.aws_instance.host',
          mode: 'managed',
          type: 'aws_instance',
          name: 'host',
          change: {
            actions: ['delete', 'create'],
            before: { instance_type: 't3.micro', ami: 'ami-old111111' },
            after: {
              instance_type: 't3.small',
              ami: 'ami-new222222',
              associate_public_ip_address: true,
              secret_internal_token: 'should-not-appear',
            },
            before_sensitive: {},
            after_sensitive: {},
            after_unknown: { id: true, public_ip: true },
          },
        },
      ],
    });

    const parsed = sanitizeTerraformShowJson(validShow, { isDestroyPlan: false });
    expect(parsed.changeSummary.counts.replace).toBe(1);
    expect(parsed.changeSummary.resources[0].replaceOrder).toBe('destroy-then-create');
    expect(parsed.changeSummary.resources[0].afterSummary).not.toHaveProperty('secret_internal_token');
    expect(parsed.riskFlags.some((r) => r.code === 'REPLACEMENT_DOWNTIME')).toBe(true);
    expect(parsed.riskFlags.some((r) => r.code === 'PUBLIC_IPV4_EXPOSURE')).toBe(true);

    // Unexpected resource fails closed
    const badResource = JSON.stringify({
      resource_changes: [
        {
          address: 'aws_nat_gateway.unexpected',
          mode: 'managed',
          type: 'aws_nat_gateway',
          name: 'unexpected',
          change: { actions: ['create'], after: {} },
        },
      ],
    });
    expect(() =>
      sanitizeTerraformShowJson(badResource, { isDestroyPlan: false }),
    ).toThrowError(UnsafePlanError);

    // Security-sensitive unknown attribute fails closed
    const badUnknown = JSON.stringify({
      resource_changes: [
        {
          address: 'aws_instance.host',
          mode: 'managed',
          type: 'aws_instance',
          name: 'host',
          change: {
            actions: ['create'],
            after: { instance_type: 't3.micro' },
            after_unknown: { iam_instance_profile: true },
          },
        },
      ],
    });
    expect(() =>
      sanitizeTerraformShowJson(badUnknown, { isDestroyPlan: false }),
    ).toThrowError(/iam_instance_profile/);
  });

  it('scrubs inherited AWS/TF secrets and redacts credentials in logs', () => {
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-do-not-leak';
    process.env.TF_CLI_ARGS = '-auto-approve';
    const env = buildIsolatedSubprocessEnv({ TF_IN_AUTOMATION: '1' });
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.TF_CLI_ARGS).toBeUndefined();
    expect(env.TF_IN_AUTOMATION).toBe('1');
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.TF_CLI_ARGS;

    const redacted = redactAwsOutput(
      'AccessKeyId: ASIAIOSFODNN7EXAMPLE aws_session_token=tok1234567890 secret-phrase-abc',
      ['secret-phrase-abc'],
    );
    expect(redacted).not.toContain('ASIAIOSFODNN7EXAMPLE');
    expect(redacted).not.toContain('tok1234567890');
    expect(redacted).not.toContain('secret-phrase-abc');
  });

  it('rejects wrong AWS account, disallowed IAM role, expired session, and missing S3 backend', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cred-'));
    tempDirs.push(tmp);
    const config = makeTempConfig(tmp);

    const makeCredPayload = (minutesOffset = 30) =>
      JSON.stringify({
        Version: 1,
        AccessKeyId: 'ASIATESTKEY123456789',
        SecretAccessKey: 'test-secret-access-key-value',
        SessionToken: 'test-session-token-value',
        Expiration: new Date(Date.now() + minutesOffset * 60_000).toISOString(),
      });

    // Account mismatch
    const mismatchRunner: CommandRunner = {
      exec: async (_bin, args) => {
        if (args[0] === 'configure') return { exitCode: 0, stdout: makeCredPayload(30), stderr: '' };
        if (args[0] === 'sts') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              UserId: 'AROA1',
              Account: '999988887777',
              Arn: 'arn:aws:iam::999988887777:role/DeployForgeTerraform',
            }),
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    await expect(
      verifyAwsProfileAndBackend({
        runner: mismatchRunner,
        config,
        profile: 'df-plan',
        region: 'ap-south-1',
        stateBucket: config.stateBucket,
      }),
    ).rejects.toThrowError(/does not match configured allowed account/);

    // Rejected role
    const badRoleRunner: CommandRunner = {
      exec: async (_bin, args) => {
        if (args[0] === 'configure') return { exitCode: 0, stdout: makeCredPayload(30), stderr: '' };
        if (args[0] === 'sts') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              UserId: 'AROA2',
              Account: '111122223333',
              Arn: 'arn:aws:iam::111122223333:role/UnauthorizedAdmin',
            }),
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    await expect(
      verifyAwsProfileAndBackend({
        runner: badRoleRunner,
        config,
        profile: 'df-plan',
        region: 'ap-south-1',
        stateBucket: config.stateBucket,
      }),
    ).rejects.toThrowError(AwsCredentialError);

    // Expired session (< 2 mins remaining)
    const expiredRunner: CommandRunner = {
      exec: async () => ({ exitCode: 0, stdout: makeCredPayload(0.5), stderr: '' }),
    };
    await expect(
      verifyAwsProfileAndBackend({
        runner: expiredRunner,
        config,
        profile: 'df-plan',
        region: 'ap-south-1',
        stateBucket: config.stateBucket,
      }),
    ).rejects.toThrowError(/expired/i);

    // Missing S3 backend bucket
    const missingBucketRunner: CommandRunner = {
      exec: async (_bin, args) => {
        if (args[0] === 'configure') return { exitCode: 0, stdout: makeCredPayload(30), stderr: '' };
        if (args[0] === 'sts') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              UserId: 'AROA3',
              Account: '111122223333',
              Arn: 'arn:aws:iam::111122223333:role/DeployForgeTerraform',
            }),
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: 'Not Found' };
      },
    };
    await expect(
      verifyAwsProfileAndBackend({
        runner: missingBucketRunner,
        config,
        profile: 'df-plan',
        region: 'ap-south-1',
        stateBucket: config.stateBucket,
      }),
    ).rejects.toThrowError(/bucket check failed/i);
  });

  it('executes non-destructive PLAN and DRIFT_CHECK without placing credentials in argv', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-proc-'));
    tempDirs.push(tmp);
    const config = makeTempConfig(tmp);

    const calls: Array<{ bin: string; args: readonly string[]; env?: Record<string, string | undefined> }> = [];
    const runner: CommandRunner = {
      exec: async (bin: string, args: readonly string[], opts?: CommandRunOptions): Promise<CommandRunResult> => {
        calls.push({ bin, args, env: opts?.env });
        if (bin === 'aws' && args[0] === 'configure') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              AccessKeyId: 'ASIATESTKEY123456789',
              SecretAccessKey: 'super-secret-aws-value',
              SessionToken: 'super-secret-session-token',
              Expiration: new Date(Date.now() + 30 * 60_000).toISOString(),
            }),
            stderr: '',
          };
        }
        if (bin === 'aws' && args[0] === 'sts') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              UserId: 'AROA3',
              Account: '111122223333',
              Arn: 'arn:aws:iam::111122223333:role/DeployForgeTerraform',
            }),
            stderr: '',
          };
        }
        if (bin === 'aws' && args[0] === 'ec2' && args[1] === 'describe-images') {
          return { exitCode: 0, stdout: 'ami-0123456789abcdef0\n', stderr: '' };
        }
        if (bin === 'aws' && args[0] === 's3api') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (bin === 'terraform' && args.includes('plan')) {
          const outArg = args.find((a) => a.startsWith('-out='));
          if (outArg) {
            fs.writeFileSync(outArg.slice('-out='.length), Buffer.from('mock-plan-bytes'));
          }
          // Exit code 2 indicates valid diff
          return { exitCode: 2, stdout: 'Plan: 1 to add', stderr: '' };
        }
        if (bin === 'terraform' && args.includes('show')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              terraform_version: '1.17.3',
              resource_changes: [
                {
                  address: 'module.networking.aws_vpc.this',
                  mode: 'managed',
                  type: 'aws_vpc',
                  name: 'this',
                  change: { actions: ['create'], after: { cidr_block: '10.20.0.0/16' } },
                },
              ],
            }),
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };

    const envState: Record<string, unknown> = {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      environmentName: 'aws-demo',
      stackId: '22222222-2222-4222-8222-222222222222',
      status: InfraEnvironmentStatus.PLANNING,
      accountId: '111122223333',
      region: 'ap-south-1',
      desiredConfigVersion: 1,
      desiredConfig: {
        environmentName: 'aws-demo',
        region: 'ap-south-1',
        availabilityZone: 'ap-south-1a',
        instanceType: 't3.micro',
        vpcCidr: '10.20.0.0/16',
        publicSubnetCidr: '10.20.1.0/24',
        rootVolumeSizeGb: 30,
        rootVolumeDeleteOnTermination: true,
        assignPublicIp: true,
        enableEcr: true,
        instanceProfileName: 'DeployForgeEC2Role',
        pinnedAmiId: null,
        estimatedDemoHours: 4,
        preflightAcknowledgements: {
          confirmedAccountAndBilling: true,
          confirmedServiceQuotas: true,
          acknowledgedCostAndUnknowns: true,
          operatorNotes: '',
        },
      },
      backendBucket: 'df-state-demo',
      stateLineage: null,
      stateSerial: null,
      lastAppliedAt: null,
      destroyedAt: null,
      driftDetected: false,
    };

    const createdPlans: unknown[] = [];
    const emittedEvents: Array<{ message: string }> = [];

    const mockPrisma = {
      infraOperation: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue({
          id: 'op-1',
          environmentId: envState.id,
          projectId: envState.projectId,
          requestedByUserId: 'user-1',
          type: InfraOperationType.PLAN,
          status: InfraOperationStatus.IN_PROGRESS,
          fencingToken: 'fence-1',
          environment: envState,
          plan: null,
        }),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({}),
      },
      infraEnvironment: {
        update: vi.fn().mockImplementation(async ({ data }) => {
          Object.assign(envState, data);
          return envState;
        }),
      },
      infraPlan: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        create: vi.fn().mockImplementation(async ({ data }) => {
          createdPlans.push(data);
          return data;
        }),
      },
      infraOperationEvent: {
        create: vi.fn().mockImplementation(async ({ data }) => {
          emittedEvents.push(data);
          return { ...data, seq: emittedEvents.length, level: DeploymentEventLevel.INFO };
        }),
      },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma),
    } as unknown as import('@deployforge/database').PrismaClient;

    const processor = new InfraValidationProcessor(
      mockPrisma,
      runner,
      config,
      async () => undefined,
    );

    await processor.processOperation({
      kind: 'INFRA_OPERATION',
      infraOperationId: 'op-1',
      environmentId: envState.id as string,
      projectId: envState.projectId as string,
      type: 'PLAN',
      fencingToken: 'fence-1',
    });

    expect(createdPlans).toHaveLength(1);
    const planRecord = createdPlans[0] as { intent: InfraPlanIntent; approvalStatus: InfraPlanApprovalStatus };
    expect(planRecord.intent).toBe(InfraPlanIntent.CREATE);
    expect(planRecord.approvalStatus).toBe(InfraPlanApprovalStatus.PENDING);

    // Ensure credentials never appeared in command arguments or persisted events
    for (const c of calls) {
      const joinedArgs = c.args.join(' ');
      expect(joinedArgs).not.toContain('super-secret-aws-value');
      expect(joinedArgs).not.toContain('super-secret-session-token');
      expect(joinedArgs).not.toContain('ASIATESTKEY123456789');
    }
    for (const ev of emittedEvents) {
      expect(ev.message).not.toContain('super-secret-aws-value');
      expect(ev.message).not.toContain('super-secret-session-token');
    }
    expect(calls.some((c) => c.bin === 'terraform' && c.args.includes('-lockfile=readonly'))).toBe(true);
    expect(calls.some((c) => c.bin === 'terraform' && c.args.includes('apply'))).toBe(false);
  });

  it('recovers abandoned APPLY leases into NEEDS_RECONCILIATION without retrying mutations', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-lease-'));
    tempDirs.push(tmp);
    const config = makeTempConfig(tmp);

    const envUpdates: unknown[] = [];
    const opUpdates: unknown[] = [];
    const mockPrisma = {
      infraOperation: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'op-crashed',
            environmentId: 'env-1',
            projectId: 'proj-1',
            type: InfraOperationType.APPLY,
            phase: 'TERRAFORM_APPLY',
            environment: { lastAppliedAt: null, destroyedAt: null },
          },
        ]),
        updateMany: vi.fn().mockImplementation(async ({ data }) => {
          opUpdates.push(data);
          return { count: 1 };
        }),
      },
      infraEnvironment: {
        update: vi.fn().mockImplementation(async ({ data }) => {
          envUpdates.push(data);
          return data;
        }),
      },
      infraOperationEvent: {
        create: vi.fn().mockResolvedValue({ seq: 1 }),
      },
    } as unknown as import('@deployforge/database').PrismaClient;

    const processor = new InfraValidationProcessor(
      mockPrisma,
      { exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }) },
      config,
      async () => undefined,
    );

    await processor.recoverAbandonedLeases();
    expect(opUpdates[0]).toMatchObject({
      status: InfraOperationStatus.FAILED,
      failureCode: 'INFRA_WORKER_LEASE_EXPIRED',
    });
    expect(envUpdates[0]).toMatchObject({
      status: InfraEnvironmentStatus.NEEDS_RECONCILIATION,
    });
  });

  it('allows aws_ssm_document and /32 SG HTTP ingress while rejecting 0.0.0.0/0', () => {
    const allowedPlan = JSON.stringify({
      resource_changes: [
        {
          address: 'aws_ssm_document.runtime',
          mode: 'managed',
          type: 'aws_ssm_document',
          name: 'runtime',
          change: {
            actions: ['create'],
            after: {
              name: 'df-demo-1234abcd-app-runtime',
              document_type: 'Command',
              document_format: 'JSON',
            },
            after_unknown: {},
          },
        },
        {
          address: 'aws_security_group.host',
          mode: 'managed',
          type: 'aws_security_group',
          name: 'host',
          change: {
            actions: ['update'],
            after: {
              ingress: [
                {
                  from_port: 80,
                  to_port: 80,
                  protocol: 'tcp',
                  cidr_blocks: ['203.0.113.42/32'],
                  ipv6_cidr_blocks: [],
                },
              ],
            },
            after_unknown: {},
          },
        },
      ],
    });

    const parsed = sanitizeTerraformShowJson(allowedPlan, { isDestroyPlan: false });
    expect(parsed.changeSummary.counts.create).toBe(1);
    expect(parsed.changeSummary.counts.update).toBe(1);
    expect(
      parsed.riskFlags.some(
        (r) => r.code === 'PUBLIC_IPV4_EXPOSURE' && r.severity === 'WARN',
      ),
    ).toBe(true);

    const openIngress = JSON.stringify({
      resource_changes: [
        {
          address: 'aws_security_group.host',
          mode: 'managed',
          type: 'aws_security_group',
          name: 'host',
          change: {
            actions: ['create'],
            after: {
              ingress: [
                {
                  from_port: 80,
                  to_port: 80,
                  protocol: 'tcp',
                  cidr_blocks: ['0.0.0.0/0'],
                  ipv6_cidr_blocks: [],
                },
              ],
            },
            after_unknown: {},
          },
        },
      ],
    });
    expect(() =>
      sanitizeTerraformShowJson(openIngress, { isDestroyPlan: false }),
    ).toThrowError(UnsafePlanError);
  });
});
