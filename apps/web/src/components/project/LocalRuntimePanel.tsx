import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  type ApplicationRuntimeDto,
  RUNTIME_OPERATION_STATUS_LABELS,
  RUNTIME_OPERATION_TYPE_LABELS,
  type RuntimeLogEntryDto,
  type RuntimeOperationDto,
  type RuntimeOperationEventDto,
} from '@deployforge/contracts';
import { ApiClientError, api } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import {
  queryKeys,
  useDeploymentRunsQuery,
  useProjectRuntimeQuery,
  useRedeployArtifactMutation,
  useRemoveRuntimeMutation,
  useRestartRuntimeMutation,
  useStartRuntimeMutation,
  useStopRuntimeMutation,
} from '../../lib/queries';
import { ConfirmDialog } from '../ConfirmDialog';
import { CheckIcon, CopyIcon, ExternalLinkIcon } from '../ui/Icons';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';
import { RuntimeStateBadge } from './RunStatusBadge';
import { RuntimeLogViewer } from './RuntimeLogViewer';

function createKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatRolloutPhase(phase: string | null | undefined): string {
  switch (phase) {
    case 'STARTING':
    case 'CANDIDATE_STARTING':
      return 'Starting inactive candidate';
    case 'HEALTH_CHECKING':
      return 'Checking candidate readiness';
    case 'ROUTING':
      return 'Switching traffic';
    case 'STABILIZING':
      return 'Verifying routed stability';
    case 'RECOVERING':
      return 'Restoring previous release';
    case 'RECOVERED':
      return 'Recovered previous release';
    default:
      return phase || 'In progress';
  }
}

