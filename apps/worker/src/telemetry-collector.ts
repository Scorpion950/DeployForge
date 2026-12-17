import * as crypto from 'node:crypto';
import type Redis from 'ioredis';
import {
  USER_NOTIFICATIONS_CHANNEL,
  redactMetadataJson,
  redactSensitiveText,
} from '@deployforge/contracts';
import {
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  DeployTarget,
  MetricScope,
  MetricSource,
  NotificationCategory,
  NotificationSeverity,
  Prisma,
  RuntimeHealthStatus,
  type PrismaClient,
} from '@deployforge/database';
import type { RuntimeProvider, RoutingProvider } from './runtime-provider';

const COLLECTOR_LEASE_KEY = 'df:telemetry:local-collector-lease';
const WORKER_HEARTBEAT_ALERT_WINDOW_MS = 120_000;

export interface NotificationParams {
  userId: string;
  projectId?: string | null;
  deploymentRunId?: string | null;
  runtimeOperationId?: string | null;
  infraOperationId?: string | null;
  severity: NotificationSeverity;
  category: NotificationCategory;
  title: string;
  message: string;
  linkPath?: string | null;
  dedupeKey: string;
  extraSecrets?: readonly string[];
}

export async function upsertWorkerNotification(
  prisma: PrismaClient,
  params: NotificationParams,
  publishUserHint?: (userId: string, notificationId: string) => Promise<void>,
): Promise<{ created: boolean; id: string } | null> {
  const safeTitle = redactSensitiveText(params.title, params.extraSecrets).slice(0, 160);
  const safeMessage = redactSensitiveText(params.message, params.extraSecrets).slice(0, 600);
  const safeLink =
    params.linkPath && params.linkPath.startsWith('/') ? params.linkPath.slice(0, 240) : null;

  try {
    const existing = await prisma.userNotification.findUnique({
      where: {
        userId_dedupeKey: {
          userId: params.userId,
          dedupeKey: params.dedupeKey.slice(0, 180),
        },
      },
      select: { id: true },
    });
    if (existing) {
      return { created: false, id: existing.id };
    }

    const row = await prisma.userNotification.create({
      data: {
        userId: params.userId,
        projectId: params.projectId ?? null,
        deploymentRunId: params.deploymentRunId ?? null,
        runtimeOperationId: params.runtimeOperationId ?? null,
        infraOperationId: params.infraOperationId ?? null,
        severity: params.severity,
        category: params.category,
        title: safeTitle,
        message: safeMessage,
        linkPath: safeLink,
        dedupeKey: params.dedupeKey.slice(0, 180),
      },
    });
    if (publishUserHint) {
      await publishUserHint(params.userId, row.id).catch(() => undefined);
    }
    return { created: true, id: row.id };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return null;
    }
    return null;
  }
}

export async function recordWorkerAudit(
  prisma: PrismaClient,
  params: {
    actorUserId?: string | null;
    actorType: AuditActorType;
    actorLabel: string;
    projectId?: string | null;
    projectName?: string | null;
    target?: DeployTarget | null;
    environmentId?: string | null;
    action: string;
    decision: AuditDecision;
    outcome: AuditOutcome;
    reasonCode?: string | null;
    summary: string;
    correlationId: string;
    metadata?: Record<string, unknown> | null;
    extraSecrets?: readonly string[];
  },
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorType: params.actorType,
        actorLabel: redactSensitiveText(params.actorLabel, params.extraSecrets).slice(0, 120),
        projectId: params.projectId ?? null,
        projectName: params.projectName
          ? redactSensitiveText(params.projectName, params.extraSecrets).slice(0, 120)
          : null,
        target: params.target ?? null,
        environmentId: params.environmentId ?? null,
        action: params.action.slice(0, 64),
        decision: params.decision,
        outcome: params.outcome,
        reasonCode: params.reasonCode ? params.reasonCode.slice(0, 64) : null,
        summary: redactSensitiveText(params.summary, params.extraSecrets).slice(0, 500),
        correlationId: params.correlationId.slice(0, 128),
        metadata: params.metadata
          ? (redactMetadataJson(params.metadata, params.extraSecrets) as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      },
    });
  } catch {
    // Non-fatal so audit DB issues do not crash background workers
  }
}

