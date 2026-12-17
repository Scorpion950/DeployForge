import * as crypto from 'node:crypto';
import type Redis from 'ioredis';
import {
  USER_NOTIFICATIONS_CHANNEL,
  redactMetadataJson,
} from '@deployforge/contracts';
import {
  DeployTarget,
  InfraEnvironmentStatus,
  MetricScope,
  MetricSource,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  type PrismaClient,
} from '@deployforge/database';
import { verifyAwsRuntimeSession } from './aws-session';
import type { CommandRunner } from './command-runner';
import { type AwsRuntimeWorkerConfig, redactAwsRuntimeOutput } from './config';

const CW_LEASE_KEY = 'df:telemetry:cloudwatch-lease';
const MAX_EVENTS_PER_BATCH = 25;
const MAX_BATCH_BYTES = 200_000;

interface CloudWatchMetricResultEntry {
  Id?: string;
  Timestamps?: string[];
  Values?: number[];
  StatusCode?: string;
}

export async function collectEc2CloudWatchMetrics(params: {
  prisma: PrismaClient;
  runner: CommandRunner;
  config: AwsRuntimeWorkerConfig;
  projectId: string;
  environmentId: string;
  region: string;
  expectedAccountId: string | null;
  instanceId: string;
  generation: number | null;
  slot: 'BLUE' | 'GREEN' | null;
  releaseMarker: string | null;
}): Promise<{ ok: boolean; samplesRecorded: number; error: string | null }> {
  const { config, runner, prisma } = params;
  if (!config.awsRuntimeEnabled || !config.cloudwatchMetricsEnabled) {
    return { ok: false, samplesRecorded: 0, error: 'CloudWatch metrics collection is disabled.' };
  }

  let session;
  try {
    session = await verifyAwsRuntimeSession({
      runner,
      config,
      region: params.region,
      expectedAccountId: params.expectedAccountId,
    });
  } catch (err) {
    const msg = redactAwsRuntimeOutput(err instanceof Error ? err.message : 'Session check failed');
    await prisma.infraEnvironment
      .update({
        where: { id: params.environmentId },
        data: { cloudwatchMetricsLastError: msg.slice(0, 300) },
      })
      .catch(() => undefined);
    return { ok: false, samplesRecorded: 0, error: msg };
  }

  const end = new Date();
  const start = new Date(end.getTime() - 15 * 60_000);
  const queries = [
    {
      Id: 'cpu',
      MetricStat: {
        Metric: {
          Namespace: 'AWS/EC2',
          MetricName: 'CPUUtilization',
          Dimensions: [{ Name: 'InstanceId', Value: params.instanceId }],
        },
        Period: 300,
        Stat: 'Average',
      },
      ReturnData: true,
    },
    {
      Id: 'net_in',
      MetricStat: {
        Metric: {
          Namespace: 'AWS/EC2',
          MetricName: 'NetworkIn',
          Dimensions: [{ Name: 'InstanceId', Value: params.instanceId }],
        },
        Period: 300,
        Stat: 'Sum',
      },
      ReturnData: true,
    },
    {
      Id: 'net_out',
      MetricStat: {
        Metric: {
          Namespace: 'AWS/EC2',
          MetricName: 'NetworkOut',
          Dimensions: [{ Name: 'InstanceId', Value: params.instanceId }],
        },
        Period: 300,
        Stat: 'Sum',
      },
      ReturnData: true,
    },
    {
      Id: 'status_failed',
      MetricStat: {
        Metric: {
          Namespace: 'AWS/EC2',
          MetricName: 'StatusCheckFailed',
          Dimensions: [{ Name: 'InstanceId', Value: params.instanceId }],
        },
        Period: 300,
        Stat: 'Maximum',
      },
      ReturnData: true,
    },
  ];

  const res = await runner.exec(
    config.awsBin,
    [
      'cloudwatch',
      'get-metric-data',
      '--region',
      session.region,
      '--start-time',
      start.toISOString(),
      '--end-time',
      end.toISOString(),
      '--scan-by',
      'TimestampDescending',
      '--metric-data-queries',
      JSON.stringify(queries),
      '--output',
      'json',
    ],
    { env: session.scopedAwsEnv, timeoutMs: 20_000 },
  );

  if (res.exitCode !== 0) {
    const safeErr = redactAwsRuntimeOutput(
      res.stderr || res.stdout || 'CloudWatch GetMetricData failed',
      session.secretsToRedact,
    ).slice(0, 300);
    await prisma.infraEnvironment
      .update({
        where: { id: params.environmentId },
        data: { cloudwatchMetricsLastError: safeErr },
      })
      .catch(() => undefined);
    return { ok: false, samplesRecorded: 0, error: safeErr };
  }

  let parsed: { MetricDataResults?: CloudWatchMetricResultEntry[] };
  try {
    parsed = JSON.parse(res.stdout) as { MetricDataResults?: CloudWatchMetricResultEntry[] };
  } catch {
    const parseErr = 'Invalid JSON returned from CloudWatch GetMetricData.';
    await prisma.infraEnvironment
      .update({
        where: { id: params.environmentId },
        data: { cloudwatchMetricsLastError: parseErr },
      })
      .catch(() => undefined);
    return { ok: false, samplesRecorded: 0, error: parseErr };
  }

  const byTimestamp = new Map<
    string,
    { cpu?: number; netIn?: number; netOut?: number; statusFailed?: boolean }
  >();

  for (const series of parsed.MetricDataResults ?? []) {
    const timestamps = series.Timestamps ?? [];
    const values = series.Values ?? [];
    for (let i = 0; i < Math.min(timestamps.length, values.length); i += 1) {
      const ts = timestamps[i];
      const val = values[i];
      if (!ts || typeof val !== 'number' || !Number.isFinite(val)) continue;
      const bucket = byTimestamp.get(ts) ?? {};
      if (series.Id === 'cpu') bucket.cpu = Number(val.toFixed(2));
      else if (series.Id === 'net_in') bucket.netIn = val;
      else if (series.Id === 'net_out') bucket.netOut = val;
      else if (series.Id === 'status_failed') bucket.statusFailed = val > 0;
      byTimestamp.set(ts, bucket);
    }
  }

  let inserted = 0;
  for (const [tsIso, sample] of Array.from(byTimestamp.entries()).slice(0, 6)) {
    const observedAt = new Date(tsIso);
    if (Number.isNaN(observedAt.getTime())) continue;
    const dup = await prisma.projectMetricSample.findFirst({
      where: {
        projectId: params.projectId,
        target: DeployTarget.AWS,
        source: MetricSource.CLOUDWATCH_EC2,
        observedAt,
      },
      select: { id: true },
    });
    if (dup) continue;

    await prisma.projectMetricSample.create({
      data: {
        projectId: params.projectId,
        target: DeployTarget.AWS,
        source: MetricSource.CLOUDWATCH_EC2,
        metricScope: MetricScope.EC2_HOST,
        generation: params.generation,
        slot: params.slot,
        releaseMarker: params.releaseMarker,
        cpuPercent: sample.cpu ?? null,
        networkInBytes: sample.netIn ?? null,
        networkOutBytes: sample.netOut ?? null,
        statusCheckFailed: sample.statusFailed ?? null,
        observedAt,
        intervalSec: 300,
      },
    });
    inserted += 1;
  }

  await prisma.infraEnvironment
    .update({
      where: { id: params.environmentId },
      data: {
        cloudwatchMetricsLastAt: new Date(),
        cloudwatchMetricsLastError: null,
      },
    })
    .catch(() => undefined);

  return { ok: true, samplesRecorded: inserted, error: null };
}

