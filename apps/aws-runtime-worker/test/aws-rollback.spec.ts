import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AwsRuntimeProcessor } from '../src/aws-runtime-processor';
import type { CommandRunResult, CommandRunner } from '../src/command-runner';
import type { AwsRuntimeWorkerConfig } from '../src/config';
import { listEcrImageInventory } from '../src/ecr-inventory';

function makeConfig(baseDir: string): AwsRuntimeWorkerConfig {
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
    allowedRoleArns: ['arn:aws:sts::111122223333:assumed-role/DeployForgeRuntime/test'],
    awsConfigFile: cfgFile,
    awsSharedCredentialsFile: path.join(baseDir, 'aws-creds'),
    registryUrl: 'http://127.0.0.1:5000',
    allowedRepos: ['scorpion950/deployforge'],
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

function makeAwsMockRunner(options: { instanceState: 'running' | 'stopped'; ssmStatus?: string }): {
  runner: CommandRunner;
  calls: Array<{ cmd: string; args: readonly string[] }>;
} {
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const runner: CommandRunner = {
    exec: async (cmd, args): Promise<CommandRunResult> => {
      calls.push({ cmd, args });
      const key = `${args[0] || ''} ${args[1] || ''}`.trim();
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
      if (key === 'sts get-caller-identity') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            UserId: 'AROAXYZTEST1234',
            Account: '111122223333',
            Arn: 'arn:aws:sts::111122223333:assumed-role/DeployForgeRuntime/test',
          }),
          stderr: '',
        };
      }
      if (key === 'ec2 describe-instances') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-0abc123456789def0',
                    State: { Name: options.instanceState },
                    PublicIpAddress: options.instanceState === 'running' ? '203.0.113.10' : undefined,
                    PrivateIpAddress: '10.20.1.10',
                    IamInstanceProfile: {
                      Arn: 'arn:aws:iam::111122223333:instance-profile/DeployForgeEC2Role',
                    },
                    Tags: [
                      { Key: 'ManagedBy', Value: 'deployforge-infra-worker' },
                      { Key: 'ProjectId', Value: '11111111-1111-1111-1111-111111111111' },
                      { Key: 'StackId', Value: '22222222-2222-2222-2222-222222222222' },
                    ],
                  },
                ],
              },
            ],
          }),
          stderr: '',
        };
      }
      if (key === 'ec2 describe-instance-status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            InstanceStatuses: [
              { SystemStatus: { Status: 'ok' }, InstanceStatus: { Status: 'ok' } },
            ],
          }),
          stderr: '',
        };
      }
      if (key === 'ec2 describe-security-groups') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            SecurityGroups: [{ IpPermissions: [] }],
          }),
          stderr: '',
        };
      }
      if (key === 'ssm describe-instance-information') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            InstanceInformationList: [
              {
                PingStatus: options.ssmStatus ?? 'Online',
                AgentVersion: '3.3.2900.0',
              },
            ],
          }),
          stderr: '',
        };
      }
      if (key === 'ecr describe-repositories') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            repositories: [
              {
                repositoryName: 'df-demo-app',
                repositoryUri: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-app',
              },
            ],
          }),
          stderr: '',
        };
      }
      if (key === 'ecr get-authorization-token') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            authorizationData: [
              { authorizationToken: Buffer.from('AWS:ecr-ephemeral-token').toString('base64') },
            ],
          }),
          stderr: '',
        };
      }
      if (key === 'ecr describe-images') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            imageDetails: [
              {
                imageDigest: `sha256:${'a'.repeat(64)}`,
                imageTags: ['rel-prev'],
                imageSizeInBytes: 2048,
              },
              {
                imageDigest: `sha256:${'b'.repeat(64)}`,
                imageTags: ['rel-curr'],
                imageSizeInBytes: 2048,
              },
            ],
          }),
          stderr: '',
        };
      }
      if (key === 'ssm put-parameter' || key === 'ssm delete-parameter') {
        return { exitCode: 0, stdout: '{}', stderr: '' };
      }
      if (key === 'ssm send-command') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ Command: { CommandId: 'ssm-cmd-mock-1' } }),
          stderr: '',
        };
      }
      if (key === 'ssm get-command-invocation') {
        const isBootstrap = args.some((a) => a.includes('bootstrap_check'));
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Status: 'Success',
            StatusDetails: 'Success',
            StandardOutputContent: isBootstrap
              ? JSON.stringify({ ok: true, bootstrapVerified: true })
              : JSON.stringify({
                  ok: true,
                  bootstrapVerified: true,
                  action: 'deploy',
                  status: 'RUNNING',
                  generation: 3,
                  slot: 'BLUE',
                  containerId: 'cid-ec2-g3',
                  containerName: 'df-app-111111111111-g3',
                  httpStatus: 200,
                }),
            StandardErrorContent: '',
          }),
          stderr: '',
        };
      }
      if (cmd === 'skopeo') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
            config: { digest: `sha256:${'c'.repeat(64)}` },
            Architecture: 'amd64',
            Os: 'linux',
            LayersData: [{ Digest: `sha256:${'d'.repeat(64)}`, Size: 1024 }],
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  return { runner, calls };
}