export class WorkerTelemetryCollector {
  private readonly holderId = crypto.randomUUID();
  private lastPrunedAt = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly redis: Redis,
    private readonly runtimeProvider: (RuntimeProvider & RoutingProvider) | undefined,
    private readonly options: {
      intervalMs: number;
      retentionHours: number;
      auditRetentionDays: number;
    },
  ) {}

  private async publishUserNotificationHint(userId: string, notificationId: string): Promise<void> {
    if (this.redis.status !== 'ready') return;
    await this.redis
      .publish(USER_NOTIFICATIONS_CHANNEL, JSON.stringify({ userId, notificationId }))
      .catch(() => undefined);
  }

  async collectTick(): Promise<void> {
    if (!this.runtimeProvider || this.redis.status !== 'ready') {
      return;
    }

    const intervalMs = this.options.intervalMs;
    const leaseTtlMs = Math.max(15_000, intervalMs - 2_000);
    const acquired = await this.redis
      .set(COLLECTOR_LEASE_KEY, this.holderId, 'PX', leaseTtlMs, 'NX')
      .catch(() => null);
    if (acquired !== 'OK') {
      return;
    }

    const now = new Date();
    const intervalSec = Math.max(10, Math.round(this.options.intervalMs / 1000));

    // Only sample active LOCAL runtimes; explicitly STOPPED / REMOVED runtimes do not emit alerts
    const runtimes = await this.prisma.applicationRuntime.findMany({
      where: {
        target: DeployTarget.LOCAL,
        observedState: {
          in: [AppRuntimeState.RUNNING, AppRuntimeState.UNHEALTHY, AppRuntimeState.RECOVERING],
        },
        activeGeneration: { gt: 0 },
      },
      include: {
        project: {
          select: { id: true, name: true, ownerId: true },
        },
      },
      take: 40,
    });

    for (const rt of runtimes) {
      const containerName = rt.currentContainerName;
      const stats = this.runtimeProvider.getStats
        ? await this.runtimeProvider.getStats(rt.projectId, rt.activeGeneration, containerName).catch(() => null)
        : null;

      const routed =
        this.runtimeProvider.probeRouted && rt.healthCheckPath
          ? await this.runtimeProvider
              .probeRouted({
                projectId: rt.projectId,
                routeHostname: rt.routeHostname,
                healthCheckPath: rt.healthCheckPath,
                expectedReleaseMarker: rt.activeReleaseMarker ?? undefined,
              })
              .catch(() => null)
          : null;

      const healthOk = routed ? routed.ok : null;

      await this.prisma.projectMetricSample
        .create({
          data: {
            projectId: rt.projectId,
            target: DeployTarget.LOCAL,
            source: MetricSource.RUNTIME_RUNNER,
            metricScope: MetricScope.CONTAINER,
            generation: rt.activeGeneration,
            slot: rt.activeSlot,
            releaseMarker: rt.activeReleaseMarker,
            cpuPercent: stats?.running ? stats.cpuPercent : null,
            memoryUsedBytes:
              stats?.running && stats.memoryUsedBytes !== null
                ? BigInt(stats.memoryUsedBytes)
                : null,
            memoryLimitBytes:
              stats?.running && stats.memoryLimitBytes !== null
                ? BigInt(stats.memoryLimitBytes)
                : null,
            healthOk,
            healthHttpStatus: routed?.httpStatus ?? null,
            restartCount: stats?.restartCount ?? null,
            observedAt: now,
            intervalSec,
          },
        })
        .catch(() => undefined);

      // Detect sustained state transitions (2 consecutive failures) without spamming on single transient probe
      if (healthOk === false) {
        const recent = await this.prisma.projectMetricSample.findMany({
          where: {
            projectId: rt.projectId,
            target: DeployTarget.LOCAL,
            observedAt: { gte: new Date(now.getTime() - WORKER_HEARTBEAT_ALERT_WINDOW_MS) },
          },
          orderBy: { observedAt: 'desc' },
          take: 2,
          select: { healthOk: true },
        });
        if (recent.length >= 2 && recent.every((s) => s.healthOk === false)) {
          await this.prisma.applicationRuntime
            .updateMany({
              where: {
                id: rt.id,
                observedState: { in: [AppRuntimeState.RUNNING, AppRuntimeState.UNHEALTHY] },
              },
              data: {
                observedState: AppRuntimeState.UNHEALTHY,
                healthStatus: RuntimeHealthStatus.UNHEALTHY,
                lastHealthHttpStatus: routed?.httpStatus ?? null,
                lastHealthCheckedAt: now,
                lastHealthError: routed?.errorMessage
                  ? redactSensitiveText(routed.errorMessage).slice(0, 300)
                  : 'Consecutive routed health probes failed.',
              },
            })
            .catch(() => undefined);

          const episodeBucket = Math.floor(now.getTime() / 3_600_000);
          await upsertWorkerNotification(
            this.prisma,
            {
              userId: rt.project.ownerId,
              projectId: rt.projectId,
              severity: NotificationSeverity.CRITICAL,
              category: NotificationCategory.APP_UNHEALTHY,
              title: `${rt.project.name} health check failing`,
              message: `Serving release ${rt.activeCommitSha?.slice(0, 7) ?? `g${rt.activeGeneration}`} failed consecutive probes on ${rt.routeHostname}.`,
              linkPath: `/projects/${rt.projectId}?tab=monitoring`,
              dedupeKey: `app-unhealthy:${rt.id}:${rt.activeGeneration}:${episodeBucket}`,
            },
            (uid, nid) => this.publishUserNotificationHint(uid, nid),
          );
        }
      } else if (healthOk === true) {
        const wasUnhealthy = rt.observedState === AppRuntimeState.UNHEALTHY || rt.healthStatus === RuntimeHealthStatus.UNHEALTHY;
        await this.prisma.applicationRuntime
          .updateMany({
            where: {
              id: rt.id,
              observedState: { in: [AppRuntimeState.RUNNING, AppRuntimeState.UNHEALTHY] },
            },
            data: {
              observedState: AppRuntimeState.RUNNING,
              healthStatus: RuntimeHealthStatus.HEALTHY,
              lastHealthHttpStatus: routed?.httpStatus ?? 200,
              lastHealthCheckedAt: now,
              lastHealthError: null,
            },
          })
          .catch(() => undefined);

        if (wasUnhealthy) {
          const episodeBucket = Math.floor(now.getTime() / 3_600_000);
          await upsertWorkerNotification(
            this.prisma,
            {
              userId: rt.project.ownerId,
              projectId: rt.projectId,
              severity: NotificationSeverity.INFO,
              category: NotificationCategory.APP_RECOVERED,
              title: `${rt.project.name} is healthy again`,
              message: `Routed checks succeeded (HTTP ${routed?.httpStatus ?? 200}) for ${rt.activeCommitSha?.slice(0, 7) ?? `g${rt.activeGeneration}`}.`,
              linkPath: `/projects/${rt.projectId}?tab=monitoring`,
              dedupeKey: `app-recovered:${rt.id}:${rt.activeGeneration}:${episodeBucket}`,
            },
            (uid, nid) => this.publishUserNotificationHint(uid, nid),
          );
        }
      }
    }

    // Periodic bounded retention pruning every 15 minutes
    if (now.getTime() - this.lastPrunedAt >= 900_000) {
      this.lastPrunedAt = now.getTime();
      const metricCutoff = new Date(now.getTime() - this.options.retentionHours * 3_600_000);
      const auditCutoff = new Date(now.getTime() - this.options.auditRetentionDays * 86_400_000);
      await this.prisma.projectMetricSample
        .deleteMany({ where: { observedAt: { lt: metricCutoff } } })
        .catch(() => undefined);
      await this.prisma.apiRequestMetricBucket
        .deleteMany({ where: { bucketStart: { lt: metricCutoff } } })
        .catch(() => undefined);
      await this.prisma.auditLog
        .deleteMany({ where: { occurredAt: { lt: auditCutoff } } })
        .catch(() => undefined);
    }
  }
}
