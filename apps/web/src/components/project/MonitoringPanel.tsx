import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  AuditOutcome,
  DeployTarget,
  MonitoringReleaseMarkerDto,
  MonitoringTimeRange,
  ProjectMetricSampleDto,
} from '@deployforge/contracts';
import { formatDateTime, formatDurationMs } from '../../lib/format';
import {
  useProjectActivityQuery,
  useProjectMonitoringQuery,
  useUpdateCloudWatchPreferencesMutation,
} from '../../lib/queries';
import { ExternalLinkIcon } from '../ui/Icons';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';
import { RunStatusBadge, RuntimeStateBadge } from './RunStatusBadge';

function formatUptime(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

function formatMiB(bytesStr: string | null): number | null {
  if (!bytesStr) return null;
  const n = Number(bytesStr);
  if (!Number.isFinite(n) || n < 0) return null;
  return Number((n / (1024 * 1024)).toFixed(1));
}

function buildSegmentedPaths(
  points: Array<{ x: number; y: number | null }>,
): string[] {
  const paths: string[] = [];
  let current: string[] = [];
  for (const pt of points) {
    if (pt.y === null) {
      if (current.length > 0) {
        paths.push(current.join(' '));
        current = [];
      }
      continue;
    }
    const cmd = current.length === 0 ? 'M' : 'L';
    current.push(`${cmd} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`);
  }
  if (current.length > 0) paths.push(current.join(' '));
  return paths;
}

function MetricSeriesChart({
  title,
  unit,
  scopeBadge,
  samples,
  releaseMarkers,
  range,
  extractValue,
  fixedMax,
  accentColor = '#F97316',
}: {
  title: string;
  unit: string;
  scopeBadge: string;
  samples: ProjectMetricSampleDto[];
  releaseMarkers: MonitoringReleaseMarkerDto[];
  range: MonitoringTimeRange;
  extractValue: (s: ProjectMetricSampleDto) => number | null;
  fixedMax?: number;
  accentColor?: string;
}) {
  const width = 560;
  const height = 160;
  const padLeft = 42;
  const padRight = 14;
  const padTop = 18;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const endMs = useMemo(() => Date.now(), [samples.length, range]);
  const windowMs = (range === '24h' ? 24 : 1) * 3_600_000;
  const startMs = endMs - windowMs;

  const numericValues = samples
    .map((s) => extractValue(s))
    .filter((v): v is number => v !== null && Number.isFinite(v));

  const maxVal = useMemo(() => {
    if (fixedMax !== undefined) {
      const peak = numericValues.length > 0 ? Math.max(...numericValues) : fixedMax;
      return Math.max(fixedMax, peak);
    }
    const peak = numericValues.length > 0 ? Math.max(...numericValues) : 10;
    return Math.max(1, Math.ceil(peak * 1.15));
  }, [fixedMax, numericValues]);

  // Break line across large gaps (> 3x sample interval) or missing values so stops are never interpolated
  const mappedPoints = useMemo(() => {
    const out: Array<{ x: number; y: number | null; ts: number; value: number | null }> = [];
    for (let i = 0; i < samples.length; i += 1) {
      const s = samples[i];
      const ts = new Date(s.observedAt).getTime();
      if (ts < startMs || ts > endMs + 60_000) continue;
      if (i > 0) {
        const prevTs = new Date(samples[i - 1].observedAt).getTime();
        const gapThreshold = Math.max(180_000, s.intervalSec * 3 * 1000);
        if (ts - prevTs > gapThreshold) {
          out.push({ x: 0, y: null, ts: prevTs + 1, value: null });
        }
      }
      const x = padLeft + Math.min(1, Math.max(0, (ts - startMs) / windowMs)) * plotW;
      const val = extractValue(s);
      const y =
        val === null
          ? null
          : padTop + plotH - Math.min(1, Math.max(0, val / maxVal)) * plotH;
      out.push({ x, y, ts, value: val });
    }
    return out;
  }, [samples, startMs, endMs, windowMs, plotW, plotH, maxVal, extractValue]);

  const segments = useMemo(() => buildSegmentedPaths(mappedPoints), [mappedPoints]);
  const latestValue =
    numericValues.length > 0 ? numericValues[numericValues.length - 1] : null;

  const markerPositions = releaseMarkers
    .map((m) => {
      const t = new Date(m.occurredAt).getTime();
      if (t < startMs || t > endMs) return null;
      const x = padLeft + ((t - startMs) / windowMs) * plotW;
      return { ...m, x };
    })
    .filter((m): m is MonitoringReleaseMarkerDto & { x: number } => m !== null);

  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-semibold text-ink">{title}</h4>
          <Badge tone="neutral">{scopeBadge}</Badge>
        </div>
        <div className="font-mono text-xs tabular-nums text-ink-secondary">
          {latestValue !== null ? (
            <span>
              Latest: <strong className="text-ink">{latestValue}</strong> {unit}
            </span>
          ) : (
            <span className="text-ink-muted">No samples in window</span>
          )}
        </div>
      </div>

      {numericValues.length === 0 ? (
        <div className="flex h-36 items-center justify-center rounded-token border border-dashed border-border bg-bg-secondary/40 px-4 text-center text-xs text-ink-muted">
          No {title.toLowerCase()} observations recorded in the last {range}. Gaps are shown honestly rather than zero-filled.
        </div>
      ) : (
        <figure className="space-y-1.5">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`${title} chart over ${range}. Latest value ${latestValue ?? 'unavailable'} ${unit}.`}
            className="h-40 w-full select-none overflow-visible"
          >
            {[0, 0.5, 1].map((frac) => {
              const y = padTop + plotH * (1 - frac);
              const labelVal = Math.round(maxVal * frac);
              return (
                <g key={frac}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke="rgba(148, 163, 184, 0.14)"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padLeft - 6}
                    y={y + 3}
                    textAnchor="end"
                    fontSize="10"
                    fill="rgba(148, 163, 184, 0.78)"
                    fontFamily="monospace"
                  >
                    {labelVal}
                  </text>
                </g>
              );
            })}

            {markerPositions.map((m) => (
              <g key={m.releaseId}>
                <line
                  x1={m.x}
                  y1={padTop}
                  x2={m.x}
                  y2={padTop + plotH}
                  stroke={m.status === 'FAILED_AFTER_SWITCH' ? '#EF4444' : '#38BDF8'}
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
                <text
                  x={Math.min(width - padRight - 14, Math.max(padLeft + 4, m.x + 3))}
                  y={padTop + 10}
                  fontSize="9"
                  fill={m.status === 'FAILED_AFTER_SWITCH' ? '#FCA5A5' : '#7DD3FC'}
                  fontFamily="monospace"
                >
                  g{m.generation}
                </text>
              </g>
            ))}

            {segments.map((d, idx) => (
              <path
                key={idx}
                d={d}
                fill="none"
                stroke={accentColor}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}

            {mappedPoints
              .filter((p) => p.y !== null)
              .map((p, idx) => (
                <circle
                  key={idx}
                  cx={p.x}
                  cy={p.y!}
                  r="2.2"
                  fill={accentColor}
                />
              ))}

            <text
              x={padLeft}
              y={height - 6}
              fontSize="10"
              fill="rgba(148, 163, 184, 0.7)"
              fontFamily="monospace"
            >
              -{range}
            </text>
            <text
              x={width - padRight}
              y={height - 6}
              textAnchor="end"
              fontSize="10"
              fill="rgba(148, 163, 184, 0.7)"
              fontFamily="monospace"
            >
              Now ({unit})
            </text>
          </svg>
          <figcaption className="sr-only">
            {title} series with {numericValues.length} samples, maximum {Math.max(...numericValues)} {unit}.
          </figcaption>
        </figure>
      )}
    </Card>
  );
}