export async function exportRedactedCloudWatchLogs(params: {
  prisma: PrismaClient;
  runner: CommandRunner;
  config: AwsRuntimeWorkerConfig;
  projectId: string;
  environmentId: string;
  stackId: string;
  region: string;
  expectedAccountId: string | null;
  logGroupName: string;
  lastExportSeq: number;
  runtimeId: string | null;
}): Promise<{ ok: boolean; exportedCount: number; newSeq: number; error: string | null }> {
  const { config, runner, prisma } = params;
  if (!config.awsRuntimeEnabled || !config.cloudwatchLogsEnabled || !params.logGroupName) {
    return {
      ok: false,
      exportedCount: 0,
      newSeq: params.lastExportSeq,
      error: 'CloudWatch log shipping is disabled or missing an approved Terraform log group.',
    };
  }

  let session;
  try {
    session = await verifyAwsRuntimeSession({
      runner,
      config,
      region: params.region,
      expectedAccountId: params.expectedAccountId,
    });
  } catch (err) {
    const msg = redactAwsRuntimeOutput(err instanceof Error ? err.message : 'Session check failed');
    await prisma.infraEnvironment
      .update({
        where: { id: params.environmentId },
        data: { cloudwatchLastExportError: msg.slice(0, 300) },
      })
      .catch(() => undefined);
    return { ok: false, exportedCount: 0, newSeq: params.lastExportSeq, error: msg };
  }

  // Strictly export allowlisted, redacted control-plane lifecycle events — never auto-create groups or dump raw shell logs
  const events = params.runtimeId
    ? await prisma.runtimeOperationEvent.findMany({
        where: {
          runtimeId: params.runtimeId,
          seq: { gt: params.lastExportSeq },
        },
        orderBy: { seq: 'asc' },
        take: MAX_EVENTS_PER_BATCH,
      })
    : [];

  if (events.length === 0) {
    return { ok: true, exportedCount: 0, newSeq: params.lastExportSeq, error: null };
  }

  const shortProject = params.projectId.replace(/-/g, '').slice(0, 12);
  const shortStack = params.stackId.replace(/-/g, '').slice(0, 12);
  const logStreamName = `project-${shortProject}/stack-${shortStack}`;

  // Ensure stream exists inside the already Terraform-provisioned log group (ignore already-exists error)
  const createStreamRes = await runner.exec(
    config.awsBin,
    [
      'logs',
      'create-log-stream',
      '--region',
      session.region,
      '--log-group-name',
      params.logGroupName,
      '--log-stream-name',
      logStreamName,
    ],
    { env: session.scopedAwsEnv, timeoutMs: 12_000 },
  );
  if (
    createStreamRes.exitCode !== 0 &&
    !createStreamRes.stderr.includes('ResourceAlreadyExistsException')
  ) {
    const errMsg = redactAwsRuntimeOutput(
      createStreamRes.stderr || 'Failed to create CloudWatch log stream.',
      session.secretsToRedact,
    ).slice(0, 300);
    await prisma.infraEnvironment
      .update({
        where: { id: params.environmentId },
        data: { cloudwatchLastExportError: errMsg },
      })
      .catch(() => undefined);
    return { ok: false, exportedCount: 0, newSeq: params.lastExportSeq, error: errMsg };
  }

  let totalBytes = 0;
  let lastAcceptedSeq = params.lastExportSeq;
  const logEvents: Array<{ timestamp: number; message: string }> = [];

  for (const ev of events) {
    const payload = {
      seq: ev.seq,
      eventType: ev.type,
      level: ev.level,
      status: ev.status,
      phase: ev.phase,
      projectId: params.projectId,
      runtimeOperationId: ev.runtimeOperationId,
      message: redactAwsRuntimeOutput(ev.message, session.secretsToRedact).slice(0, 500),
      metadata: ev.metadata ? redactMetadataJson(ev.metadata, session.secretsToRedact) : null,
    };
    const serialized = JSON.stringify(payload);
    const byteLen = Buffer.byteLength(serialized, 'utf8') + 26;
    if (totalBytes + byteLen > MAX_BATCH_BYTES) break;
    totalBytes += byteLen;
    logEvents.push({
      timestamp: ev.createdAt.getTime(),
      message: serialized,
    });
    lastAcceptedSeq = ev.seq;
  }

  if (logEvents.length === 0) {
    return { ok: true, exportedCount: 0, newSeq: params.lastExportSeq, error: null };
  }

  const putEvents = (sequenceToken?: string) => {
    const args = [
      'logs',
      'put-log-events',
      '--region',
      session.region,
      '--log-group-name',
      params.logGroupName,
      '--log-stream-name',
      logStreamName,
      '--log-events',
      JSON.stringify(logEvents),
      '--output',
      'json',
    ];
    if (sequenceToken) {
      args.push('--sequence-token', sequenceToken);
    }
    return runner.exec(config.awsBin, args, {
      env: session.scopedAwsEnv,
      timeoutMs: 15_000,
    });
  };

  let putRes = await putEvents();
  if (putRes.exitCode !== 0 && /expectedSequenceToken|InvalidSequenceTokenException/i.test(putRes.stderr)) {
    const m = /expected(?:SequenceToken)?\s*(?:is|:)\s*([A-Za-z0-9]+)/i.exec(putRes.stderr);
    if (m?.[1]) {
      putRes = await putEvents(m[1]);
    }
  }

  if (putRes.exitCode !== 0) {
    const safeErr = redactAwsRuntimeOutput(
      putRes.stderr || putRes.stdout || 'CloudWatch PutLogEvents failed.',
      session.secretsToRedact,
    ).slice(0, 300);
    await prisma.infraEnvironment
      .update({
        where: { id: params.environmentId },
        data: { cloudwatchLastExportError: safeErr },
      })
      .catch(() => undefined);
    return { ok: false, exportedCount: 0, newSeq: params.lastExportSeq, error: safeErr };
  }

  await prisma.infraEnvironment
    .update({
      where: { id: params.environmentId },
      data: {
        cloudwatchLastExportSeq: lastAcceptedSeq,
        cloudwatchLastExportAt: new Date(),
        cloudwatchLastExportError: null,
      },
    })
    .catch(() => undefined);

  return { ok: true, exportedCount: logEvents.length, newSeq: lastAcceptedSeq, error: null };
}

