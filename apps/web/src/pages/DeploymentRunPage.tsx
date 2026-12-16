import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  type DeploymentEventDto,
  type DeploymentEventLevel,
  type DeploymentRunDto,
  DEPLOYMENT_RUN_STATUS_LABELS,
  isTerminalDeploymentRunStatus,
} from '@deployforge/contracts';
import { CopyShaButton } from '../components/project/CopyShaButton';
import { RunStatusBadge } from '../components/project/RunStatusBadge';
import { Alert, Badge, Button, Card } from '../components/ui/Primitives';
import { ApiClientError, api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  queryKeys,
  useCancelDeploymentRunMutation,
  useDeploymentRunDetailQuery,
  useProjectQuery,
  useRetryDeploymentRunMutation,
  useSessionQuery,
} from '../lib/queries';

function createRetryIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `retry-${crypto.randomUUID()}`;
  }
  return `retry-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function eventLevelLabel(level: DeploymentEventLevel): string {
  switch (level) {
    case 'ERROR':
      return 'Error';
    case 'WARN':
      return 'Warning';
    default:
      return 'Info';
  }
}

function eventLevelTone(
  level: DeploymentEventLevel,
): 'neutral' | 'warning' | 'danger' {
  switch (level) {
    case 'ERROR':
      return 'danger';
    case 'WARN':
      return 'warning';
    default:
      return 'neutral';
  }
}

type StreamConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'unavailable';

export function DeploymentRunPage() {
  const { id: projectId = '', runId = '' } = useParams<{
    id: string;
    runId: string;
  }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const sessionQuery = useSessionQuery();
  const isAuthenticated = Boolean(sessionQuery.data);
  const projectQuery = useProjectQuery(projectId, isAuthenticated);
  const runDetailQuery = useDeploymentRunDetailQuery(
    projectId,
    runId,
    isAuthenticated && Boolean(projectId) && Boolean(runId),
  );

  const cancelMutation = useCancelDeploymentRunMutation(projectId, runId);
  const retryMutation = useRetryDeploymentRunMutation(projectId, runId);

  const [liveRun, setLiveRun] = useState<DeploymentRunDto | null>(null);
  const [eventsBySeq, setEventsBySeq] = useState<Map<number, DeploymentEventDto>>(
    () => new Map(),
  );
  const [streamState, setStreamState] = useState<StreamConnectionState>('idle');
  const [actionError, setActionError] = useState<string | null>(null);
  const [retryIdempotencyKey, setRetryIdempotencyKey] = useState<string>(() =>
    createRetryIdempotencyKey(),
  );

  const lastSeqRef = useRef<number>(0);

  // Reset local streamed state when switching runs
  useEffect(() => {
    setLiveRun(null);
    setEventsBySeq(new Map());
    setStreamState('idle');
    setActionError(null);
    lastSeqRef.current = 0;
  }, [projectId, runId]);

  // Seed state from authoritative REST response
  useEffect(() => {
    const detail = runDetailQuery.data;
    if (!detail) {
      return;
    }

    setLiveRun((prev) => {
      if (!prev || prev.id !== detail.run.id) {
        return detail.run;
      }
      return detail.run.updatedAt >= prev.updatedAt ? detail.run : prev;
    });

    setEventsBySeq((prev) => {
      const next = new Map(prev);
      let maxSeq = lastSeqRef.current;
      for (const ev of detail.events) {
        next.set(ev.seq, ev);
        if (ev.seq > maxSeq) {
          maxSeq = ev.seq;
        }
      }
      lastSeqRef.current = maxSeq;
      return next;
    });
  }, [runDetailQuery.data]);

  const activeRun = liveRun ?? runDetailQuery.data?.run ?? null;
  const activeRunId = activeRun?.id ?? '';
  const isTerminal = activeRun ? isTerminalDeploymentRunStatus(activeRun.status) : false;

  // Connect authenticated SSE stream while the run is non-terminal
  useEffect(() => {
    if (!isAuthenticated || !projectId || !runId || !activeRunId) {
      return;
    }

    if (isTerminal) {
      setStreamState('closed');
      return;
    }

    if (typeof EventSource === 'undefined') {
      setStreamState('unavailable');
      return;
    }

    setStreamState('connecting');
    let closedByEffect = false;
    const streamUrl = api.getDeploymentRunStreamUrl(
      projectId,
      runId,
      lastSeqRef.current,
    );
    const source = new EventSource(streamUrl, { withCredentials: true });

    source.onopen = () => {
      if (!closedByEffect) {
        setStreamState('connected');
      }
    };

    const handleEventPayload = (messageEvent: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(messageEvent.data) as DeploymentEventDto;
        if (typeof parsed.seq === 'number') {
          if (parsed.seq > lastSeqRef.current) {
            lastSeqRef.current = parsed.seq;
          }
          setEventsBySeq((prev) => {
            if (prev.has(parsed.seq)) {
              return prev;
            }
            const next = new Map(prev);
            next.set(parsed.seq, parsed);
            return next;
          });
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    const handleRunState = (messageEvent: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(messageEvent.data) as DeploymentRunDto;
        setLiveRun(parsed);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.projectRuns(projectId),
        });
      } catch {
        // Ignore malformed run state payload
      }
    };

    const handleRunTerminal = (messageEvent: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(messageEvent.data) as DeploymentRunDto;
        setLiveRun(parsed);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.projectRuns(projectId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.projectRun(projectId, runId),
        });
      } catch {
        // Ignore malformed terminal payload
      } finally {
        setStreamState('closed');
        source.close();
      }
    };

    source.addEventListener('deployment-event', handleEventPayload as EventListener);
    source.addEventListener('run-state', handleRunState as EventListener);
    source.addEventListener('run-terminal', handleRunTerminal as EventListener);

    source.onerror = () => {
      if (closedByEffect) {
        return;
      }
      if (source.readyState === EventSource.CLOSED) {
        setStreamState('unavailable');
      } else {
        setStreamState('reconnecting');
      }
    };

    return () => {
      closedByEffect = true;
      source.close();
    };
  }, [isAuthenticated, projectId, runId, activeRunId, isTerminal, queryClient]);

  const orderedEvents = useMemo(
    () => Array.from(eventsBySeq.values()).sort((a, b) => a.seq - b.seq),
    [eventsBySeq],
  );

  async function handleCancel() {
    setActionError(null);
    try {
      const updated = await cancelMutation.mutateAsync();
      setLiveRun(updated.run);
      setEventsBySeq((prev) => {
        const next = new Map(prev);
        for (const ev of updated.events) {
          next.set(ev.seq, ev);
          if (ev.seq > lastSeqRef.current) {
            lastSeqRef.current = ev.seq;
          }
        }
        return next;
      });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Unable to cancel deployment run.',
      );
    }
  }

  async function handleRetry() {
    setActionError(null);
    try {
      const newRun = await retryMutation.mutateAsync({
        idempotencyKey: retryIdempotencyKey,
      });
      setRetryIdempotencyKey(createRetryIdempotencyKey());
      navigate(
        `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(newRun.id)}`,
      );
    } catch (error) {
      if (error instanceof ApiClientError && error.statusCode === 409) {
        setRetryIdempotencyKey(createRetryIdempotencyKey());
      }
      setActionError(
        error instanceof Error ? error.message : 'Unable to retry deployment run.',
      );
    }
  }

  if (runDetailQuery.isLoading) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
        <Card className="p-6">
          <p className="text-sm text-ink-muted">Loading deployment run...</p>
        </Card>
      </div>
    );
  }

  if (runDetailQuery.isError) {
    const isNotFound =
      runDetailQuery.error instanceof ApiClientError &&
      runDetailQuery.error.statusCode === 404;

    return (
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 space-y-4">
        <Link
          to={projectId ? `/projects/${encodeURIComponent(projectId)}` : '/workspace'}
          className="text-sm font-medium text-accent hover:underline"
        >
          ← Back to project
        </Link>
        <Alert
          title={isNotFound ? 'Deployment run not found' : 'Could not load deployment run'}
          message={
            isNotFound
              ? 'This deployment run does not exist or is not accessible with your account.'
              : runDetailQuery.error instanceof Error
                ? runDetailQuery.error.message
                : 'Unable to load deployment run details.'
          }
          action={
            isNotFound ? undefined : (
              <Button variant="secondary" onClick={() => void runDetailQuery.refetch()}>
                Retry
              </Button>
            )
          }
        />
      </div>
    );
  }

  if (!activeRun) {
    return null;
  }

  const canCancel =
    activeRun.status === 'QUEUED' || activeRun.status === 'VALIDATING';
  const canRetry =
    activeRun.status === 'FAILED' || activeRun.status === 'CANCELLED';

  const streamLabel =
    streamState === 'connected'
      ? 'Live stream connected'
      : streamState === 'connecting'
        ? 'Connecting live stream...'
        : streamState === 'reconnecting'
          ? 'Reconnecting stream...'
          : streamState === 'closed'
            ? 'Final state recorded'
            : streamState === 'unavailable'
              ? 'Stream disconnected — showing persisted history'
              : 'Persisted history';

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-10 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to={`/projects/${encodeURIComponent(projectId)}`}
          className="text-sm font-medium text-accent hover:underline"
        >
          ← Back to {projectQuery.data?.name || 'project'}
        </Link>
        <RunStatusBadge status={activeRun.status} />
      </div>

      {actionError ? <Alert message={actionError} /> : null}

      <Card className="p-6 space-y-5">
        <div className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-ink">Deployment run</h1>
              <Badge tone="neutral">{activeRun.target}</Badge>
              <RunStatusBadge status={activeRun.status} />
            </div>
            <p className="break-all font-mono text-xs text-ink-muted">
              Run ID: {activeRun.id}
            </p>
            {activeRun.retryOfRunId ? (
              <p className="text-xs text-ink-secondary">
                Linked retry of{' '}
                <Link
                  to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(activeRun.retryOfRunId)}`}
                  className="font-mono text-accent hover:underline"
                >
                  {activeRun.retryOfRunId}
                </Link>
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {canCancel ? (
              <Button
                variant="danger"
                onClick={() => void handleCancel()}
                disabled={
                  cancelMutation.isPending || activeRun.cancelRequestedAt !== null
                }
              >
                {cancelMutation.isPending || activeRun.cancelRequestedAt !== null
                  ? 'Cancelling...'
                  : 'Cancel run'}
              </Button>
            ) : null}

            {canRetry ? (
              <Button
                onClick={() => void handleRetry()}
                disabled={retryMutation.isPending}
              >
                {retryMutation.isPending ? 'Queueing retry...' : 'Retry run'}
              </Button>
            ) : null}
          </div>
        </div>

        {activeRun.status === 'READY_FOR_BUILD' ? (
          <Alert
            tone="success"
            title="Ready for build"
            message="Preflight validation passed for this immutable snapshot. This run is ready for the future Jenkins build handoff."
          />
        ) : null}

        {activeRun.status === 'FAILED' ? (
          <Alert
            tone="error"
            title={
              activeRun.failureCode
                ? `Validation failed (${activeRun.failureCode})`
                : 'Validation failed'
            }
            message={`${activeRun.failureMessage || 'Preflight validation failed.'} ${
              activeRun.failureRetryable
                ? 'This was a temporary failure that exhausted automatic retries; you can retry this snapshot.'
                : 'Resolve the underlying issue before retrying this snapshot.'
            }`}
          />
        ) : null}

        {activeRun.status === 'CANCELLED' ? (
          <Alert
            tone="info"
            title="Run cancelled"
            message="This deployment run was cancelled before reaching Ready for build. Terminal history remains intact."
          />
        ) : null}

        {activeRun.status === 'VALIDATING' && activeRun.cancelRequestedAt ? (
          <Alert
            tone="info"
            title="Cancellation requested"
            message="Waiting for the active validation checkpoint to stop cooperatively."
          />
        ) : null}

        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Repository &amp; branch
            </dt>
            <dd className="mt-1 break-all font-mono text-xs text-ink">
              {activeRun.repoFullName} @ {activeRun.branch}
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Commit SHA
            </dt>
            <dd className="mt-1">
              <CopyShaButton sha={activeRun.commitSha} />
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Immutable configuration
            </dt>
            <dd className="mt-1 break-words font-mono text-xs text-ink">
              {activeRun.configSnapshot.framework} v{activeRun.configVersion} (root:{' '}
              {activeRun.configSnapshot.repoRoot})
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Attempt &amp; snapshot
            </dt>
            <dd className="mt-1 break-all text-xs text-ink tabular-nums">
              Attempt {activeRun.attemptNumber} of {activeRun.maxAttempts} · Snapshot{' '}
              <code className="font-mono">{activeRun.preparedDeploymentId.slice(0, 8)}</code>
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Variable references
            </dt>
            <dd className="mt-1 break-words text-xs text-ink-secondary">
              {activeRun.variableRefs.length === 0
                ? 'None configured'
                : activeRun.variableRefs
                    .map(
                      (v) =>
                        `${v.key}:v${v.version}${v.isSecret ? ' (secret)' : ''}`,
                    )
                    .join(', ')}
            </dd>
          </div>

          <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Timestamps
            </dt>
            <dd className="mt-1 space-y-0.5 text-xs tabular-nums text-ink-secondary">
              <div>Queued: {formatDateTime(activeRun.queuedAt)}</div>
              {activeRun.startedAt ? (
                <div>Started: {formatDateTime(activeRun.startedAt)}</div>
              ) : null}
              {activeRun.readyForBuildAt ? (
                <div>Ready for build: {formatDateTime(activeRun.readyForBuildAt)}</div>
              ) : null}
              {activeRun.cancelledAt ? (
                <div>Cancelled: {formatDateTime(activeRun.cancelledAt)}</div>
              ) : null}
              {activeRun.finishedAt &&
              !activeRun.readyForBuildAt &&
              !activeRun.cancelledAt ? (
                <div>Finished: {formatDateTime(activeRun.finishedAt)}</div>
              ) : null}
            </dd>
          </div>
        </dl>
      </Card>

      <Card className="p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">Event timeline</h2>
            <p className="mt-0.5 text-xs text-ink-muted">{streamLabel}</p>
          </div>
          <Button
            variant="secondary"
            className="px-3 py-1.5 text-xs"
            onClick={() => void runDetailQuery.refetch()}
            disabled={runDetailQuery.isFetching}
          >
            {runDetailQuery.isFetching ? 'Refreshing...' : 'Refresh'}
          </Button>
        </div>

        {orderedEvents.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No events recorded for this run yet.
          </p>
        ) : (
          <ol className="space-y-3" aria-label="Deployment run timeline">
            {orderedEvents.map((event) => (
              <li
                key={event.seq}
                className="rounded-token border border-border bg-surface p-3.5 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-ink-muted tabular-nums">
                      #{event.seq}
                    </span>
                    <Badge tone={eventLevelTone(event.level)}>
                      {eventLevelLabel(event.level)}
                    </Badge>
                    <span className="text-xs font-medium text-ink">
                      {DEPLOYMENT_RUN_STATUS_LABELS[event.status]}
                    </span>
                    {event.attemptNumber > 0 ? (
                      <span className="text-xs text-ink-muted tabular-nums">
                        Attempt {event.attemptNumber}
                      </span>
                    ) : null}
                  </div>
                  <time
                    dateTime={event.createdAt}
                    className="shrink-0 text-xs tabular-nums text-ink-muted"
                  >
                    {formatDateTime(event.createdAt)}
                  </time>
                </div>

                <p className="break-words text-sm text-ink">{event.message}</p>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
