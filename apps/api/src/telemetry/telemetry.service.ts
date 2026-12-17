import {
  BadRequestException,
  Inject,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  AWS_RUNTIME_WORKER_HEARTBEAT_KEY,
  type ApiLatencyStatsDto,
  type CloudWatchMonitoringStatusDto,
  type DeploymentPeriodStatsDto,
  INFRA_WORKER_HEARTBEAT_KEY,
  type MonitoringReleaseMarkerDto,
  type MonitoringTimeRange,
  type OperatorOverviewResponseDto,
  type ProjectMetricSampleDto,
  type ProjectMonitoringResponseDto,
  type UpdateMonitoringPreferencesInput,
  WORKER_HEARTBEAT_KEY,
  type WorkerHealthSummaryDto,
  redactSensitiveText,
} from '@deployforge/contracts';
import {
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  DeploymentReleaseStatus,
  DeploymentRunStatus,
  DeployTarget,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  InfraPlanApprovalStatus,
  NotificationCategory,
  NotificationSeverity,
  RuntimeDesiredState,
  type ProjectMetricSample,
} from '@deployforge/database';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { loadAppConfig } from '../config/app-config';
import { DeploymentsService } from '../deployments/deployments.service';
import { RuntimeService } from '../deployments/runtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProjectsService } from '../projects/projects.service';
import { QueueService } from '../queue/queue.service';

interface HistogramTotals {
  requestCount: number;
  errorCount: number;
  le10ms: number;
  le25ms: number;
  le50ms: number;
  le100ms: number;
  le250ms: number;
  le500ms: number;
  le1000ms: number;
  le2500ms: number;
  gt2500ms: number;
}

const HISTOGRAM_BOUNDS: Array<[keyof Omit<HistogramTotals, 'requestCount' | 'errorCount'>, number]> = [
  ['le10ms', 10],
  ['le25ms', 25],
  ['le50ms', 50],
  ['le100ms', 100],
  ['le250ms', 250],
  ['le500ms', 500],
  ['le1000ms', 1000],
  ['le2500ms', 2500],
  ['gt2500ms', 5000],
];

function percentileFromHistogram(totals: HistogramTotals, q: number): number | null {
  if (totals.requestCount <= 0) return null;
  const targetRank = Math.ceil(totals.requestCount * q);
  let cumulative = 0;
  for (const [key, upperMs] of HISTOGRAM_BOUNDS) {
    cumulative += totals[key];
    if (cumulative >= targetRank) {
      return upperMs;
    }
  }
  return 5000;
}

function downsampleSamples(
  samples: ProjectMetricSample[],
  maxPoints: number,
): ProjectMetricSampleDto[] {
  const mapped: ProjectMetricSampleDto[] = samples.map((s) => ({
    id: s.id,
    target: s.target,
    source: s.source,
    metricScope: s.metricScope,
    generation: s.generation,
    slot: s.slot,
    releaseMarker: s.releaseMarker,
    cpuPercent: s.cpuPercent,
    memoryUsedBytes: s.memoryUsedBytes !== null ? s.memoryUsedBytes.toString() : null,
    memoryLimitBytes: s.memoryLimitBytes !== null ? s.memoryLimitBytes.toString() : null,
    networkInBytes: s.networkInBytes,
    networkOutBytes: s.networkOutBytes,
    healthOk: s.healthOk,
    healthHttpStatus: s.healthHttpStatus,
    restartCount: s.restartCount,
    statusCheckFailed: s.statusCheckFailed,
    observedAt: s.observedAt.toISOString(),
    intervalSec: s.intervalSec,
  }));

  if (mapped.length <= maxPoints) return mapped;
  const step = Math.ceil(mapped.length / maxPoints);
  const reduced: ProjectMetricSampleDto[] = [];
  for (let i = 0; i < mapped.length; i += step) {
    reduced.push(mapped[i]);
  }
  if (reduced[reduced.length - 1]?.id !== mapped[mapped.length - 1]?.id) {
    reduced.push(mapped[mapped.length - 1]);
  }
  return reduced;
}