export class AwsCloudWatchCollector {
  private readonly holderId = crypto.randomUUID();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly redis: Redis,
    private readonly runner: CommandRunner,
    private readonly config: AwsRuntimeWorkerConfig,
  ) {}

  async collectTick(): Promise<void> {
    if (
      !this.config.awsRuntimeEnabled ||
      (!this.config.cloudwatchMetricsEnabled && !this.config.cloudwatchLogsEnabled) ||
      this.redis.status !== 'ready'
    ) {
      return;
    }

    const acquired = await this.redis
      .set(CW_LEASE_KEY, this.holderId, 'PX', Math.max(20_000, (this.config.cloudwatchCollectionIntervalMs ?? 60_000) - 5_000), 'NX')
      .catch(() => null);
    if (acquired !== 'OK') {
      return;
    }

    const environments = await this.prisma.infraEnvironment.findMany({
      where: {
        status: InfraEnvironmentStatus.READY,
        OR: [{ cloudwatchMetricsEnabled: true }, { cloudwatchLogsEnabled: true }],
      },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
      },
      take: 20,
    });

    for (const env of environments) {
      const obs = (env.observedResources ?? {}) as { instanceId?: string | null };
      const awsRuntime = await this.prisma.applicationRuntime.findUnique({
        where: { projectId_target: { projectId: env.projectId, target: DeployTarget.AWS } },
      });

      if (env.cloudwatchMetricsEnabled && this.config.cloudwatchMetricsEnabled && obs.instanceId) {
        const res = await collectEc2CloudWatchMetrics({
          prisma: this.prisma,
          runner: this.runner,
          config: this.config,
          projectId: env.projectId,
          environmentId: env.id,
          region: env.verifiedRegion ?? env.region,
          expectedAccountId: env.verifiedAccountId ?? env.accountId,
          instanceId: obs.instanceId,
          generation: awsRuntime?.activeGeneration ?? null,
          slot: awsRuntime?.activeSlot ?? null,
          releaseMarker: awsRuntime?.activeReleaseMarker ?? null,
        });
        if (!res.ok && res.error) {
          await this.emitMonitoringIssueNotification(
            env.project.ownerId,
            env.projectId,
            env.project.name,
            `CloudWatch host metrics failed: ${res.error}`,
            `cw-metrics-err:${env.id}:${Math.floor(Date.now() / 3_600_000)}`,
          );
        }
      }

      if (
        env.cloudwatchLogsEnabled &&
        this.config.cloudwatchLogsEnabled &&
        env.cloudwatchLogGroupName
      ) {
        const res = await exportRedactedCloudWatchLogs({
          prisma: this.prisma,
          runner: this.runner,
          config: this.config,
          projectId: env.projectId,
          environmentId: env.id,
          stackId: env.stackId,
          region: env.verifiedRegion ?? env.region,
          expectedAccountId: env.verifiedAccountId ?? env.accountId,
          logGroupName: env.cloudwatchLogGroupName,
          lastExportSeq: env.cloudwatchLastExportSeq,
          runtimeId: awsRuntime?.id ?? null,
        });
        if (!res.ok && res.error) {
          await this.emitMonitoringIssueNotification(
            env.project.ownerId,
            env.projectId,
            env.project.name,
            `CloudWatch event export failed: ${res.error}`,
            `cw-logs-err:${env.id}:${Math.floor(Date.now() / 3_600_000)}`,
          );
        }
      }
    }
  }

  private async emitMonitoringIssueNotification(
    userId: string,
    projectId: string,
    projectName: string,
    message: string,
    dedupeKey: string,
  ): Promise<void> {
    try {
      const existing = await this.prisma.userNotification.findUnique({
        where: { userId_dedupeKey: { userId, dedupeKey } },
        select: { id: true },
      });
      if (existing) return;

      const created = await this.prisma.userNotification.create({
        data: {
          userId,
          projectId,
          severity: NotificationSeverity.WARNING,
          category: NotificationCategory.MONITORING_ISSUE,
          title: `${projectName} AWS CloudWatch monitoring issue`,
          message: message.slice(0, 500),
          linkPath: `/projects/${projectId}?tab=monitoring`,
          dedupeKey,
        },
      });
      if (this.redis.status === 'ready') {
        await this.redis
          .publish(
            USER_NOTIFICATIONS_CHANNEL,
            JSON.stringify({ userId, notificationId: created.id }),
          )
          .catch(() => undefined);
      }
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
      ) {
        // Never allow monitoring notifications to affect worker loop
      }
    }
  }
}
