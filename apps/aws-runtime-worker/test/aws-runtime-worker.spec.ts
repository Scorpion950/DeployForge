import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AwsRuntimeCredentialError, verifyAwsRuntimeSession } from '../src/aws-session';
import type { CommandRunOptions, CommandRunResult, CommandRunner } from '../src/command-runner';
import { type AwsRuntimeWorkerConfig, redactAwsRuntimeOutput } from '../src/config';
import { deleteReviewedEcrImages, listEcrImageInventory } from '../src/ecr-inventory';
import { EcrPublishError, publishVerifiedArtifactToEcr } from '../src/ecr-publisher';
import { probePublicNginxEndpoint } from '../src/reachability-prober';
import { isSsmAgentVersionSupported } from '../src/ssm-runtime-client';

function makeTempConfig(baseDir: string): AwsRuntimeWorkerConfig {
  const cfgFile = path.join(baseDir, 'aws-config');
  fs.writeFileSync(cfgFile, '[profile df-runtime]\nregion = ap-south-1\n');

  return {
    nodeEnv: 'test',
    databaseUrl: 'postgresql://localhost/test',
    redisUrl: 'redis://127.0.0.1:6379',
    encryptionKey: Buffer.from(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'hex',
    ),
    awsInfraEnabled: true,
    awsRuntimeEnabled: true,
    defaultRegion: 'ap-south-1',
    allowedRegions: ['ap-south-1'],
    allowedAccountId: '111122223333',
    runtimeProfile: 'df-runtime',
    allowedRoleArns: ['arn:aws:iam::111122223333:role/DeployForgeRuntime'],
    awsConfigFile: cfgFile,
    awsSharedCredentialsFile: path.join(baseDir, 'aws-creds'),
    registryUrl: 'http://127.0.0.1:5000',
    allowedRepos: ['scorpion950/sample-app'],
    workDir: path.join(baseDir, 'work'),
    awsBin: 'aws',
    skopeoBin: 'skopeo',
    concurrency: 1,
    leaseMs: 30_000,
    lockDurationMs: 45_000,
    commandTimeoutMs: 60_000,
    reconcileIntervalMs: 15_000,
  };
}