export function LocalRuntimePanel({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const runtimeQuery = useProjectRuntimeQuery(projectId, true);
  const runsQuery = useDeploymentRunsQuery(projectId, true);

  const startMutation = useStartRuntimeMutation(projectId);
  const stopMutation = useStopRuntimeMutation(projectId);
  const restartMutation = useRestartRuntimeMutation(projectId);
  const removeMutation = useRemoveRuntimeMutation(projectId);
  const redeployMutation = useRedeployArtifactMutation(projectId);

  const [liveRuntime, setLiveRuntime] = useState<ApplicationRuntimeDto | null>(null);
  const [liveOperation, setLiveOperation] = useState<RuntimeOperationDto | null>(null);
  const [eventsBySeq, setEventsBySeq] = useState<Map<number, RuntimeOperationEventDto>>(
    () => new Map(),
  );
  const [logsBySeq, setLogsBySeq] = useState<Map<number, RuntimeLogEntryDto>>(
    () => new Map(),
  );
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [activeActionKey, setActiveActionKey] = useState<string | null>(null);

  const lastSeqRef = useRef<number>(0);
  const lastLogSeqRef = useRef<number>(0);

  useEffect(() => {
    setLiveRuntime(null);
    setLiveOperation(null);
    setEventsBySeq(new Map());
    setLogsBySeq(new Map());
    lastSeqRef.current = 0;
    lastLogSeqRef.current = 0;
  }, [projectId]);

  useEffect(() => {
    const data = runtimeQuery.data;
    if (!data) return;
    setLiveRuntime(data.runtime);
    setLiveOperation(data.activeOperation);

    setEventsBySeq((prev) => {
      const next = new Map(prev);
      let maxSeq = lastSeqRef.current;
      for (const ev of data.events) {
        next.set(ev.seq, ev);
        if (ev.seq > maxSeq) maxSeq = ev.seq;
      }
      lastSeqRef.current = maxSeq;
      return next;
    });

    setLogsBySeq((prev) => {
      const next = new Map(prev);
      let maxLog = lastLogSeqRef.current;
      for (const l of data.logs) {
        next.set(l.seq, l);
        if (l.seq > maxLog) maxLog = l.seq;
      }
      lastLogSeqRef.current = maxLog;
      return next;
    });
  }, [runtimeQuery.data]);

  const runtime = liveRuntime ?? runtimeQuery.data?.runtime ?? null;
  const activeOp = liveOperation ?? runtimeQuery.data?.activeOperation ?? null;
  const hasRuntime = Boolean(runtime);

  useEffect(() => {
    if (!projectId || !hasRuntime || typeof EventSource === 'undefined') {
      return;
    }

    const url = api.getRuntimeStreamUrl(
      projectId,
      lastSeqRef.current,
      lastLogSeqRef.current,
    );
    const source = new EventSource(url, { withCredentials: true });

    const handleRuntimeState = (e: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(e.data) as {
          runtime: ApplicationRuntimeDto | null;
          activeOperation: RuntimeOperationDto | null;
        };
        setLiveRuntime(parsed.runtime);
        setLiveOperation(parsed.activeOperation);
        void queryClient.invalidateQueries({ queryKey: queryKeys.projectRuntime(projectId) });
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const handleOpEvent = (e: MessageEvent<string>) => {
      try {
        const ev = JSON.parse(e.data) as RuntimeOperationEventDto;
        if (ev.seq > lastSeqRef.current) lastSeqRef.current = ev.seq;
        setEventsBySeq((prev) => {
          const next = new Map(prev);
          next.set(ev.seq, ev);
          return next;
        });
      } catch {
        // Ignore malformed frame
      }
    };

    const handleLog = (e: MessageEvent<string>) => {
      try {
        const entry = JSON.parse(e.data) as RuntimeLogEntryDto;
        if (entry.seq > lastLogSeqRef.current) lastLogSeqRef.current = entry.seq;
        setLogsBySeq((prev) => {
          const next = new Map(prev);
          next.set(entry.seq, entry);
          return next;
        });
      } catch {
        // Ignore malformed log frame
      }
    };

    source.addEventListener('runtime-state', handleRuntimeState as EventListener);
    source.addEventListener('operation-event', handleOpEvent as EventListener);
    source.addEventListener('runtime-log', handleLog as EventListener);

    return () => {
      source.close();
    };
  }, [projectId, hasRuntime, queryClient]);

  const orderedEvents = useMemo(
    () => Array.from(eventsBySeq.values()).sort((a, b) => a.seq - b.seq).slice(-25),
    [eventsBySeq],
  );
  const orderedLogs = useMemo(
    () => Array.from(logsBySeq.values()).sort((a, b) => a.seq - b.seq),
    [logsBySeq],
  );

  const latestEligibleRun = useMemo(() => {
    const runs = runsQuery.data?.runs ?? [];
    return (
      runs.find(
        (r) =>
          r.target === 'LOCAL' &&
          r.latestArtifact &&
          r.latestArtifact.retained &&
          r.latestArtifact.smokeTestStatus === 'PASSED' &&
          r.latestScan?.policyOutcome === 'PASSED',
      ) ?? null
    );
  }, [runsQuery.data]);

  const infra = runtimeQuery.data;
  const anyMutationPending =
    startMutation.isPending ||
    stopMutation.isPending ||
    restartMutation.isPending ||
    removeMutation.isPending ||
    redeployMutation.isPending;
  const operationBusy = Boolean(
    activeOp && (activeOp.status === 'QUEUED' || activeOp.status === 'IN_PROGRESS'),
  );

  async function runAction(label: string, exec: (key: string) => Promise<unknown>) {
    if (anyMutationPending || operationBusy) return;
    setActionError(null);
    const key = createKey(label);
    setActiveActionKey(key);
    try {
      await exec(key);
      void runtimeQuery.refetch();
    } catch (error) {
      setActionError(
        error instanceof ApiClientError || error instanceof Error
          ? error.message
          : `Failed to execute ${label}.`,
      );
    } finally {
      setActiveActionKey(null);
    }
  }

  async function copyText(text: string, which: 'url' | 'digest') {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'url') {
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 1800);
      } else {
        setCopiedDigest(true);
        window.setTimeout(() => setCopiedDigest(false), 1800);
      }
    } catch {
      // Ignore if clipboard permission blocked
    }
  }

  const canOpenApp = Boolean(runtime && runtime.observedState === 'RUNNING' && runtime.applicationUrl);
  const canStart = Boolean(runtime && runtime.observedState === 'STOPPED' && runtime.activeArtifactId);
  const canStop = Boolean(
    runtime &&
      (runtime.observedState === 'RUNNING' ||
        runtime.observedState === 'UNHEALTHY' ||
        runtime.observedState === 'STARTING' ||
        runtime.observedState === 'HEALTH_CHECKING' ||
        runtime.observedState === 'ROUTING'),
  );
  const canRestart = Boolean(
    runtime &&
      (runtime.observedState === 'RUNNING' || runtime.observedState === 'UNHEALTHY'),
  );
  const canRemove = Boolean(
    runtime &&
      runtime.observedState !== 'REMOVED' &&
      runtime.observedState !== 'NOT_DEPLOYED',
  );

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-ink">Local application runtime</h2>
            <Badge tone="neutral">Local</Badge>
            {runtime ? <RuntimeStateBadge state={runtime.observedState} /> : null}
          </div>
          <p className="text-xs text-ink-muted">
            Isolated local container runtime behind app-gateway (:{infra?.appGatewayPort ?? 8083}). Local URLs work only on this machine.
          </p>
        </div>

        {canOpenApp && runtime ? (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              variant="secondary"
              className="min-w-[6.5rem] px-3 py-1.5 text-xs"
              onClick={() => void copyText(runtime.applicationUrl, 'url')}
            >
              {copiedUrl ? (
                <>
                  <CheckIcon className="h-3.5 w-3.5 text-success" />
                  <span>Copied URL</span>
                </>
              ) : (
                <>
                  <CopyIcon className="h-3.5 w-3.5 text-ink-muted" />
                  <span>Copy URL</span>
                </>
              )}
            </Button>
            <a
              href={runtime.applicationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="df-pressable inline-flex items-center justify-center gap-1.5 rounded-token bg-accent px-4 py-2 text-xs font-semibold text-[var(--df-accent-ink)] shadow-sm hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span>Open app</span>
              <ExternalLinkIcon className="h-3.5 w-3.5" />
            </a>
          </div>
        ) : null}
      </div>

      {infra && (!infra.runtimeRunnerAvailable || !infra.appGatewayAvailable) ? (
        <Alert
          tone="info"
          title="Local runtime engine unavailable"
          message="The restricted runtime-runner or app-gateway service is currently offline or unreachable. Start the local Compose stack to manage running applications."
        />
      ) : null}

      {actionError ? <Alert title="Runtime action failed" message={actionError} /> : null}

      {runtime?.lastErrorMessage ? (
        <Alert
          tone={runtime.observedState === 'RUNNING' ? 'info' : 'error'}
          title={runtime.lastErrorCode || 'Latest runtime warning'}
          message={runtime.lastErrorMessage}
        />
      ) : null}

      {runtimeQuery.isLoading ? (
        <div className="space-y-3" role="status" aria-label="Loading local runtime status">
          <Skeleton className="h-24 w-full" />
        </div>
      ) : runtimeQuery.isError ? (
        <Alert
          title="Could not load local runtime status"
          message={
            runtimeQuery.error instanceof Error
              ? runtimeQuery.error.message
              : 'Unable to fetch runtime status.'
          }
          action={
            <Button variant="secondary" onClick={() => void runtimeQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : !runtime || runtime.observedState === 'NOT_DEPLOYED' || runtime.observedState === 'REMOVED' ? (
        <div className="space-y-3">
          <p className="text-sm text-ink-secondary">
            {runtime?.observedState === 'REMOVED'
              ? `Local runtime resources were removed on ${runtime.removedAt ? formatDateTime(runtime.removedAt) : 'request'}. Historical builds, verified digests, and configurations remain preserved below.`
              : 'This project does not have an active local application deployment yet.'}
          </p>
          {latestEligibleRun?.latestArtifact ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div className="text-xs text-ink-muted">
                Latest verified artifact available:{' '}
                <span className="font-mono text-ink">
                  {latestEligibleRun.commitSha.slice(0, 7)}
                </span>{' '}
                ·{' '}
                <span className="font-mono text-ink">
                  {latestEligibleRun.latestArtifact.imageDigest.slice(0, 19)}
                </span>
              </div>
              <Button
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('deploy-artifact', (idempotencyKey) =>
                    redeployMutation.mutateAsync({
                      artifactId: latestEligibleRun.latestArtifact!.id,
                      imageDigest: latestEligibleRun.latestArtifact!.imageDigest,
                      idempotencyKey,
                    }),
                  )
                }
              >
                {activeActionKey ? 'Starting deploy...' : 'Deploy latest verified image'}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-ink-muted">
              Prepare a LOCAL snapshot below and click <strong>Deploy</strong> to build, verify, and publish your app locally.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          {/* Endpoint, Health & Runtime Identity */}
          <dl className="grid gap-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
            <div className="min-w-0 sm:col-span-2 lg:col-span-3">
              <dt className="font-medium uppercase tracking-wide text-ink-muted">
                Local application URL ({runtime.routeHostname})
              </dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2">
                <code className="break-all rounded-[var(--df-radius-sm)] border border-border bg-bg-secondary px-2.5 py-1 font-mono text-xs text-ink">
                  {runtime.applicationUrl}
                </code>
                {!canOpenApp ? (
                  <span className="text-ink-muted">
                    (Available once application reaches Running state)
                  </span>
                ) : null}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide text-ink-muted">
                Last health check
              </dt>
              <dd className="mt-1 text-ink">
                <span
                  className={
                    runtime.healthStatus === 'HEALTHY'
                      ? 'font-semibold text-success'
                      : runtime.healthStatus === 'UNHEALTHY'
                        ? 'font-semibold text-danger'
                        : 'text-ink-muted'
                  }
                >
                  {runtime.healthStatus}
                  {runtime.lastHealthHttpStatus ? ` (HTTP ${runtime.lastHealthHttpStatus})` : ''}
                </span>
                {runtime.lastHealthCheckedAt ? (
                  <span className="ml-1.5 font-mono tabular-nums text-ink-muted">
                    · {formatDateTime(runtime.lastHealthCheckedAt)}
                  </span>
                ) : null}
                {runtime.lastHealthError ? (
                  <p className="mt-0.5 break-words text-danger">{runtime.lastHealthError}</p>
                ) : null}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide text-ink-muted">
                Active commit &amp; branch
              </dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2">
                {runtime.activeCommitSha ? (
                  <CopyShaButton sha={runtime.activeCommitSha} />
                ) : (
                  <span className="text-ink-muted">—</span>
                )}
                {runtime.activeBranch ? (
                  <span className="font-mono text-ink-secondary">{runtime.activeBranch}</span>
                ) : null}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="font-medium uppercase tracking-wide text-ink-muted">
                Runtime identity &amp; framework
              </dt>
              <dd className="mt-1 font-mono tabular-nums text-ink">
                {runtime.activeFramework || '—'} · gen g{runtime.activeGeneration}
                {runtime.activeSlot ? ` · slot ${runtime.activeSlot}` : ''} · port{' '}
                {runtime.internalPort ?? '—'}
                {infra?.servingRelease ? ` · ${infra.servingRelease.source.toLowerCase().replace('_', ' ')}` : ''}
              </dd>
            </div>

            {runtime.activeImageDigest ? (
              <div className="min-w-0 sm:col-span-2 lg:col-span-3">
                <dt className="font-medium uppercase tracking-wide text-ink-muted">
                  Pinned immutable image digest
                </dt>
                <dd className="mt-1 flex flex-wrap items-center gap-2">
                  <code className="break-all font-mono text-ink-secondary">
                    {runtime.activeImageReference || runtime.activeImageDigest}
                  </code>
                  <Button
                    variant="secondary"
                    className="min-w-[6.25rem] px-2.5 py-0.5 text-[11px]"
                    onClick={() => void copyText(runtime.activeImageDigest!, 'digest')}
                  >
                    {copiedDigest ? 'Copied digest' : 'Copy digest'}
                  </Button>
                </dd>
              </div>
            ) : null}
          </dl>

          {runtime.activeFramework === 'REACT_VITE' ? (
            <p className="text-xs text-ink-muted">
              Note: Static React/Vite builds compile only public{' '}
              <code className="font-mono">VITE_*</code> values at build time; runtime server secrets
              are never injected into static bundles.
            </p>
          ) : null}

          {activeOp ? (
            <div className="rounded-token border border-[var(--df-accent-border)] bg-accent-soft px-4 py-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">
                  {RUNTIME_OPERATION_TYPE_LABELS[activeOp.type]} ·{' '}
                  {RUNTIME_OPERATION_STATUS_LABELS[activeOp.status]} ·{' '}
                  {formatRolloutPhase(activeOp.phase)}
                  {activeOp.slot ? ` (${activeOp.slot} slot)` : ''}
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  {!activeOp.cancelRequestedAt ? (
                    <button
                      type="button"
                      onClick={() => void api.cancelRuntimeOperation(projectId, activeOp.id).then(() => runtimeQuery.refetch()).catch(() => undefined)}
                      className="rounded border border-border bg-surface px-2 py-0.5 font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink"
                    >
                      Cancel
                    </button>
                  ) : (
                    <span className="text-ink-muted">Cancel requested</span>
                  )}
                  {activeOp.deploymentRunId ? (
                    <Link
                      to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(activeOp.deploymentRunId)}`}
                      className="font-medium text-accent hover:underline"
                    >
                      Inspect build run →
                    </Link>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {/* Lifecycle Controls */}
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            {canStart ? (
              <Button
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('start', (idempotencyKey) =>
                    startMutation.mutateAsync({ idempotencyKey }),
                  )
                }
              >
                {startMutation.isPending ? 'Starting...' : 'Start'}
              </Button>
            ) : null}

            {canStop ? (
              <Button
                variant="secondary"
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('stop', (idempotencyKey) =>
                    stopMutation.mutateAsync({ idempotencyKey }),
                  )
                }
              >
                {stopMutation.isPending ? 'Stopping...' : 'Stop'}
              </Button>
            ) : null}

            {canRestart ? (
              <Button
                variant="secondary"
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('restart', (idempotencyKey) =>
                    restartMutation.mutateAsync({ idempotencyKey }),
                  )
                }
              >
                {restartMutation.isPending ? 'Restarting...' : 'Restart'}
              </Button>
            ) : null}

            {latestEligibleRun?.latestArtifact ? (
              <Button
                variant="secondary"
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('redeploy', (idempotencyKey) =>
                    redeployMutation.mutateAsync({
                      artifactId: latestEligibleRun.latestArtifact!.id,
                      imageDigest: latestEligibleRun.latestArtifact!.imageDigest,
                      idempotencyKey,
                    }),
                  )
                }
              >
                {redeployMutation.isPending
                  ? 'Redeploying...'
                  : 'Redeploy latest verified image'}
              </Button>
            ) : null}

            {canRemove ? (
              <Button
                variant="danger"
                className="sm:ml-auto"
                disabled={anyMutationPending || operationBusy}
                onClick={() => setConfirmRemoveOpen(true)}
              >
                {removeMutation.isPending ? 'Removing...' : 'Remove application'}
              </Button>
            ) : null}
          </div>

          {orderedEvents.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-4">
              <h3 className="text-sm font-semibold text-ink">Runtime lifecycle events</h3>
              <ol className="max-h-56 divide-y divide-border overflow-y-auto rounded-token border border-border bg-bg-secondary">
                {orderedEvents.map((ev) => (
                  <li
                    key={ev.seq}
                    className="flex flex-col gap-1 px-3.5 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <span className="mr-2 font-mono tabular-nums text-ink-muted">
                        #{ev.seq}
                      </span>
                      <span className="mr-2 font-semibold text-ink">
                        {ev.phase || ev.status}
                      </span>
                      <span className="break-words text-ink-secondary">{ev.message}</span>
                    </div>
                    <time className="shrink-0 font-mono text-[11px] tabular-nums text-ink-muted">
                      {formatDateTime(ev.createdAt)}
                    </time>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          <div className="space-y-2 border-t border-border pt-4">
            <div>
              <h3 className="text-sm font-semibold text-ink">Application runtime logs</h3>
              <p className="text-xs text-ink-muted">
                Live redacted container stdout/stderr output (separate from Jenkins build logs).
              </p>
            </div>
            <RuntimeLogViewer
              logs={orderedLogs}
              isRunning={runtime.observedState === 'RUNNING'}
            />
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmRemoveOpen}
        title="Remove local application runtime"
        description="Removing this application withdraws its local Nginx route and deletes its managed runtime container and isolated project network. Your project, repository binding, environment configuration, and build history remain intact."
        confirmLabel="Remove application"
        isBusy={removeMutation.isPending}
        onCancel={() => setConfirmRemoveOpen(false)}
        onConfirm={() => {
          setConfirmRemoveOpen(false);
          void runAction('remove', (idempotencyKey) =>
            removeMutation.mutateAsync({ idempotencyKey }),
          );
        }}
      />
    </Card>
  );
}
