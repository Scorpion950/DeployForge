import { useState } from 'react';
import type { AuditOutcome, DeployTarget, MonitoringTimeRange } from '@deployforge/contracts';
import { PageHeader } from '../components/PageHeader';
import { Alert, Badge, Button, Card, Skeleton } from '../components/ui/Primitives';
import { formatDateTime, formatDurationMs } from '../lib/format';
import {
  useOperatorAuditQuery,
  useOperatorOverviewQuery,
  useSessionQuery,
} from '../lib/queries';

export function OperatorPage() {
  const sessionQuery = useSessionQuery();
  const user = sessionQuery.data?.user ?? null;
  const isOperator = Boolean(user?.isOperator);

  const [range, setRange] = useState<MonitoringTimeRange>('1h');
  const [auditOutcome, setAuditOutcome] = useState<AuditOutcome | undefined>(undefined);
  const [auditTarget, setAuditTarget] = useState<DeployTarget | undefined>(undefined);
  const [auditCursor, setAuditCursor] = useState<string | undefined>(undefined);

  const overviewQuery = useOperatorOverviewQuery(range, isOperator);
  const auditQuery = useOperatorAuditQuery(
    {
      outcome: auditOutcome,
      target: auditTarget,
      cursor: auditCursor,
    },
    isOperator,
  );

  if (!isOperator) {
    return (
      <div className="px-6 py-10 sm:px-8 lg:px-10">
        <Alert
          title="Operator authorization required"
          message="Platform health, queue metrics, worker heartbeats, and global audit logs are restricted to Administrators or server-configured operators."
        />
      </div>
    );
  }

  const data = overviewQuery.data;

  return (
    <div className="min-w-0">
      <PageHeader
        title="Platform operations"
        subtitle="API latency percentiles, worker heartbeats, BullMQ queues, infrastructure operations, and security audit trail."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Operator metrics time range"
              className="inline-flex items-center gap-1 rounded-token border border-border bg-bg-secondary p-1"
            >
              {(['1h', '24h'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={range === r}
                  onClick={() => setRange(r)}
                  className={`df-pressable rounded-[calc(var(--df-radius-md)-2px)] px-2.5 py-1 font-mono text-xs cursor-pointer ${
                    range === r ? 'bg-surface-elevated text-ink' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
            <Button
              className="px-2.5 py-1 text-xs"
              variant="secondary"
              disabled={overviewQuery.isFetching}
              onClick={() => void overviewQuery.refetch()}
            >
              {overviewQuery.isFetching ? 'Refreshing...' : 'Refresh'}
            </Button>
          </div>
        }
      />

      <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-6">
        {overviewQuery.isLoading ? (
          <div className="grid gap-4 md:grid-cols-3">
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : overviewQuery.isError ? (
          <Alert
            title="Could not load operator overview"
            message={
              overviewQuery.error instanceof Error
                ? overviewQuery.error.message
                : 'Operator telemetry failed.'
            }
          />
        ) : data ? (
          <>
            {/* API Readiness, Latency & Infra Status */}
            <div className="grid gap-4 md:grid-cols-3">
              <Card className="p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                    Control-plane readiness
                  </h2>
                  <Badge tone={data.apiHealth.status === 'ready' ? 'success' : 'danger'}>
                    {data.apiHealth.status === 'ready' ? 'Ready' : 'Degraded'}
                  </Badge>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-1 text-xs font-mono">
                  <div>
                    <span className="text-ink-muted block">DB</span>
                    <span className={data.apiHealth.postgres === 'up' ? 'text-success' : 'text-danger'}>
                      {data.apiHealth.postgres}
                    </span>
                  </div>
                  <div>
                    <span className="text-ink-muted block">Redis</span>
                    <span className={data.apiHealth.redis === 'up' ? 'text-success' : 'text-danger'}>
                      {data.apiHealth.redis}
                    </span>
                  </div>
                  <div>
                    <span className="text-ink-muted block">Queue</span>
                    <span className={data.apiHealth.queue === 'up' ? 'text-success' : 'text-danger'}>
                      {data.apiHealth.queue}
                    </span>
                  </div>
                </div>
              </Card>

              <Card className="p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                    API request latency ({data.apiLatency.range})
                  </h2>
                  <span className="font-mono text-xs text-ink-muted">
                    n = {data.apiLatency.sampleCount}
                  </span>
                </div>
                {data.apiLatency.sampleCount === 0 ? (
                  <p className="text-xs text-ink-muted">No API requests sampled in this period.</p>
                ) : (
                  <div className="grid grid-cols-4 gap-2 pt-1 text-xs font-mono tabular-nums">
                    <div>
                      <span className="text-ink-muted block">p50</span>
                      <span className="text-ink">{data.apiLatency.p50Ms ?? '—'} ms</span>
                    </div>
                    <div>
                      <span className="text-ink-muted block">p95</span>
                      <span className="text-ink">{data.apiLatency.p95Ms ?? '—'} ms</span>
                    </div>
                    <div>
                      <span className="text-ink-muted block">p99</span>
                      <span className="text-ink">{data.apiLatency.p99Ms ?? '—'} ms</span>
                    </div>
                    <div>
                      <span className="text-ink-muted block">5xx</span>
                      <span className={data.apiLatency.errorRatePercent > 0 ? 'text-danger' : 'text-ink'}>
                        {data.apiLatency.errorRatePercent}%
                      </span>
                    </div>
                  </div>
                )}
              </Card>

              <Card className="p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                    AWS infra & CloudWatch
                  </h2>
                  <Badge tone={data.infrastructureSummary.driftedEnvironments > 0 ? 'warning' : 'neutral'}>
                    {data.infrastructureSummary.readyEnvironments} ready
                  </Badge>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-1 text-xs font-mono">
                  <div>
                    <span className="text-ink-muted block">Approvals</span>
                    <span className="text-ink">{data.infrastructureSummary.awaitingApprovalPlans}</span>
                  </div>
                  <div>
                    <span className="text-ink-muted block">Drift</span>
                    <span className="text-ink">{data.infrastructureSummary.driftedEnvironments}</span>
                  </div>
                  <div>
                    <span className="text-ink-muted block">CW errors</span>
                    <span className="text-ink">{data.cloudwatchSummary.environmentsWithErrors}</span>
                  </div>
                </div>
              </Card>
            </div>

            {/* Worker Heartbeats & Queue Metrics */}
            <div className="grid gap-4 lg:grid-cols-2">
              <Card className="p-4 space-y-3">
                <h2 className="text-sm font-semibold text-ink">Execution workers</h2>
                <div className="divide-y divide-border">
                  {data.workers.map((w) => (
                    <div key={w.name} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <p className="font-semibold text-ink">{w.label}</p>
                        <p className="text-ink-muted truncate">{w.detail}</p>
                      </div>
                      <Badge
                        tone={
                          w.state === 'HEALTHY'
                            ? 'success'
                            : w.state === 'DISABLED' || w.state === 'NOT_CONFIGURED'
                              ? 'neutral'
                              : w.state === 'STALE'
                                ? 'warning'
                                : 'danger'
                        }
                      >
                        {w.state}
                      </Badge>
                    </div>
                  ))}
                </div>
              </Card>

              <Card className="p-4 space-y-3">
                <h2 className="text-sm font-semibold text-ink">BullMQ queues</h2>
                <div className="divide-y divide-border">
                  {data.queues.map((q) => (
                    <div key={q.queueName} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-mono font-medium text-ink">{q.queueName}</span>
                      <div className="flex flex-wrap items-center gap-3 font-mono text-ink-secondary tabular-nums">
                        <span>wait: {q.waiting}</span>
                        <span>active: {q.active}</span>
                        <span>delayed: {q.delayed}</span>
                        <span className={q.failed > 0 ? 'text-danger' : ''}>failed: {q.failed}</span>
                        <span>
                          oldest:{' '}
                          {q.oldestWaitingAgeSeconds !== null ? `${q.oldestWaitingAgeSeconds}s` : '—'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            </div>

            {/* Deployment stats per target */}
            <div className="grid gap-4 sm:grid-cols-2">
              {data.deploymentStats.map((stat) => (
                <Card key={stat.target} className="p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-ink">
                      {stat.target} deployment outcomes ({stat.range})
                    </h2>
                    <span className="font-mono text-xs text-ink-muted">
                      total = {stat.totalAttempts}
                    </span>
                  </div>
                  {stat.totalAttempts === 0 ? (
                    <p className="text-xs text-ink-muted">No deployments in this period.</p>
                  ) : (
                    <div className="grid grid-cols-4 gap-2 text-xs font-mono tabular-nums">
                      <div>
                        <span className="text-ink-muted block">Succeeded</span>
                        <span className="text-success">{stat.succeededCount}</span>
                      </div>
                      <div>
                        <span className="text-ink-muted block">Failed</span>
                        <span className="text-danger">{stat.failedCount}</span>
                      </div>
                      <div>
                        <span className="text-ink-muted block">Fail rate</span>
                        <span className="text-ink">{stat.failureRatePercent}%</span>
                      </div>
                      <div>
                        <span className="text-ink-muted block">Avg dur</span>
                        <span className="text-ink">
                          {stat.avgDurationMs !== null ? formatDurationMs(stat.avgDurationMs) : '—'}
                        </span>
                      </div>
                    </div>
                  )}
                </Card>
              ))}
            </div>
          </>
        ) : null}

        {/* Platform Audit Log */}
        <Card className="p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-ink">Platform security & operational audit log</h2>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter platform audit outcome"
                value={auditOutcome ?? ''}
                onChange={(e) => {
                  setAuditCursor(undefined);
                  setAuditOutcome((e.target.value || undefined) as AuditOutcome | undefined);
                }}
                className="rounded-token border border-border bg-bg-secondary px-2.5 py-1 text-xs text-ink"
              >
                <option value="">All outcomes</option>
                <option value="SUCCEEDED">Succeeded</option>
                <option value="FAILED">Failed</option>
                <option value="BLOCKED">Blocked</option>
                <option value="CANCELLED">Cancelled</option>
              </select>
              <select
                aria-label="Filter platform audit target"
                value={auditTarget ?? ''}
                onChange={(e) => {
                  setAuditCursor(undefined);
                  setAuditTarget((e.target.value || undefined) as DeployTarget | undefined);
                }}
                className="rounded-token border border-border bg-bg-secondary px-2.5 py-1 text-xs text-ink"
              >
                <option value="">All targets</option>
                <option value="LOCAL">LOCAL</option>
                <option value="AWS">AWS</option>
              </select>
            </div>
          </div>

          {auditQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : !auditQuery.data || auditQuery.data.items.length === 0 ? (
            <p className="text-xs text-ink-muted py-4 text-center">No audit events match filters.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-[11px] uppercase tracking-wider text-ink-muted">
                    <th className="py-2 pr-3">Time</th>
                    <th className="py-2 pr-3">Actor</th>
                    <th className="py-2 pr-3">Action</th>
                    <th className="py-2 pr-3">Outcome</th>
                    <th className="py-2">Summary</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {auditQuery.data.items.map((item) => (
                    <tr key={item.id}>
                      <td className="py-2 pr-3 whitespace-nowrap font-mono text-ink-muted">
                        {formatDateTime(item.occurredAt)}
                      </td>
                      <td className="py-2 pr-3 font-mono text-ink-secondary">{item.actorLabel}</td>
                      <td className="py-2 pr-3 font-mono font-semibold text-ink">{item.action}</td>
                      <td className="py-2 pr-3">
                        <Badge
                          tone={
                            item.outcome === 'SUCCEEDED'
                              ? 'success'
                              : item.outcome === 'FAILED'
                                ? 'danger'
                                : 'warning'
                          }
                        >
                          {item.outcome}
                        </Badge>
                      </td>
                      <td className="py-2 text-ink-secondary break-words">{item.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {auditQuery.data?.nextCursor ? (
            <Button
              className="px-2.5 py-1 text-xs"
              variant="secondary"
              onClick={() => setAuditCursor(auditQuery.data!.nextCursor!)}
            >
              Load older audit rows
            </Button>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