describe('aws-runtime-worker unit controls', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('rejects expired AWS sessions, wrong accounts, and disallowed roles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-awssess-'));
    tempDirs.push(tmp);
    const config = makeTempConfig(tmp);

    const expiredRunner: CommandRunner = {
      async exec(): Promise<CommandRunResult> {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Version: 1,
            AccessKeyId: 'ASIATESTKEY123456789',
            SecretAccessKey: 'super-secret-value-xyz',
            SessionToken: 'super-session-token-xyz',
            Expiration: new Date(Date.now() + 30_000).toISOString(),
          }),
          stderr: '',
        };
      },
    };

    await expect(
      verifyAwsRuntimeSession({
        runner: expiredRunner,
        config,
        region: 'ap-south-1',
      }),
    ).rejects.toMatchObject({ code: 'AWS_SESSION_EXPIRED' });

    const mismatchRunner: CommandRunner = {
      async exec(_bin: string, args: readonly string[]): Promise<CommandRunResult> {
        if (args[0] === 'configure') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Version: 1,
              AccessKeyId: 'ASIATESTKEY123456789',
              SecretAccessKey: 'super-secret-value-xyz',
              SessionToken: 'super-session-token-xyz',
              Expiration: new Date(Date.now() + 30 * 60_000).toISOString(),
            }),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            UserId: 'AROAXYZ',
            Account: '999988887777',
            Arn: 'arn:aws:sts::999988887777:assumed-role/OtherRole/s',
          }),
          stderr: '',
        };
      },
    };

    await expect(
      verifyAwsRuntimeSession({
        runner: mismatchRunner,
        config,
        region: 'ap-south-1',
      }),
    ).rejects.toBeInstanceOf(AwsRuntimeCredentialError);
  });

  it('enforces SSM agent minimum version and redacts AWS tokens', () => {
    expect(isSsmAgentVersionSupported('3.3.2746.0')).toBe(true);
    expect(isSsmAgentVersionSupported('3.3.2900.1')).toBe(true);
    expect(isSsmAgentVersionSupported('3.2.2303.0')).toBe(false);

    const scrubbed = redactAwsRuntimeOutput(
      'AWS_SECRET_ACCESS_KEY=secret12345 ASIAIOSFODNN7EXAMPLE mySecretTokenVal',
      ['mySecretTokenVal'],
    );
    expect(scrubbed).not.toContain('ASIAIOSFODNN7EXAMPLE');
    expect(scrubbed).not.toContain('mySecretTokenVal');
  });

  it('rejects non-amd64 artifacts and conflicting ECR tags without host Docker socket', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ecrpub-'));
    tempDirs.push(tmp);
    const config = makeTempConfig(tmp);

    const session = {
      profile: 'df-runtime',
      accountId: '111122223333',
      arn: 'arn:aws:iam::111122223333:role/DeployForgeRuntime',
      region: 'ap-south-1',
      expirationIso: new Date(Date.now() + 1800_000).toISOString(),
      scopedAwsEnv: { AWS_REGION: 'ap-south-1' },
      secretsToRedact: [],
    };

    // 1) Incompatible arm64 source manifest rejected before calling AWS CLI
    let awsCalled = false;
    const armRunner: CommandRunner = {
      async exec(): Promise<CommandRunResult> {
        awsCalled = true;
        return { exitCode: 1, stdout: '', stderr: 'should not run' };
      },
    };

    const armDigest = 'sha256:' + 'a'.repeat(64);
    const armCfgDigest = 'sha256:' + 'b'.repeat(64);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/manifests/')) {
          return new Response(
            JSON.stringify({
              schemaVersion: 2,
              mediaType: 'application/vnd.oci.image.manifest.v1+json',
              config: { digest: armCfgDigest, size: 120 },
              layers: [{ digest: 'sha256:' + 'c'.repeat(64), size: 500 }],
            }),
            {
              status: 200,
              headers: { 'docker-content-digest': armDigest },
            },
          );
        }
        return new Response(JSON.stringify({ os: 'linux', architecture: 'arm64' }), {
          status: 200,
        });
      }),
    );

    await expect(
      publishVerifiedArtifactToEcr({
        config,
        runner: armRunner,
        session,
        sourceRepository: 'deployforge/proj1',
        sourceDigest: armDigest,
        commitSha: '1234567890abcdef1234567890abcdef12345678',
        artifactId: 'art12345',
        ecrRepositoryName: 'df-demo-proj1',
        ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-proj1',
        secretsToRedact: [],
      }),
    ).rejects.toMatchObject({ code: 'INCOMPATIBLE_IMAGE_ARCHITECTURE' });
    expect(awsCalled).toBe(false);

    // 2) Conflicting tag digest rejected with ECR_TAG_CONFLICT
    const amdDigest = 'sha256:' + 'd'.repeat(64);
    const amdCfgDigest = 'sha256:' + 'e'.repeat(64);
    const otherDigest = 'sha256:' + 'f'.repeat(64);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/manifests/')) {
          return new Response(
            JSON.stringify({
              schemaVersion: 2,
              mediaType: 'application/vnd.oci.image.manifest.v1+json',
              config: { digest: amdCfgDigest, size: 120 },
              layers: [{ digest: 'sha256:' + '1'.repeat(64), size: 500 }],
            }),
            { status: 200, headers: { 'docker-content-digest': amdDigest } },
          );
        }
        return new Response(JSON.stringify({ os: 'linux', architecture: 'amd64' }), {
          status: 200,
        });
      }),
    );

    const conflictRunner: CommandRunner = {
      async exec(
        _bin: string,
        args: readonly string[],
        _opts?: CommandRunOptions,
      ): Promise<CommandRunResult> {
        if (args.includes('get-authorization-token')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              authorizationData: [{ authorizationToken: 'QVdTOmVwaGVtZXJhbC10b2tlbg==' }],
            }),
            stderr: '',
          };
        }
        if (args.includes('describe-images')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              imageDetails: [{ imageDigest: otherDigest }],
            }),
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
      },
    };

    await expect(
      publishVerifiedArtifactToEcr({
        config,
        runner: conflictRunner,
        session,
        sourceRepository: 'deployforge/proj1',
        sourceDigest: amdDigest,
        commitSha: '1234567890abcdef1234567890abcdef12345678',
        artifactId: 'art12345',
        ecrRepositoryName: 'df-demo-proj1',
        ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-proj1',
        secretsToRedact: [],
      }),
    ).rejects.toBeInstanceOf(EcrPublishError);
  });

  it('distinguishes CLOSED_INGRESS vs private destination rejection in external probes', async () => {
    const closed = await probePublicNginxEndpoint({
      publicIp: '203.0.113.10',
      healthCheckPath: '/health',
      expectedReleaseMarker: 'rel-1',
      allowedIngressCidr: null,
    });
    expect(closed.reachabilityStatus).toBe('CLOSED_INGRESS');

    const privateDest = await probePublicNginxEndpoint({
      publicIp: '169.254.169.254',
      healthCheckPath: '/health',
      expectedReleaseMarker: 'rel-1',
      allowedIngressCidr: '198.51.100.10/32',
    });
    expect(privateDest.reachabilityStatus).toBe('UNREACHABLE');
    expect(privateDest.errorMessage).toMatch(/public unicast/i);
  });

  it('protects active and prior-recovery ECR digests from deletion', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ecrinv-'));
    tempDirs.push(tmp);
    const config = makeTempConfig(tmp);

    const activeDigest = 'sha256:' + 'a'.repeat(64);
    const recoveryDigest = 'sha256:' + 'b'.repeat(64);
    const oldDigest = 'sha256:' + 'c'.repeat(64);

    const mockPrisma = {
      infraEnvironment: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'env-1',
          region: 'ap-south-1',
          verifiedRegion: 'ap-south-1',
          accountId: '111122223333',
          verifiedAccountId: '111122223333',
          observedResources: {
            ecrRepositoryName: 'df-demo-proj1',
            ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-proj1',
          },
        }),
      },
      applicationRuntime: {
        findUnique: vi.fn().mockResolvedValue({
          activeImageDigest: activeDigest,
          observedState: 'RUNNING',
        }),
      },
      awsArtifactPublication: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'pub-2',
            artifactId: 'art-2',
            destinationDigest: activeDigest,
            artifact: { commitSha: '2'.repeat(40) },
          },
          {
            id: 'pub-1',
            artifactId: 'art-1',
            destinationDigest: recoveryDigest,
            artifact: { commitSha: '1'.repeat(40) },
          },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      deploymentRelease: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'rel-1',
            generation: 1,
            imageDigest: recoveryDigest,
          },
        ]),
      },
    } as unknown as import('@deployforge/database').PrismaClient;

    const invRunner: CommandRunner = {
      async exec(_bin: string, args: readonly string[]): Promise<CommandRunResult> {
        if (args[0] === 'configure') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Version: 1,
              AccessKeyId: 'ASIATESTKEY123456789',
              SecretAccessKey: 'super-secret-value-xyz',
              SessionToken: 'super-session-token-xyz',
              Expiration: new Date(Date.now() + 30 * 60_000).toISOString(),
            }),
            stderr: '',
          };
        }
        if (args[0] === 'sts') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              UserId: 'AROAXYZ',
              Account: '111122223333',
              Arn: 'arn:aws:iam::111122223333:role/DeployForgeRuntime',
            }),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            imageDetails: [
              { imageDigest: activeDigest, imageTags: ['df-act'], imageSizeInBytes: 1000 },
              { imageDigest: recoveryDigest, imageTags: ['df-rec'], imageSizeInBytes: 900 },
              { imageDigest: oldDigest, imageTags: ['df-old'], imageSizeInBytes: 800 },
            ],
          }),
          stderr: '',
        };
      },
    };

    const inventory = await listEcrImageInventory({
      prisma: mockPrisma,
      config,
      runner: invRunner,
      projectId: 'proj-1',
      infraEnvironmentId: 'env-1',
    });
    expect(inventory.images.find((i) => i.imageDigest === activeDigest)?.protected).toBe(true);
    expect(inventory.images.find((i) => i.imageDigest === recoveryDigest)?.protected).toBe(true);
    expect(inventory.images.find((i) => i.imageDigest === oldDigest)?.protected).toBe(false);

    await expect(
      deleteReviewedEcrImages({
        prisma: mockPrisma,
        config,
        runner: invRunner,
        projectId: 'proj-1',
        infraEnvironmentId: 'env-1',
        imageDigests: [activeDigest],
        confirmRepositoryName: 'df-demo-proj1',
      }),
    ).rejects.toThrowError(/protected/i);
  });
});