export function MonitoringPanel({
  projectId,
  target,
  onSelectTarget,
  onJumpToLogs,
}: {
  projectId: string;
  target: DeployTarget;
  onSelectTarget: (t: DeployTarget) => void;
  onJumpToLogs: () => void;
}) {
  const [range, setRange] = useState<MonitoringTimeRange>('1h');
  const [outcomeFilter, setOutcomeFilter] = useState<AuditOutcome | undefined>(undefined);
  const [activityCursor, setActivityCursor] = useState<string | undefined>(undefined);

  const monitoringQuery = useProjectMonitoringQuery(projectId, target, range);
  const activityQuery = useProjectActivityQuery(projectId, {
    outcome: outcomeFilter,
    cursor: activityCursor,
  });
  const updateCwMutation = useUpdateCloudWatchPreferencesMutation(projectId);

  const data = monitoringQuery.data;
  const runtime = data?.runtime ?? null;
  const serving = data?.servingRelease ?? null;
  const latestRun = data?.latestAttemptRun ?? null;

  const isLatestFailedWhileServingHealthy = Boolean(
    serving &&
      runtime?.observedState === 'RUNNING' &&
      latestRun &&
      (latestRun.status === 'FAILED' || latestRun.status === 'TIMED_OUT'),
  );

  return (
    <div className="space-y-6">
      {/* Top target & time-range control bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Monitoring target selector"
          className="inline-flex items-center gap-1 rounded-token border border-border bg-bg-secondary p-1"
        >
          {(['LOCAL', 'AWS'] as const).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={target === t}
              onClick={() => onSelectTarget(t)}
              className={`df-pressable rounded-[calc(var(--df-radius-md)-2px)] px-3 py-1.5 text-xs font-semibold cursor-pointer ${
                target === t
                  ? 'bg-surface-elevated text-ink'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              {t === 'LOCAL' ? 'Local Mode' : 'AWS EC2'}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Time range"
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
            variant="secondary"
            className="px-2.5 py-1 text-xs"
            onClick={onJumpToLogs}
          >
            View logs
          </Button>
          <Button
            variant="secondary"
            className="px-2.5 py-1 text-xs"
            disabled={monitoringQuery.isFetching}
            onClick={() => void monitoringQuery.refetch()}
          >
            {monitoringQuery.isFetching ? 'Refreshing...' : 'Refresh'}
          </Button>
        </div>
      </div>

      {monitoringQuery.isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-44 w-full" />
        </div>
      ) : monitoringQuery.isError ? (
        <Alert
          title="Could not load project monitoring"
          message={
            monitoringQuery.error instanceof Error
              ? monitoringQuery.error.message
              : 'Monitoring query failed.'
          }
        />
      ) : !data ? null : (
        <>
          {/* Truthful notice if newest build/deploy failed while active version continues serving */}
          {isLatestFailedWhileServingHealthy && latestRun ? (
            <Alert
              tone="error"
              title={`Latest attempt (${latestRun.commitSha.slice(0, 7)}) failed — serving release stays healthy`}
              message={
                latestRun.failureMessage ||
                'Traffic did not switch to the failed revision. Inspect the failed run details before retrying.'
              }
              action={
                <Link
                  to={`/projects/${projectId}/runs/${latestRun.id}`}
                  className="text-xs font-semibold text-accent hover:underline"
                >
                  Inspect failed run →
                </Link>
              }
            />
          ) : null}

          {/* Serving now vs Latest attempt */}
          <div className="grid gap-4 lg:grid-cols-12">
            <Card className="p-5 lg:col-span-7 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                      Serving now ({target})
                    </span>
                    {runtime ? (
                      <RuntimeStateBadge state={runtime.observedState} />
                    ) : (
                      <Badge tone="neutral">Not deployed</Badge>
                    )}
                    {serving?.slot ? <Badge tone="accent">Slot {serving.slot}</Badge> : null}
                  </div>
                  <h3 className="text-base font-semibold text-ink">
                    {serving ? (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <span className="font-mono">{serving.commitSha.slice(0, 7)}</span>
                        <CopyShaButton sha={serving.commitSha} />
                        <span className="text-xs font-normal text-ink-muted">
                          gen g{serving.generation} · {serving.releaseMarker} · {serving.branch}
                        </span>
                      </span>
                    ) : (
                      <span className="text-ink-secondary">No active revision serving on {target}</span>
                    )}
                  </h3>
                </div>

                {runtime?.applicationUrl &&
                runtime.observedState === 'RUNNING' &&
                (target === 'LOCAL' || runtime.reachabilityStatus === 'VERIFIED') ? (
                  <a
                    href={runtime.applicationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="df-pressable inline-flex items-center gap-1.5 rounded-token bg-accent px-3.5 py-2 text-xs font-semibold text-[var(--df-accent-ink)] shadow-sm hover:bg-accent-hover"
                  >
                    <span>Open app</span>
                    <ExternalLinkIcon className="h-3.5 w-3.5" />
                  </a>
                ) : null}
              </div>

              <div className="grid gap-3 border-t border-border pt-3 text-xs sm:grid-cols-4">
                <div>
                  <p className="text-ink-muted">Uptime</p>
                  <p className="mt-0.5 font-mono text-ink">{formatUptime(data.uptimeSeconds)}</p>
                </div>
                <div>
                  <p className="text-ink-muted">Last check</p>
                  <p className="mt-0.5 font-mono text-ink">
                    {runtime?.lastHealthCheckedAt
                      ? formatDateTime(runtime.lastHealthCheckedAt)
                      : 'Not checked'}
                  </p>
                </div>
                <div>
                  <p className="text-ink-muted">Health failures (streak)</p>
                  <p className="mt-0.5 font-mono text-ink">{data.consecutiveHealthFailures}</p>
                </div>
                <div>
                  <p className="text-ink-muted">Restarts</p>
                  <p className="mt-0.5 font-mono text-ink">{data.restartCount}</p>
                </div>
              </div>
            </Card>

            <Card className="p-5 lg:col-span-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                  Latest attempt
                </span>
                {latestRun ? <RunStatusBadge status={latestRun.status} /> : null}
              </div>
              {latestRun ? (
                <div className="space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-ink">
                      {latestRun.commitSha.slice(0, 7)} ({latestRun.branch})
                    </span>
                    <span className="font-mono text-ink-muted">
                      {formatDateTime(latestRun.createdAt)}
                    </span>
                  </div>
                  {latestRun.failureMessage ? (
                    <p className="text-danger">{latestRun.failureMessage}</p>
                  ) : (
                    <p className="text-ink-secondary">
                      Run {latestRun.id.slice(0, 8)} on {latestRun.target}.
                      {latestRun.finishedAt && latestRun.startedAt
                        ? ` Duration: ${formatDurationMs(
                            new Date(latestRun.finishedAt).getTime() -
                              new Date(latestRun.startedAt).getTime(),
                          )}.`
                        : ''}
                    </p>
                  )}
                  <div>
                    <Link
                      to={`/projects/${projectId}/runs/${latestRun.id}`}
                      className="font-semibold text-accent hover:underline"
                    >
                      Open run details →
                    </Link>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-ink-muted">
                  No deployments recorded on {target} yet. Prepare a deployment in the Builds tab to begin monitoring.
                </p>
              )}
            </Card>
          </div>

          {/* Truthful collector / paused / CloudWatch state alert */}
          {data.monitoringState !== 'COLLECTING' ? (
            <Alert
              tone={
                data.monitoringState === 'CLOUDWATCH_ERROR' ||
                data.monitoringState === 'UNAVAILABLE'
                  ? 'error'
                  : 'info'
              }
              title={
                data.monitoringState === 'PAUSED_STOPPED'
                  ? 'Monitoring paused while app is stopped'
                  : data.monitoringState === 'CLOUDWATCH_DISABLED'
                    ? 'CloudWatch telemetry disabled'
                    : data.monitoringState === 'CLOUDWATCH_ERROR'
                      ? 'CloudWatch collection issue (runtime unaffected)'
                      : 'Telemetry status'
              }
              message={data.monitoringMessage}
            />
          ) : null}

          {/* Empty state before any deployments AND no samples */}
          {!runtime && !latestRun && data.samples.length === 0 ? (
            <Card className="p-8 text-center">
              <h4 className="text-sm font-semibold text-ink">No telemetry yet</h4>
              <p className="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
                Deploy your application on {target === 'LOCAL' ? 'Local Mode' : 'AWS EC2'} first. DeployForge will automatically collect verified health checks, resource series, and release change markers here.
              </p>
            </Card>
          ) : (
            <div className="grid gap-6 lg:grid-cols-12">
              {/* Left: Real unit-labeled SVG charts */}
              <div className="space-y-4 lg:col-span-7">
                {target === 'LOCAL' ? (
                  <>
                    <MetricSeriesChart
                      title="Container CPU utilization"
                      unit="%"
                      scopeBadge="Container quota"
                      samples={data.samples}
                      releaseMarkers={data.releaseMarkers}
                      range={range}
                      fixedMax={100}
                      extractValue={(s) => s.cpuPercent}
                    />
                    <MetricSeriesChart
                      title="Container memory footprint"
                      unit="MiB"
                      scopeBadge="Container cgroup"
                      samples={data.samples}
                      releaseMarkers={data.releaseMarkers}
                      range={range}
                      accentColor="#38BDF8"
                      extractValue={(s) => formatMiB(s.memoryUsedBytes)}
                    />
                  </>
                ) : (
                  <>
                    <MetricSeriesChart
                      title="EC2 host CPU utilization"
                      unit="%"
                      scopeBadge="EC2 host (not container)"
                      samples={data.samples}
                      releaseMarkers={data.releaseMarkers}
                      range={range}
                      fixedMax={100}
                      extractValue={(s) => s.cpuPercent}
                    />
                    <MetricSeriesChart
                      title="EC2 host network ingress"
                      unit="KiB"
                      scopeBadge="EC2 CloudWatch"
                      samples={data.samples}
                      releaseMarkers={data.releaseMarkers}
                      range={range}
                      accentColor="#38BDF8"
                      extractValue={(s) =>
                        s.networkInBytes !== null
                          ? Number((s.networkInBytes / 1024).toFixed(1))
                          : null
                      }
                    />

                    {/* Opt-in CloudWatch panel */}
                    <Card className="p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h4 className="text-sm font-semibold text-ink">
                            Optional AWS CloudWatch observability
                          </h4>
                          <p className="text-xs text-ink-muted">
                            Opt-in host metrics (GetMetricData) & redacted control-plane event shipping. Never provisioned by webhooks.
                          </p>
                        </div>
                        <Badge tone={data.cloudwatch.metricsOptInEnvEnabled ? 'accent' : 'neutral'}>
                          {data.cloudwatch.metricsOptInEnvEnabled ? 'Worker opt-in ON' : 'Disabled in env'}
                        </Badge>
                      </div>

                      <div className="grid gap-3 text-xs sm:grid-cols-2">
                        <div className="rounded-token border border-border bg-bg-secondary/50 p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-ink">EC2 Host Metrics</span>
                            <Button
                              className="px-2.5 py-1 text-xs"
                              variant={data.cloudwatch.environmentMetricsEnabled ? 'primary' : 'secondary'}
                              disabled={!data.cloudwatch.metricsOptInEnvEnabled || updateCwMutation.isPending}
                              onClick={() =>
                                void updateCwMutation.mutateAsync({
                                  cloudwatchMetricsEnabled: !data.cloudwatch.environmentMetricsEnabled,
                                })
                              }
                            >
                              {data.cloudwatch.environmentMetricsEnabled ? 'Enabled' : 'Enable'}
                            </Button>
                          </div>
                          <p className="text-ink-muted">
                            Last sample: {data.cloudwatch.lastMetricsAt ? formatDateTime(data.cloudwatch.lastMetricsAt) : 'None'}
                          </p>
                          {data.cloudwatch.lastMetricsError ? (
                            <p className="text-warning">{data.cloudwatch.lastMetricsError}</p>
                          ) : null}
                        </div>

                        <div className="rounded-token border border-border bg-bg-secondary/50 p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-ink">Redacted Event Export</span>
                            <Button
                              className="px-2.5 py-1 text-xs"
                              variant={data.cloudwatch.environmentLogsEnabled ? 'primary' : 'secondary'}
                              disabled={
                                !data.cloudwatch.logsOptInEnvEnabled ||
                                !data.cloudwatch.logGroupName ||
                                updateCwMutation.isPending
                              }
                              onClick={() =>
                                void updateCwMutation.mutateAsync({
                                  cloudwatchLogsEnabled: !data.cloudwatch.environmentLogsEnabled,
                                })
                              }
                            >
                              {data.cloudwatch.environmentLogsEnabled ? 'Enabled' : 'Enable'}
                            </Button>
                          </div>
                          <p className="text-ink-muted break-all">
                            Log group:{' '}
                            {data.cloudwatch.logGroupName
                              ? `${data.cloudwatch.logGroupName} (${data.cloudwatch.logRetentionDays ?? 7}d retention)`
                              : 'Not provisioned in Terraform plan'}
                          </p>
                          {data.cloudwatch.lastExportAt ? (
                            <p className="text-ink-muted">
                              Last exported seq #{data.cloudwatch.lastExportSeq} at{' '}
                              {formatDateTime(data.cloudwatch.lastExportAt)}
                            </p>
                          ) : null}
                          {data.cloudwatch.lastExportError ? (
                            <p className="text-warning">{data.cloudwatch.lastExportError}</p>
                          ) : null}
                        </div>
                      </div>

                      {data.cloudwatch.consoleMetricsUrl || data.cloudwatch.consoleLogsUrl ? (
                        <div className="flex flex-wrap gap-3 border-t border-border pt-2 text-xs">
                          {data.cloudwatch.consoleMetricsUrl ? (
                            <a
                              href={data.cloudwatch.consoleMetricsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-accent hover:underline"
                            >
                              <span>EC2 CloudWatch Console</span>
                              <ExternalLinkIcon className="h-3 w-3" />
                            </a>
                          ) : null}
                          {data.cloudwatch.consoleLogsUrl ? (
                            <a
                              href={data.cloudwatch.consoleLogsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-accent hover:underline"
                            >
                              <span>CloudWatch Log Group</span>
                              <ExternalLinkIcon className="h-3 w-3" />
                            </a>
                          ) : null}
                        </div>
                      ) : null}
                    </Card>
                  </>
                )}
              </div>

              {/* Right: Recent incidents & owner-scoped project audit log */}
              <div className="space-y-4 lg:col-span-5">
                <Card className="p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-semibold text-ink">Project activity & incidents</h4>
                    <select
                      aria-label="Filter project activity outcome"
                      value={outcomeFilter ?? ''}
                      onChange={(e) => {
                        setActivityCursor(undefined);
                        setOutcomeFilter((e.target.value || undefined) as AuditOutcome | undefined);
                      }}
                      className="rounded-token border border-border bg-bg-secondary px-2 py-1 text-xs text-ink"
                    >
                      <option value="">All outcomes</option>
                      <option value="SUCCEEDED">Succeeded</option>
                      <option value="FAILED">Failed</option>
                      <option value="BLOCKED">Blocked</option>
                      <option value="CANCELLED">Cancelled</option>
                    </select>
                  </div>

                  {activityQuery.isLoading ? (
                    <Skeleton className="h-32 w-full" />
                  ) : !activityQuery.data || activityQuery.data.items.length === 0 ? (
                    <p className="text-xs text-ink-muted py-4 text-center">
                      No matching project audit entries yet.
                    </p>
                  ) : (
                    <ul className="divide-y divide-border">
                      {activityQuery.data.items.slice(0, 10).map((ev) => (
                        <li key={ev.id} className="py-2.5 text-xs space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-ink">{ev.action}</span>
                            <Badge
                              tone={
                                ev.outcome === 'SUCCEEDED'
                                  ? 'success'
                                  : ev.outcome === 'FAILED'
                                    ? 'danger'
                                    : 'warning'
                              }
                            >
                              {ev.outcome}
                            </Badge>
                          </div>
                          <p className="text-ink-secondary break-words">{ev.summary}</p>
                          <p className="font-mono text-[11px] text-ink-muted">
                            {formatDateTime(ev.occurredAt)} · {ev.target ?? 'PROJECT'}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}

                  {activityQuery.data?.nextCursor ? (
                    <Button
                      className="px-2.5 py-1 text-xs"
                      variant="secondary"
                      onClick={() => setActivityCursor(activityQuery.data!.nextCursor!)}
                    >
                      Load older entries
                    </Button>
                  ) : null}
                </Card>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