@Injectable()
export class TelemetryService implements OnModuleInit, OnModuleDestroy {
  private workerWatchTimer: NodeJS.Timeout | null = null;
  private startedAtMs = Date.now();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProjectsService) private readonly projectsService: ProjectsService,
    @Inject(QueueService) private readonly queueService: QueueService,
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(NotificationsService) private readonly notificationsService: NotificationsService,
    @Inject(DeploymentsService) private readonly deploymentsService: DeploymentsService,
    @Inject(RuntimeService) private readonly runtimeService: RuntimeService,
  ) {}

  onModuleInit(): void {
    this.startedAtMs = Date.now();
    this.workerWatchTimer = setInterval(() => {
      void this.checkWorkerOfflineAlerts().catch(() => undefined);
    }, 60_000);
    this.workerWatchTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.workerWatchTimer) {
      clearInterval(this.workerWatchTimer);
      this.workerWatchTimer = null;
    }
  }

  private async checkWorkerOfflineAlerts(): Promise<void> {
    if (Date.now() - this.startedAtMs < 90_000) return;
    const lock = await this.queueService.acquireShortLock('df:telemetry:worker-watch', 50_000);
    if (!lock) return;

    const health = await this.queueService.checkHealth();
    if (health.redis !== 'up') return;

    const hb = await this.queueService.getRedisJson<{ lastBeatAt?: string }>(WORKER_HEARTBEAT_KEY);
    const beatMs = hb?.lastBeatAt ? new Date(hb.lastBeatAt).getTime() : 0;
    const isOffline = !hb || !beatMs || Date.now() - beatMs > 120_000;
    if (isOffline) {
      const hourBucket = Math.floor(Date.now() / 3_600_000);
      await this.notificationsService.notifyOperators({
        severity: NotificationSeverity.CRITICAL,
        category: NotificationCategory.WORKER_OFFLINE,
        title: 'Primary deployment worker heartbeat missing',
        message:
          'No heartbeat received from the primary build/runtime worker in the last 120s. Existing running apps continue serving via Nginx.',
        linkPath: '/operator',
        dedupeKey: `worker-offline:worker:${hourBucket}`,
      });
    }
  }

  private buildCloudWatchStatus(
    env: {
      region: string;
      cloudwatchMetricsEnabled: boolean;
      cloudwatchLogsEnabled: boolean;
      cloudwatchLogGroupName: string | null;
      cloudwatchLogRetentionDays: number | null;
      cloudwatchLastExportSeq: number;
      cloudwatchLastExportAt: Date | null;
      cloudwatchLastExportError: string | null;
      cloudwatchMetricsLastAt: Date | null;
      cloudwatchMetricsLastError: string | null;
      observedResources: unknown;
    } | null,
    isOperator: boolean,
  ): CloudWatchMonitoringStatusDto {
    const cfg = loadAppConfig();
    const obs = (env?.observedResources ?? {}) as { instanceId?: string | null };
    const region = env?.region || cfg.infra.defaultRegion;
    const consoleLogsUrl =
      isOperator && env?.cloudwatchLogGroupName
        ? `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/${encodeURIComponent(env.cloudwatchLogGroupName)}`
        : null;
    const consoleMetricsUrl =
      isOperator && obs.instanceId
        ? `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#InstanceDetails:instanceId=${encodeURIComponent(obs.instanceId)}`
        : null;

    return {
      metricsOptInEnvEnabled: cfg.observability.cloudwatchMetricsEnabled,
      logsOptInEnvEnabled: cfg.observability.cloudwatchLogsEnabled,
      environmentMetricsEnabled: env?.cloudwatchMetricsEnabled ?? false,
      environmentLogsEnabled: env?.cloudwatchLogsEnabled ?? false,
      logGroupName: env?.cloudwatchLogGroupName ?? null,
      logRetentionDays: env?.cloudwatchLogRetentionDays ?? null,
      lastExportSeq: env?.cloudwatchLastExportSeq ?? 0,
      lastExportAt: env?.cloudwatchLastExportAt?.toISOString() ?? null,
      lastExportError: env?.cloudwatchLastExportError
        ? redactSensitiveText(env.cloudwatchLastExportError)
        : null,
      lastMetricsAt: env?.cloudwatchMetricsLastAt?.toISOString() ?? null,
      lastMetricsError: env?.cloudwatchMetricsLastError
        ? redactSensitiveText(env.cloudwatchMetricsLastError)
        : null,
      consoleLogsUrl,
      consoleMetricsUrl,
    };
  }

  async getProjectMonitoring(params: {
    userId: string;
    projectId: string;
    target: DeployTarget;
    range: MonitoringTimeRange;
  }): Promise<ProjectMonitoringResponseDto> {
    await this.projectsService.findOneForOwner(params.userId, params.projectId);
    const user = await this.prisma.user.findUnique({
      where: { id: params.userId },
      select: { role: true, email: true },
    });
    const isOperator = user ? this.authService.isUserOperator(user) : false;

    const hours = params.range === '24h' ? 24 : 1;
    const now = new Date();
    const since = new Date(now.getTime() - hours * 3_600_000);

    const [runtimeDetail, runs, rawSamples, releases, incidents, infraEnv] = await Promise.all([
      this.runtimeService.getRuntimeDetail(params.userId, params.projectId, params.target),
      this.prisma.deploymentRun.findMany({
        where: { projectId: params.projectId, target: params.target },
        orderBy: { createdAt: 'desc' },
        take: 1,
      }),
      this.prisma.projectMetricSample.findMany({
        where: {
          projectId: params.projectId,
          target: params.target,
          observedAt: { gte: since },
        },
        orderBy: { observedAt: 'asc' },
        take: 600,
      }),
      this.prisma.deploymentRelease.findMany({
        where: {
          projectId: params.projectId,
          target: params.target,
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'asc' },
        take: 25,
      }),
      this.prisma.auditLog.findMany({
        where: {
          projectId: params.projectId,
          occurredAt: { gte: since },
          OR: [
            { outcome: { in: [AuditOutcome.FAILED, AuditOutcome.BLOCKED] } },
            { action: { in: ['ROLLBACK_SUCCEEDED', 'AUTO_RECOVERY_TRIGGERED'] } },
          ],
        },
        orderBy: { seq: 'desc' },
        take: 15,
      }),
      params.target === DeployTarget.AWS
        ? this.prisma.infraEnvironment.findUnique({ where: { projectId: params.projectId } })
        : Promise.resolve(null),
    ]);

    const runtime = runtimeDetail.runtime;
    const servingRelease = runtimeDetail.servingRelease ?? null;
    const latestAttemptRun = runs[0]
      ? await this.deploymentsService.getRunDetail(params.userId, params.projectId, runs[0].id).then((d) => d.run)
      : null;

    let consecutiveHealthFailures = 0;
    for (let i = rawSamples.length - 1; i >= 0; i -= 1) {
      if (rawSamples[i].healthOk === false) consecutiveHealthFailures += 1;
      else if (rawSamples[i].healthOk === true) break;
    }

    const latestSampleWithRestarts = [...rawSamples]
      .reverse()
      .find((s) => typeof s.restartCount === 'number');
    const restartCount = latestSampleWithRestarts?.restartCount ?? 0;

    const uptimeSeconds =
      runtime?.observedState === AppRuntimeState.RUNNING && servingRelease?.activatedAt
        ? Math.max(0, Math.round((now.getTime() - new Date(servingRelease.activatedAt).getTime()) / 1000))
        : null;

    const cw = this.buildCloudWatchStatus(infraEnv, isOperator);
    let monitoringState: ProjectMonitoringResponseDto['monitoringState'] = 'NO_DATA';
    let monitoringMessage = 'No runtime deployed on this target yet.';

    if (
      runtime &&
      (runtime.desiredState === RuntimeDesiredState.STOPPED ||
        runtime.observedState === AppRuntimeState.STOPPED ||
        runtime.observedState === AppRuntimeState.REMOVED)
    ) {
      monitoringState = 'PAUSED_STOPPED';
      monitoringMessage = 'Application is stopped; health alerts and sampling are paused.';
    } else if (params.target === DeployTarget.AWS) {
      if (!cw.metricsOptInEnvEnabled && !cw.logsOptInEnvEnabled) {
        monitoringState = 'CLOUDWATCH_DISABLED';
        monitoringMessage =
          'CloudWatch metrics and lifecycle log shipping are disabled by default (CLOUDWATCH_METRICS_ENABLED=false). Local Mode telemetry operates independently.';
      } else if (infraEnv?.cloudwatchMetricsLastError || infraEnv?.cloudwatchLastExportError) {
        monitoringState = 'CLOUDWATCH_ERROR';
        monitoringMessage =
          cw.lastMetricsError ||
          cw.lastExportError ||
          'CloudWatch telemetry collection reported an error; runtime state remains independent.';
      } else if (rawSamples.length > 0) {
        monitoringState = 'COLLECTING';
        monitoringMessage =
          'Collecting EC2 host metrics from CloudWatch (host CPU and network bytes are distinct from container memory).';
      } else if (runtime?.observedState === AppRuntimeState.RUNNING) {
        monitoringState = 'NO_DATA';
        monitoringMessage = cw.environmentMetricsEnabled
          ? 'Waiting for first CloudWatch EC2 metric interval.'
          : 'Enable EC2 CloudWatch metrics below to chart host CPU and network telemetry.';
      }
    } else if (runtime?.observedState === AppRuntimeState.RUNNING || runtime?.observedState === AppRuntimeState.UNHEALTHY) {
      if (!runtimeDetail.runtimeRunnerAvailable) {
        monitoringState = 'UNAVAILABLE';
        monitoringMessage = 'Local runtime-runner is offline; container metrics are temporarily unavailable.';
      } else if (rawSamples.length > 0) {
        monitoringState = 'COLLECTING';
        monitoringMessage = 'Collecting isolated container CPU, memory, and Nginx route checks every interval.';
      } else {
        monitoringState = 'NO_DATA';
        monitoringMessage = 'Waiting for the background collector to record the first container sample.';
      }
    }

    const releaseMarkers: MonitoringReleaseMarkerDto[] = releases.map((r) => ({
      releaseId: r.id,
      generation: r.generation,
      slot: r.slot,
      releaseMarker: r.releaseMarker,
      shortSha: r.commitSha.slice(0, 7),
      status: r.status,
      source: r.source,
      occurredAt: (r.activatedAt ?? r.createdAt).toISOString(),
    }));

    return {
      projectId: params.projectId,
      target: params.target,
      range: params.range,
      monitoringState,
      monitoringMessage,
      servingRelease,
      latestAttemptRun,
      runtime,
      uptimeSeconds,
      consecutiveHealthFailures,
      restartCount,
      samples: downsampleSamples(rawSamples, 60),
      releaseMarkers,
      recentIncidents: incidents.map((row) => this.auditService.toDto(row, true)),
      cloudwatch: cw,
      collectedAt: now.toISOString(),
    };
  }

  async updateCloudWatchPreferences(
    userId: string,
    projectId: string,
    input: UpdateMonitoringPreferencesInput,
  ): Promise<CloudWatchMonitoringStatusDto> {
    const project = await this.projectsService.findOneForOwner(userId, projectId);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, email: true },
    });
    const isOperator = user ? this.authService.isUserOperator(user) : false;

    const env = await this.prisma.infraEnvironment.findUnique({ where: { projectId } });
    if (!env || env.status === InfraEnvironmentStatus.DESTROYED) {
      throw new BadRequestException({
        code: 'INFRA_ENVIRONMENT_REQUIRED',
        message: 'Provision an AWS infrastructure environment before configuring CloudWatch observability.',
      });
    }

    if (input.cloudwatchLogsEnabled === true && !env.cloudwatchLogGroupName) {
      throw new BadRequestException({
        code: 'CLOUDWATCH_LOG_GROUP_REQUIRED',
        message:
          'No Terraform-approved CloudWatch Log Group exists on this environment. Enable CloudWatch Logs in Infrastructure config and apply an approved plan first.',
      });
    }

    const updated = await this.prisma.infraEnvironment.update({
      where: { id: env.id },
      data: {
        ...(input.cloudwatchMetricsEnabled !== undefined
          ? { cloudwatchMetricsEnabled: input.cloudwatchMetricsEnabled }
          : {}),
        ...(input.cloudwatchLogsEnabled !== undefined
          ? { cloudwatchLogsEnabled: input.cloudwatchLogsEnabled }
          : {}),
      },
    });

    await this.auditService.record({
      actorUserId: userId,
      actorType: isOperator ? AuditActorType.OPERATOR : AuditActorType.USER,
      actorLabel: user?.email ?? userId,
      projectId,
      projectName: project.name,
      target: DeployTarget.AWS,
      environmentId: env.id,
      action: 'CLOUDWATCH_PREFERENCES_UPDATED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: `Updated CloudWatch toggles (metrics=${updated.cloudwatchMetricsEnabled}, logs=${updated.cloudwatchLogsEnabled}).`,
      correlationId: env.id,
      metadata: {
        cloudwatchMetricsEnabled: updated.cloudwatchMetricsEnabled,
        cloudwatchLogsEnabled: updated.cloudwatchLogsEnabled,
      },
    });

    return this.buildCloudWatchStatus(updated, isOperator);
  }

  async getOperatorOverview(range: MonitoringTimeRange): Promise<OperatorOverviewResponseDto> {
    const cfg = loadAppConfig();
    const hours = range === '24h' ? 24 : 1;
    const now = new Date();
    const since = new Date(now.getTime() - hours * 3_600_000);

    const [
      pgHealthy,
      queueStatus,
      latencyBuckets,
      queues,
      workerHb,
      infraHb,
      awsHb,
      readyEnvs,
      pendingPlans,
      driftedEnvs,
      activeInfraOps,
      needsReconEnvs,
      recentRuns,
      recentReleases,
      cwEnvs,
    ] = await Promise.all([
      this.prisma.isHealthy(),
      this.queueService.checkHealth(),
      this.prisma.apiRequestMetricBucket.findMany({ where: { bucketStart: { gte: since } } }),
      this.queueService.getQueuesSnapshot(),
      this.queueService.getRedisJson<{
        lastBeatAt?: string;
        currentJobId?: string | null;
        currentJobName?: string | null;
      }>(WORKER_HEARTBEAT_KEY),
      this.queueService.getRedisJson<{
        lastBeatAt?: string;
        currentJobId?: string | null;
        currentJobName?: string | null;
      }>(INFRA_WORKER_HEARTBEAT_KEY),
      this.queueService.getRedisJson<{
        aliveAt?: string;
        awsInfraEnabled?: boolean;
        awsRuntimeEnabled?: boolean;
      }>(AWS_RUNTIME_WORKER_HEARTBEAT_KEY),
      this.prisma.infraEnvironment.count({ where: { status: InfraEnvironmentStatus.READY } }),
      this.prisma.infraPlan.count({ where: { approvalStatus: InfraPlanApprovalStatus.PENDING } }),
      this.prisma.infraEnvironment.count({ where: { driftDetected: true } }),
      this.prisma.infraOperation.count({
        where: { status: { in: [InfraOperationStatus.QUEUED, InfraOperationStatus.IN_PROGRESS] } },
      }),
      this.prisma.infraEnvironment.count({
        where: { status: InfraEnvironmentStatus.NEEDS_RECONCILIATION },
      }),
      this.prisma.deploymentRun.findMany({
        where: { createdAt: { gte: since } },
        select: {
          target: true,
          status: true,
          createdAt: true,
          finishedAt: true,
        },
        take: 2000,
      }),
      this.prisma.deploymentRelease.findMany({
        where: {
          createdAt: { gte: since },
          OR: [
            { status: DeploymentReleaseStatus.ROLLED_BACK },
            { source: { in: ['ROLLBACK', 'AUTO_RECOVERY'] } },
          ],
        },
        select: { target: true },
        take: 1000,
      }),
      this.prisma.infraEnvironment.findMany({
        where: { OR: [{ cloudwatchMetricsEnabled: true }, { cloudwatchLogsEnabled: true }] },
        select: {
          cloudwatchLastExportError: true,
          cloudwatchMetricsLastError: true,
        },
      }),
    ]);

    // Aggregate API latency histogram without averaging percentiles
    const totals: HistogramTotals = {
      requestCount: 0,
      errorCount: 0,
      le10ms: 0,
      le25ms: 0,
      le50ms: 0,
      le100ms: 0,
      le250ms: 0,
      le500ms: 0,
      le1000ms: 0,
      le2500ms: 0,
      gt2500ms: 0,
    };
    const byRoute = new Map<string, HistogramTotals>();
    for (const b of latencyBuckets) {
      totals.requestCount += b.requestCount;
      totals.errorCount += b.errorCount;
      totals.le10ms += b.le10ms;
      totals.le25ms += b.le25ms;
      totals.le50ms += b.le50ms;
      totals.le100ms += b.le100ms;
      totals.le250ms += b.le250ms;
      totals.le500ms += b.le500ms;
      totals.le1000ms += b.le1000ms;
      totals.le2500ms += b.le2500ms;
      totals.gt2500ms += b.gt2500ms;

      const r = byRoute.get(b.routeTemplate) ?? {
        requestCount: 0,
        errorCount: 0,
        le10ms: 0,
        le25ms: 0,
        le50ms: 0,
        le100ms: 0,
        le250ms: 0,
        le500ms: 0,
        le1000ms: 0,
        le2500ms: 0,
        gt2500ms: 0,
      };
      r.requestCount += b.requestCount;
      r.errorCount += b.errorCount;
      r.le10ms += b.le10ms;
      r.le25ms += b.le25ms;
      r.le50ms += b.le50ms;
      r.le100ms += b.le100ms;
      r.le250ms += b.le250ms;
      r.le500ms += b.le500ms;
      r.le1000ms += b.le1000ms;
      r.le2500ms += b.le2500ms;
      r.gt2500ms += b.gt2500ms;
      byRoute.set(b.routeTemplate, r);
    }

    const apiLatency: ApiLatencyStatsDto = {
      range,
      sampleCount: totals.requestCount,
      errorCount: totals.errorCount,
      errorRatePercent:
        totals.requestCount > 0
          ? Number(((totals.errorCount / totals.requestCount) * 100).toFixed(2))
          : 0,
      p50Ms: percentileFromHistogram(totals, 0.5),
      p95Ms: percentileFromHistogram(totals, 0.95),
      p99Ms: percentileFromHistogram(totals, 0.99),
      topSlowRoutes: Array.from(byRoute.entries())
        .map(([routeTemplate, rtTotals]) => ({
          routeTemplate,
          sampleCount: rtTotals.requestCount,
          errorCount: rtTotals.errorCount,
          p95Ms: percentileFromHistogram(rtTotals, 0.95),
        }))
        .sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0))
        .slice(0, 6),
    };

    const classifyWorker = (params: {
      name: WorkerHealthSummaryDto['name'];
      label: string;
      enabled: boolean;
      lastIso: string | null | undefined;
      currentJobId?: string | null;
      currentJobName?: string | null;
      disabledDetail: string;
    }): WorkerHealthSummaryDto => {
      if (!params.enabled) {
        return {
          name: params.name,
          label: params.label,
          enabled: false,
          state: 'DISABLED',
          lastHeartbeatAt: null,
          ageSeconds: null,
          currentJobId: null,
          currentJobName: null,
          detail: params.disabledDetail,
        };
      }
      if (!params.lastIso) {
        return {
          name: params.name,
          label: params.label,
          enabled: true,
          state: 'OFFLINE',
          lastHeartbeatAt: null,
          ageSeconds: null,
          currentJobId: null,
          currentJobName: null,
          detail: 'No active worker heartbeat in Redis.',
        };
      }
      const ageSeconds = Math.max(
        0,
        Math.round((now.getTime() - new Date(params.lastIso).getTime()) / 1000),
      );
      const state = ageSeconds <= 45 ? 'HEALTHY' : ageSeconds <= 120 ? 'STALE' : 'OFFLINE';
      return {
        name: params.name,
        label: params.label,
        enabled: true,
        state,
        lastHeartbeatAt: params.lastIso,
        ageSeconds,
        currentJobId: params.currentJobId ?? null,
        currentJobName: params.currentJobName ?? null,
        detail:
          state === 'HEALTHY'
            ? params.currentJobName
              ? `Processing ${params.currentJobName}`
              : 'Idle and polling queue'
            : `Last heartbeat ${ageSeconds}s ago`,
      };
    };

    const workers: WorkerHealthSummaryDto[] = [
      classifyWorker({
        name: 'worker',
        label: 'Primary Build & Local Runtime Worker',
        enabled: true,
        lastIso: workerHb?.lastBeatAt,
        currentJobId: workerHb?.currentJobId,
        currentJobName: workerHb?.currentJobName,
        disabledDetail: 'Always required',
      }),
      classifyWorker({
        name: 'infra-worker',
        label: 'Terraform Infrastructure Worker',
        enabled: cfg.infra.awsEnabled,
        lastIso: infraHb?.lastBeatAt,
        currentJobId: infraHb?.currentJobId,
        currentJobName: infraHb?.currentJobName,
        disabledDetail: 'INFRA_AWS_ENABLED=false (optional profile off)',
      }),
      classifyWorker({
        name: 'aws-runtime-worker',
        label: 'AWS ECR & SSM Runtime Worker',
        enabled: cfg.infra.awsRuntimeEnabled,
        lastIso: awsHb?.aliveAt,
        disabledDetail: 'AWS_RUNTIME_ENABLED=false (optional profile off)',
      }),
    ];

    const deploymentStats: DeploymentPeriodStatsDto[] = ([DeployTarget.LOCAL, DeployTarget.AWS] as const).map(
      (target) => {
        const subset = recentRuns.filter((r) => r.target === target);
        const terminal = subset.filter((r) =>
          (
            [
              DeploymentRunStatus.RUNNING,
              DeploymentRunStatus.IMAGE_READY,
              DeploymentRunStatus.FAILED,
              DeploymentRunStatus.CANCELLED,
              DeploymentRunStatus.TIMED_OUT,
            ] as DeploymentRunStatus[]
          ).includes(r.status),
        );
        const succeeded = terminal.filter(
          (r) => r.status === DeploymentRunStatus.RUNNING || r.status === DeploymentRunStatus.IMAGE_READY,
        );
        const failed = terminal.filter(
          (r) => r.status === DeploymentRunStatus.FAILED || r.status === DeploymentRunStatus.TIMED_OUT,
        );
        const cancelled = terminal.filter((r) => r.status === DeploymentRunStatus.CANCELLED);
        const durations = terminal
          .filter((r) => r.finishedAt)
          .map((r) => Math.max(0, r.finishedAt!.getTime() - r.createdAt.getTime()));

        const rolledBackOrRecoveredCount = recentReleases.filter((r) => r.target === target).length;
        return {
          range,
          target,
          totalAttempts: terminal.length,
          succeededCount: succeeded.length,
          failedCount: failed.length,
          cancelledCount: cancelled.length,
          rolledBackOrRecoveredCount,
          failureRatePercent:
            terminal.length > 0
              ? Number(((failed.length / terminal.length) * 100).toFixed(1))
              : null,
          avgDurationMs:
            durations.length > 0
              ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
              : null,
        };
      },
    );

    const ready = pgHealthy && queueStatus.redis === 'up' && queueStatus.queue === 'up';

    return {
      range,
      generatedAt: now.toISOString(),
      apiHealth: {
        status: ready ? 'ready' : 'not_ready',
        postgres: pgHealthy ? 'up' : 'down',
        redis: queueStatus.redis,
        queue: queueStatus.queue,
      },
      apiLatency,
      workers,
      queues,
      infrastructureSummary: {
        readyEnvironments: readyEnvs,
        awaitingApprovalPlans: pendingPlans,
        driftedEnvironments: driftedEnvs,
        activeOperations: activeInfraOps,
        needsReconciliation: needsReconEnvs,
      },
      deploymentStats,
      cloudwatchSummary: {
        metricsEnvEnabled: cfg.observability.cloudwatchMetricsEnabled,
        logsEnvEnabled: cfg.observability.cloudwatchLogsEnabled,
        environmentsExportingCount: cwEnvs.length,
        environmentsWithErrors: cwEnvs.filter(
          (e) => Boolean(e.cloudwatchLastExportError || e.cloudwatchMetricsLastError),
        ).length,
      },
    };
  }
}