describe('aws-runtime-worker rollback & ECR inventory guards', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('refuses AWS rollback safely when EC2 instance is stopped (never implicitly starting compute)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-awsrb-stop-'));
    dirs.push(tmp);
    const config = makeConfig(tmp);
    const { runner } = makeAwsMockRunner({ instanceState: 'stopped' });

    const projectId = '11111111-1111-1111-1111-111111111111';
    const runtimeId = '33333333-3333-3333-3333-333333333333';
    const opId = '44444444-4444-4444-4444-444444444444';
    const opUpdates: Array<Record<string, unknown>> = [];

    const mockPrisma = {
      runtimeOperation: {
        findUnique: async () => ({
          id: opId,
          runtimeId,
          projectId,
          target: 'AWS',
          type: 'ROLLBACK',
          status: 'QUEUED',
          active: true,
        }),
        findUniqueOrThrow: async () => ({
          id: opId,
          runtimeId,
          projectId,
          requestedByUserId: '55555555-5555-5555-5555-555555555555',
          target: 'AWS',
          type: 'ROLLBACK',
          status: 'IN_PROGRESS',
          correlationId: 'corr-1',
          targetGeneration: 3,
          expectedGeneration: 2,
          targetReleaseId: '66666666-6666-6666-6666-666666666666',
          cancelRequestedAt: null,
        }),
        updateMany: async () => ({ count: 1 }),
        update: async (arg: { data: Record<string, unknown> }) => {
          opUpdates.push(arg.data);
          return arg.data;
        },
      },
      applicationRuntime: {
        findUniqueOrThrow: async () => ({
          id: runtimeId,
          projectId,
          target: 'AWS',
          activeGeneration: 2,
          observedState: 'STOPPED',
        }),
        update: async () => ({}),
      },
      infraEnvironment: {
        findUnique: async () => ({
          id: 'env-1',
          projectId,
          stackId: '22222222-2222-2222-2222-222222222222',
          status: 'READY',
          verifiedRegion: 'ap-south-1',
          verifiedAccountId: '111122223333',
          observedResources: {
            instanceId: 'i-0abc123456789def0',
            securityGroupId: 'sg-12345',
            ssmDocumentName: 'df-doc',
            ecrRepositoryName: 'df-demo-app',
            ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-app',
          },
        }),
      },
      runtimeOperationEvent: { create: async () => ({ seq: 1 }) },
    } as unknown as Parameters<typeof AwsRuntimeProcessor['prototype']['processRuntimeOperationJob']>[never];

    const digestA = `sha256:${'a'.repeat(64)}`;
    const cfgDigest = `sha256:${'c'.repeat(64)}`;
    const layerDigest = `sha256:${'d'.repeat(64)}`;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/blobs/')) {
        return new Response(
          JSON.stringify({ architecture: 'amd64', os: 'linux' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
          config: { digest: cfgDigest, size: 128 },
          layers: [{ digest: layerDigest, size: 1024 }],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json',
            'docker-content-digest': digestA,
          },
        },
      );
    });

    const processor = new AwsRuntimeProcessor({
      prisma: mockPrisma as never,
      runner,
      config,
    });

    const res = await processor.processRuntimeOperationJob({
      kind: 'AWS_RUNTIME_OPERATION',
      runtimeOperationId: opId,
      runtimeId,
      projectId,
      type: 'ROLLBACK',
      expectedGeneration: 2,
    });

    expect(res.outcome).toBe('failed');
    const finalUpdate = opUpdates[opUpdates.length - 1]!;
    expect(finalUpdate.failureCode).toBe('AWS_EC2_NOT_RUNNING');
    expect(String(finalUpdate.failureMessage)).toContain('never starts stopped EC2 compute');
  });

  it('protects retained rollback-eligible release digests in ECR inventory until retired', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-awsecr-'));
    dirs.push(tmp);
    const config = makeConfig(tmp);
    const { runner } = makeAwsMockRunner({ instanceState: 'running' });

    const digestPrev = `sha256:${'a'.repeat(64)}`;
    const digestCurr = `sha256:${'b'.repeat(64)}`;

    const mockPrisma = {
      infraEnvironment: {
        findUniqueOrThrow: async () => ({
          id: 'env-1',
          region: 'ap-south-1',
          verifiedRegion: 'ap-south-1',
          verifiedAccountId: '111122223333',
          observedResources: {
            ecrRepositoryName: 'df-demo-app',
            ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-app',
          },
        }),
      },
      applicationRuntime: {
        findUnique: async () => ({
          observedState: 'RUNNING',
          activeImageDigest: digestCurr,
        }),
      },
      awsArtifactPublication: {
        findMany: async () => [
          {
            id: 'pub-1',
            artifactId: 'art-1',
            destinationDigest: digestPrev,
            artifact: { commitSha: '1111111111111111111111111111111111111111' },
          },
          {
            id: 'pub-2',
            artifactId: 'art-2',
            destinationDigest: digestCurr,
            artifact: { commitSha: '2222222222222222222222222222222222222222' },
          },
        ],
      },
      deploymentRelease: {
        findMany: async () => [
          { id: 'rel-1', generation: 1, imageDigest: digestPrev },
        ],
      },
    };

    const inventory = await listEcrImageInventory({
      prisma: mockPrisma as never,
      config,
      runner,
      projectId: '11111111-1111-1111-1111-111111111111',
      infraEnvironmentId: 'env-1',
    });

    const prevItem = inventory.images.find((i) => i.imageDigest === digestPrev)!;
    const currItem = inventory.images.find((i) => i.imageDigest === digestCurr)!;
    expect(currItem.protected).toBe(true);
    expect(currItem.ownership).toBe('ACTIVE_RUNTIME');
    expect(prevItem.protected).toBe(true);
    expect(prevItem.ownership).toBe('PRIOR_RECOVERY');
    expect(prevItem.protectionReason).toContain('retire the release rollback eligibility');
  });

  it('executes mocked AWS ROLLBACK reusing the verified ECR digest and creating + cleaning up transient SSM env parameters', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-awsrb-ok-'));
    dirs.push(tmp);
    const config = makeConfig(tmp);
    const { runner, calls } = makeAwsMockRunner({ instanceState: 'running' });

    const projectId = '11111111-1111-1111-1111-111111111111';
    const runtimeId = '33333333-3333-3333-3333-333333333333';
    const opId = '44444444-4444-4444-4444-444444444444';
    const digestA = `sha256:${'a'.repeat(64)}`;
    const releaseAId = '66666666-6666-6666-6666-666666666666';

    const txReleasesCreated: Array<Record<string, unknown>> = [];
    const opUpdates: Array<Record<string, unknown>> = [];
    const mockTx = {
      deploymentRelease: {
        updateMany: async () => ({ count: 1 }),
        create: async (arg: { data: Record<string, unknown> }) => {
          txReleasesCreated.push(arg.data);
          return arg.data;
        },
      },
      applicationRuntime: { update: async () => ({}) },
      webhookDeploymentIntent: { updateMany: async () => ({ count: 0 }) },
      runtimeOperation: { update: async () => ({}) },
      runtimeOperationEvent: { create: async () => ({ seq: 1 }) },
      deploymentRun: { updateMany: async () => ({ count: 0 }) },
      deploymentEvent: { create: async () => ({ seq: 1 }) },
    };

    const mockPrisma = {
      $transaction: async <T>(fn: (tx: typeof mockTx) => Promise<T>) => fn(mockTx),
      runtimeOperation: {
        findUnique: async () => ({
          id: opId,
          runtimeId,
          projectId,
          target: 'AWS',
          type: 'ROLLBACK',
          status: 'QUEUED',
        }),
        findUniqueOrThrow: async () => ({
          id: opId,
          runtimeId,
          projectId,
          requestedByUserId: '55555555-5555-5555-5555-555555555555',
          target: 'AWS',
          type: 'ROLLBACK',
          status: 'IN_PROGRESS',
          correlationId: 'corr-rb',
          targetGeneration: 3,
          expectedGeneration: 2,
          targetReleaseId: releaseAId,
          cancelRequestedAt: null,
          startedAt: new Date(),
        }),
        updateMany: async () => ({ count: 1 }),
        update: async (arg: { data: Record<string, unknown> }) => {
          opUpdates.push(arg.data);
          return arg.data;
        },
      },
      applicationRuntime: {
        findUniqueOrThrow: async () => ({
          id: runtimeId,
          projectId,
          target: 'AWS',
          activeGeneration: 2,
          nextGeneration: 3,
          activeSlot: 'GREEN',
          servingReleaseId: '77777777-7777-7777-7777-777777777777',
          observedState: 'RUNNING',
        }),
        update: async () => ({}),
      },
      infraEnvironment: {
        findUnique: async () => ({
          id: 'env-1',
          projectId,
          stackId: '22222222-2222-2222-2222-222222222222',
          status: 'READY',
          verifiedRegion: 'ap-south-1',
          verifiedAccountId: '111122223333',
          observedResources: {
            instanceId: 'i-0abc123456789def0',
            securityGroupId: 'sg-12345',
            ssmDocumentName: 'df-doc',
            ecrRepositoryName: 'df-demo-app',
            ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-app',
          },
        }),
      },
      deploymentRelease: {
        findFirst: async () => ({
          id: releaseAId,
          projectId,
          target: 'AWS',
          generation: 1,
          rollbackEligibility: 'ELIGIBLE',
          artifactId: 'art-1',
          preparedDeploymentId: 'prep-1',
          deploymentRunId: 'run-1',
          branch: 'main',
          commitSha: '1111111111111111111111111111111111111111',
          configVersion: 1,
          imageDigest: digestA,
          configSnapshot: {
            framework: 'NODE_SERVICE',
            repoRoot: '.',
            startCommand: 'node server.js',
            containerPort: 8080,
            healthCheckPath: '/health',
          },
          variableRefs: [{ variableId: 'v1', key: 'API_KEY', isSecret: false, version: 1 }],
        }),
      },
      buildArtifact: {
        findFirst: async () => ({
          id: 'art-1',
          projectId,
          retained: true,
          smokeTestStatus: 'PASSED',
          commitSha: '1111111111111111111111111111111111111111',
          imageRepository: 'df-demo-app',
          imageReference: `localhost:5050/df-demo-app@${digestA}`,
          imageDigest: digestA,
          scanResults: [{ policyOutcome: 'PASSED' }],
        }),
      },
      preparedDeployment: {
        findFirst: async () => ({
          id: 'prep-1',
          projectId,
          repoFullName: 'scorpion950/deployforge',
          branch: 'main',
          commitSha: '1111111111111111111111111111111111111111',
          configVersion: 1,
          configSnapshot: {
            framework: 'NODE_SERVICE',
            repoRoot: '.',
            startCommand: 'node server.js',
            containerPort: 8080,
            healthCheckPath: '/health',
          },
          variableRefs: [],
        }),
      },
      trustedRepository: { findFirst: async () => ({ id: 'tr-1', enabled: true }) },
      projectVariableRevision: {
        findUnique: async () => ({ plainValue: 'demo-nonsecret', isSecret: false }),
      },
      projectVariable: { findUnique: async () => null },
      awsArtifactPublication: {
        upsert: async () => ({
          id: 'pub-rb',
          ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-app',
          destinationDigest: digestA,
          destinationImageRef: `111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo-app@${digestA}`,
        }),
      },
      runtimeOperationEvent: { create: async () => ({ seq: 1 }) },
    };

    const cfgDigest = `sha256:${'c'.repeat(64)}`;
    const layerDigest = `sha256:${'d'.repeat(64)}`;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/blobs/')) {
        return new Response(
          JSON.stringify({ architecture: 'amd64', os: 'linux' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
          config: { digest: cfgDigest, size: 128 },
          layers: [{ digest: layerDigest, size: 1024 }],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.docker.distribution.manifest.v2+json',
            'docker-content-digest': digestA,
          },
        },
      );
    });

    const processor = new AwsRuntimeProcessor({
      prisma: mockPrisma as never,
      runner,
      config,
    });

    const res = await processor.processRuntimeOperationJob({
      kind: 'AWS_RUNTIME_OPERATION',
      runtimeOperationId: opId,
      runtimeId,
      projectId,
      type: 'ROLLBACK',
      expectedGeneration: 2,
    });

    expect(res.outcome).toBe('succeeded');
    if (res.outcome !== 'succeeded') throw new Error(JSON.stringify(opUpdates));
    expect(calls.some((c) => c.cmd === 'aws' && c.args[0] === 'ssm' && c.args[1] === 'put-parameter')).toBe(true);
    expect(calls.some((c) => c.cmd === 'aws' && c.args[0] === 'ssm' && c.args[1] === 'delete-parameter')).toBe(true);
    expect(calls.some((c) => c.cmd === 'aws' && c.args[0] === 'ssm' && c.args[1] === 'send-command')).toBe(true);
    expect(txReleasesCreated).toHaveLength(1);
    expect(txReleasesCreated[0]!.source).toBe('ROLLBACK');
    expect(txReleasesCreated[0]!.generation).toBe(3);
  });
});
