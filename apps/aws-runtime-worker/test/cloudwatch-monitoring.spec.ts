import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectEc2CloudWatchMetrics, exportRedactedCloudWatchLogs } from '../src/cloudwatch-client';
import type { CommandRunResult, CommandRunner } from '../src/command-runner';
import type { AwsRuntimeWorkerConfig } from '../src/config';

function makeConfig(baseDir: string, overrides?: Partial<AwsRuntimeWorkerConfig>): AwsRuntimeWorkerConfig {
  const cfgFile = path.join(baseDir, 'aws-config');
  fs.writeFileSync(cfgFile, '[profile df-runtime]\nregion = ap-south-1\n');
  return {
    nodeEnv: 'test',
    databaseUrl: 'postgresql://localhost/test',
    redisUrl: 'redis://127.0.0.1:6379',
    encryptionKey: null,
    awsInfraEnabled: true,
    awsRuntimeEnabled: true,
    cloudwatchMetricsEnabled: true,
    cloudwatchLogsEnabled: true,
    cloudwatchLogRetentionDays: 7,
    cloudwatchCollectionIntervalMs: 60_000,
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
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AWS CloudWatch metrics & redacted log shipping (mocked AWS CLI)', () => {
  it('stays disabled when CloudWatch opt-in switches are false without invoking AWS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cw-off-'));
    tempDirs.push(dir);
    const exec = vi.fn<CommandRunner['exec']>();
    const prisma = {} as never;

    const metricsRes = await collectEc2CloudWatchMetrics({
      prisma,
      runner: { exec },
      config: makeConfig(dir, { cloudwatchMetricsEnabled: false }),
      projectId: '11111111-1111-4111-8111-111111111111',
      environmentId: '22222222-2222-4222-8222-222222222222',
      region: 'ap-south-1',
      expectedAccountId: '111122223333',
      instanceId: 'i-0123456789abcdef0',
      generation: 1,
      slot: 'BLUE',
      releaseMarker: 'df-rel-aws-g1',
    });
    expect(metricsRes.ok).toBe(false);
    expect(exec).not.toHaveBeenCalled();

    const logsRes = await exportRedactedCloudWatchLogs({
      prisma,
      runner: { exec },
      config: makeConfig(dir, { cloudwatchLogsEnabled: false }),
      projectId: '11111111-1111-4111-8111-111111111111',
      environmentId: '22222222-2222-4222-8222-222222222222',
      stackId: '33333333-3333-4333-8333-333333333333',
      region: 'ap-south-1',
      expectedAccountId: '111122223333',
      logGroupName: '/deployforge/demo/333333333333/events',
      lastExportSeq: 0,
      runtimeId: '44444444-4444-4444-8444-444444444444',
    });
    expect(logsRes.ok).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });

  it('collects partial EC2 host metrics cleanly and redacts secrets before CloudWatch Logs PutLogEvents without creating groups', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cw-on-'));
    tempDirs.push(dir);
    const createdSamples: unknown[] = [];
    const envUpdates: unknown[] = [];
    const sentLogBatches: string[] = [];

    const prisma = {
      projectMetricSample: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockImplementation(async (args) => {
          createdSamples.push(args.data);
          return { id: 'sample-1' };
        }),
      },
      infraEnvironment: {
        update: vi.fn().mockImplementation(async (args) => {
          envUpdates.push(args.data);
          return { id: args.where.id };
        }),
      },
      runtimeOperationEvent: {
        findMany: vi.fn().mockResolvedValue([
          {
            seq: 11,
            type: 'SSM_DISPATCHED',
            level: 'INFO',
            status: 'IN_PROGRESS',
            phase: 'STARTING',
            runtimeOperationId: '55555555-5555-4555-8555-555555555555',
            message: 'Deploy error with token=ghp_SecretToken99887766 and key=AKIATESTSECRET123456',
            metadata: { token: 'plaintext-should-vanish' },
            createdAt: new Date('2026-12-17T04:00:00Z'),
          },
        ]),
      },
    } as never;

    const runner: CommandRunner = {
      exec: async (_cmd, args): Promise<CommandRunResult> => {
        if (args[0] === 'configure') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              AccessKeyId: 'ASIATESTKEY123456789',
              SecretAccessKey: 'super-secret-value-xyz',
              SessionToken: 'super-session-token-xyz',
            }),
            stderr: '',
          };
        }
        if (args[0] === 'sts') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Account: '111122223333',
              UserId: 'AROAEXAMPLE',
              Arn: 'arn:aws:sts::111122223333:assumed-role/DeployForgeRuntime/test',
            }),
            stderr: '',
          };
        }
        if (args[0] === 'cloudwatch' && args[1] === 'get-metric-data') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              MetricDataResults: [
                {
                  Id: 'cpu',
                  Timestamps: ['2026-12-17T04:00:00Z'],
                  Values: [18.42],
                },
                {
                  Id: 'net_in',
                  Timestamps: ['2026-12-17T04:00:00Z'],
                  Values: [4096],
                },
                // Intentionally partial: net_out & status_failed omitted
              ],
            }),
            stderr: '',
          };
        }
        if (args[0] === 'logs' && args[1] === 'create-log-stream') {
          return { exitCode: 0, stdout: '{}', stderr: '' };
        }
        if (args[0] === 'logs' && args[1] === 'put-log-events') {
          const idx = args.indexOf('--log-events');
          if (idx >= 0) sentLogBatches.push(args[idx + 1]);
          return { exitCode: 0, stdout: JSON.stringify({ nextSequenceToken: 'tok-2' }), stderr: '' };
        }
        throw new Error(`Unexpected AWS CLI call: ${args.join(' ')}`);
      },
    };

    const metricsRes = await collectEc2CloudWatchMetrics({
      prisma,
      runner,
      config: makeConfig(dir),
      projectId: '11111111-1111-4111-8111-111111111111',
      environmentId: '22222222-2222-4222-8222-222222222222',
      region: 'ap-south-1',
      expectedAccountId: '111122223333',
      instanceId: 'i-0123456789abcdef0',
      generation: 2,
      slot: 'GREEN',
      releaseMarker: 'df-rel-aws-g2',
    });
    expect(metricsRes).toEqual({ ok: true, samplesRecorded: 1, error: null });
    expect(createdSamples[0]).toMatchObject({
      metricScope: 'EC2_HOST',
      cpuPercent: 18.42,
      networkInBytes: 4096,
      networkOutBytes: null,
    });

    const logsRes = await exportRedactedCloudWatchLogs({
      prisma,
      runner,
      config: makeConfig(dir),
      projectId: '11111111-1111-4111-8111-111111111111',
      environmentId: '22222222-2222-4222-8222-222222222222',
      stackId: '33333333-3333-4333-8333-333333333333',
      region: 'ap-south-1',
      expectedAccountId: '111122223333',
      logGroupName: '/deployforge/demo/333333333333/events',
      lastExportSeq: 0,
      runtimeId: '44444444-4444-4444-8444-444444444444',
    });
    expect(logsRes).toEqual({ ok: true, exportedCount: 1, newSeq: 11, error: null });
    expect(sentLogBatches).toHaveLength(1);
    expect(sentLogBatches[0]).not.toContain('ghp_SecretToken99887766');
    expect(sentLogBatches[0]).not.toContain('AKIATESTSECRET123456');
    expect(sentLogBatches[0]).not.toContain('plaintext-should-vanish');
  });
});
