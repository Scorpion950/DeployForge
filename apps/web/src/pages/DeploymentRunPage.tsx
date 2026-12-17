import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  BUILD_STAGE_LABELS,
  BUILD_STAGE_STATUS_LABELS,
  type BuildArtifactDto,
  type BuildLogEntryDto,
  type BuildStageDto,
  type BuildStageStatus,
  type DeploymentEventDto,
  type DeploymentEventLevel,
  type DeploymentRunDto,
  DEPLOYMENT_RUN_STATUS_LABELS,
  type VulnerabilityScanResultDto,
  isActiveDeploymentRunStatus,
  isTerminalDeploymentRunStatus,
} from '@deployforge/contracts';
import { PageHeader } from '../components/PageHeader';
import { BuildLogViewer } from '../components/project/BuildLogViewer';
import { CopyShaButton } from '../components/project/CopyShaButton';
import { RunStatusBadge } from '../components/project/RunStatusBadge';
import { CheckIcon, CopyIcon, ExternalLinkIcon } from '../components/ui/Icons';
import { Alert, Badge, Button, Card, Skeleton } from '../components/ui/Primitives';
import { ApiClientError, api } from '../lib/api';
import {
  formatBytes,
  formatDateTime,
  formatDurationMs,
} from '../lib/format';
import {
  queryKeys,
  useCancelDeploymentRunMutation,
  useDeployArtifactMutation,
  useDeploymentRunDetailQuery,
  useProjectBuildStatusQuery,
  useProjectQuery,
  useProjectRuntimeQuery,
  useRetryDeploymentRunMutation,
  useSessionQuery,
  useStartBuildMutation,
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

function stageBadgeTone(
  status: BuildStageStatus,
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'RUNNING':
      return 'accent';
    case 'SUCCEEDED':
      return 'success';
    case 'FAILED':
    case 'TIMED_OUT':
      return 'danger';
    case 'CANCELLED':
    case 'SKIPPED':
      return 'warning';
    default:
      return 'neutral';
  }
}

function StageStatusIcon({ status }: { status: BuildStageStatus }) {
  if (status === 'SUCCEEDED') {
    return (
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--df-success-border)] bg-[var(--df-success-soft)] text-success">
        <CheckIcon className="h-3 w-3" />
      </span>
    );
  }
  if (status === 'RUNNING') {
    return (
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--df-accent-border)] bg-accent-soft">
        <span className="h-2 w-2 rounded-full bg-accent animate-pulse motion-reduce:animate-none" />
      </span>
    );
  }
  if (status === 'FAILED' || status === 'TIMED_OUT') {
    return (
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--df-danger-border)] bg-[var(--df-danger-soft)] font-mono text-[10px] font-bold text-danger">
        !
      </span>
    );
  }
  return (
    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-surface-muted">
      <span className="h-1.5 w-1.5 rounded-full bg-ink-muted" />
    </span>
  );
}

type StreamConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'unavailable';

function CopyTextButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore if clipboard permission blocked
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={`Copy ${label}`}
      className="df-pressable inline-flex min-w-[5.75rem] items-center justify-center gap-1 rounded-[var(--df-radius-sm)] border border-border bg-surface px-2 py-0.5 text-xs font-medium text-ink-secondary hover:border-border-strong hover:bg-surface-muted hover:text-ink cursor-pointer"
    >
      {copied ? (
        <>
          <CheckIcon className="h-3 w-3 text-success" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <CopyIcon className="h-3 w-3 text-ink-muted" />
          <span>Copy {label}</span>
        </>
      )}
    </button>
  );
}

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
  const buildStatusQuery = useProjectBuildStatusQuery(
    projectId,
    isAuthenticated && Boolean(projectId),
  );
  const runDetailQuery = useDeploymentRunDetailQuery(
    projectId,
    runId,
    isAuthenticated && Boolean(projectId) && Boolean(runId),
  );

  const cancelMutation = useCancelDeploymentRunMutation(projectId, runId);
  const retryMutation = useRetryDeploymentRunMutation(projectId, runId);
  const startBuildMutation = useStartBuildMutation(projectId, runId);
  const deployArtifactMutation = useDeployArtifactMutation(projectId);
  const runtimeQuery = useProjectRuntimeQuery(
    projectId,
    isAuthenticated && Boolean(projectId),
  );

  const [liveRun, setLiveRun] = useState<DeploymentRunDto | null>(null);
  const [eventsBySeq, setEventsBySeq] = useState<Map<number, DeploymentEventDto>>(
    () => new Map(),
  );
  const [logsBySeq, setLogsBySeq] = useState<Map<number, BuildLogEntryDto>>(
    () => new Map(),
  );
  const [liveStages, setLiveStages] = useState<BuildStageDto[] | null>(null);
  const [streamState, setStreamState] = useState<StreamConnectionState>('idle');
  const [actionError, setActionError] = useState<string | null>(null);
  const [retryIdempotencyKey, setRetryIdempotencyKey] = useState<string>(() =>
    createRetryIdempotencyKey(),
  );

  const lastSeqRef = useRef<number>(0);
  const lastLogSeqRef = useRef<number>(0);

  useEffect(() => {
    setLiveRun(null);
    setEventsBySeq(new Map());
    setLogsBySeq(new Map());
    setLiveStages(null);
    setStreamState('idle');
    setActionError(null);
    lastSeqRef.current = 0;
    lastLogSeqRef.current = 0;
  }, [projectId, runId]);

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

    if (detail.stages) {
      setLiveStages(detail.stages);
    }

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

    if (detail.logs) {
      setLogsBySeq((prev) => {
        const next = new Map(prev);
        let maxLogSeq = lastLogSeqRef.current;
        for (const entry of detail.logs) {
          next.set(entry.seq, entry);
          if (entry.seq > maxLogSeq) {
            maxLogSeq = entry.seq;
          }
        }
        lastLogSeqRef.current = maxLogSeq;
        return next;
      });
    }
  }, [runDetailQuery.data]);

  const activeRun = liveRun ?? runDetailQuery.data?.run ?? null;
  const activeRunId = activeRun?.id ?? '';
  const isStreamTerminal = activeRun
    ? isTerminalDeploymentRunStatus(activeRun.status) ||
      (activeRun.status === 'READY_FOR_BUILD' && !activeRun.autoStartBuild)
    : false;

  useEffect(() => {
    if (!isAuthenticated || !projectId || !runId || !activeRunId) {
      return;
    }

    if (isStreamTerminal) {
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
      lastLogSeqRef.current,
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

    const handleBuildLogPayload = (messageEvent: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(messageEvent.data) as BuildLogEntryDto;
        if (typeof parsed.seq === 'number') {
          if (parsed.seq > lastLogSeqRef.current) {
            lastLogSeqRef.current = parsed.seq;
          }
          setLogsBySeq((prev) => {
            if (prev.has(parsed.seq)) {
              return prev;
            }
            const next = new Map(prev);
            next.set(parsed.seq, parsed);
            return next;
          });
        }
      } catch {
        // Ignore malformed build log payload
      }
    };

    const handleBuildStagesPayload = (messageEvent: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(messageEvent.data) as BuildStageDto[];
        if (Array.isArray(parsed)) {
          setLiveStages(parsed);
        }
      } catch {
        // Ignore malformed stages payload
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
    source.addEventListener('build-log', handleBuildLogPayload as EventListener);
    source.addEventListener('build-stages', handleBuildStagesPayload as EventListener);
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
  }, [isAuthenticated, projectId, runId, activeRunId, isStreamTerminal, queryClient]);

  const orderedEvents = useMemo(
    () => Array.from(eventsBySeq.values()).sort((a, b) => a.seq - b.seq),
    [eventsBySeq],
  );

  const orderedLogs = useMemo(
    () => Array.from(logsBySeq.values()).sort((a, b) => a.seq - b.seq),
    [logsBySeq],
  );

  const stages = liveStages ?? runDetailQuery.data?.stages ?? [];
  const latestArtifact: BuildArtifactDto | null =
    activeRun?.latestArtifact ?? runDetailQuery.data?.latestArtifact ?? null;
  const latestScan: VulnerabilityScanResultDto | null =
    activeRun?.latestScan ?? runDetailQuery.data?.latestScan ?? null;

  async function handleStartBuild() {
    setActionError(null);
    try {
      const updated = await startBuildMutation.mutateAsync();
      setLiveRun(updated.run);
      if (updated.stages) setLiveStages(updated.stages);
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Unable to start build.',
      );
    }
  }

  async function handleCancel() {
    setActionError(null);
    try {
      const updated = await cancelMutation.mutateAsync();
      setLiveRun(updated.run);
      if (updated.stages) setLiveStages(updated.stages);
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

  const projectBreadcrumb = {
    label: projectQuery.data?.name || 'Project',
    to: `/projects/${encodeURIComponent(projectId)}`,
  };

  if (runDetailQuery.isLoading) {
    return (
      <div className="min-w-0">
        <PageHeader
          title="Loading run..."
          breadcrumbs={[
            { label: 'Projects', to: '/workspace' },
            projectBreadcrumb,
            { label: 'Run details' },
          ]}
        />
        <div
          aria-label="Loading deployment run"
          role="status"
          className="px-6 py-6 sm:px-8 lg:px-10 space-y-4"
        >
          <Skeleton className="h-44 w-full rounded-token-lg" />
          <Skeleton className="h-64 w-full rounded-token-lg" />
        </div>
      </div>
    );
  }

  if (runDetailQuery.isError) {
    const isNotFound =
      runDetailQuery.error instanceof ApiClientError &&
      runDetailQuery.error.statusCode === 404;

    return (
      <div className="min-w-0">
        <PageHeader
          title={isNotFound ? 'Deployment run not found' : 'Could not load deployment run'}
          breadcrumbs={[
            { label: 'Projects', to: '/workspace' },
            projectBreadcrumb,
            { label: 'Run unavailable' },
          ]}
        />
        <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-4">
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
              isNotFound ? (
                <Link
                  to={projectId ? `/projects/${encodeURIComponent(projectId)}` : '/workspace'}
                  className="df-pressable inline-flex items-center rounded-token border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted"
                >
                  Back to project
                </Link>
              ) : (
                <Button variant="secondary" onClick={() => void runDetailQuery.refetch()}>
                  Retry
                </Button>
              )
            }
          />
        </div>
      </div>
    );
  }

  if (!activeRun) {
    return null;
  }

  const isActive = isActiveDeploymentRunStatus(activeRun.status);
  const canStartBuild = activeRun.status === 'READY_FOR_BUILD';
  const canCancel = isActive;
  const canRetry =
    activeRun.status === 'FAILED' ||
    activeRun.status === 'CANCELLED' ||
    activeRun.status === 'TIMED_OUT';

  const startTime = activeRun.buildStartedAt ?? activeRun.startedAt;
  const totalDurationMs =
    startTime && activeRun.finishedAt
      ? new Date(activeRun.finishedAt).getTime() - new Date(startTime).getTime()
      : null;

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

  const buildStatus = buildStatusQuery.data;

  const headerActions = (
    <>
      {canStartBuild ? (
        <Button
          onClick={() => void handleStartBuild()}
          disabled={
            startBuildMutation.isPending ||
            buildStatus?.executionAuthorizedForRepo === false
          }
        >
          {startBuildMutation.isPending ? 'Queueing build...' : 'Build image'}
        </Button>
      ) : null}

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
    </>
  );

  return (
    <div className="min-w-0">
      <PageHeader
        title="Deployment run"
        breadcrumbs={[
          { label: 'Projects', to: '/workspace' },
          projectBreadcrumb,
          { label: `Run #${activeRun.id.slice(0, 8)}` },
        ]}
        badge={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="neutral">{activeRun.target}</Badge>
            <RunStatusBadge status={activeRun.status} />
          </div>
        }
        actions={headerActions}
      />

      <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-6">
        {actionError ? <Alert message={actionError} /> : null}

        <Card className="p-6 space-y-5">
          <div className="flex flex-col gap-2 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-1">
              <p className="break-all font-mono text-xs text-ink-muted">
                Run ID: {activeRun.id}
              </p>
              {activeRun.jenkinsBuildNumber ? (
                <p className="font-mono text-xs text-ink-secondary tabular-nums">
                  Jenkins Build #{activeRun.jenkinsBuildNumber}
                  {activeRun.jenkinsJobName ? ` (${activeRun.jenkinsJobName})` : ''}
                </p>
              ) : null}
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
            <Link
              to={`/projects/${encodeURIComponent(projectId)}?tab=builds`}
              className="text-xs font-medium text-ink-secondary hover:text-ink transition-colors shrink-0"
            >
              View project builds &amp; runtime →
            </Link>
          </div>

          {activeRun.status === 'RUNNING' ? (
            <Alert
              tone="success"
              title="Running locally"
              message={`Application container is healthy and routed at ${runtimeQuery.data?.runtime?.applicationUrl || 'your local app gateway URL'}.`}
              action={
                runtimeQuery.data?.runtime?.applicationUrl ? (
                  <a
                    href={runtimeQuery.data.runtime.applicationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="df-pressable inline-flex items-center gap-1.5 rounded-token bg-accent px-3 py-1.5 text-xs font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                  >
                    <span>Open app</span>
                    <ExternalLinkIcon className="h-3.5 w-3.5" />
                  </a>
                ) : undefined
              }
            />
          ) : null}

          {activeRun.status === 'STARTING' ||
          activeRun.status === 'HEALTH_CHECKING' ||
          activeRun.status === 'ROUTING' ? (
            <Alert
              tone="info"
              title={DEPLOYMENT_RUN_STATUS_LABELS[activeRun.status]}
              message="Verified image is being launched in an isolated project network, checked for readiness, and routed through the local Nginx application gateway."
            />
          ) : null}

          {activeRun.status === 'IMAGE_READY' ? (
            <Alert
              tone="success"
              title="Image ready"
              message="Application build, Trivy vulnerability scan, and container smoke check succeeded. Deploy this verified digest locally or review artifact details below."
            />
          ) : null}

          {activeRun.status === 'READY_FOR_BUILD' ? (
            <Alert
              tone="info"
              title="Ready for build"
              message={
                buildStatus?.executionAuthorizedForRepo === false
                  ? buildStatus.executionPolicyReason ||
                    'Repository is not authorized for build execution.'
                  : 'Preflight validation passed. Click Build image to execute this immutable revision in Jenkins.'
              }
            />
          ) : null}

          {activeRun.status === 'FAILED' || activeRun.status === 'TIMED_OUT' ? (
            <Alert
              tone="error"
              title={
                activeRun.failureCode
                  ? `${activeRun.status === 'TIMED_OUT' ? 'Timed out' : 'Execution failed'} (${activeRun.failureCode})`
                  : 'Execution failed'
              }
              message={`${activeRun.failureMessage || 'Deployment execution failed.'} You can inspect the logs below and retry this snapshot once the issue is resolved.`}
            />
          ) : null}

          {activeRun.status === 'CANCELLED' ? (
            <Alert
              tone="info"
              title="Run cancelled"
              message="This deployment run was cancelled cleanly. Recorded history and logs remain intact."
            />
          ) : null}

          {isActive && activeRun.cancelRequestedAt ? (
            <Alert
              tone="info"
              title="Cancellation requested"
              message="Stopping active execution at the next checkpoint."
            />
          ) : null}

          <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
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
                {activeRun.configSnapshot.containerPort
                  ? ` · port ${activeRun.configSnapshot.containerPort}`
                  : ''}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Attempts &amp; duration
              </dt>
              <dd className="mt-1 break-all font-mono text-xs tabular-nums text-ink">
                Preflight {activeRun.attemptNumber}/{activeRun.maxAttempts} · Build{' '}
                {activeRun.buildAttemptNumber} · {formatDurationMs(totalDurationMs)}
                {activeRun.jenkinsQueueId
                  ? ` · Queue #${activeRun.jenkinsQueueId}`
                  : ''}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Variable references
              </dt>
              <dd className="mt-1 break-words font-mono text-xs text-ink-secondary">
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
              <dd className="mt-1 space-y-0.5 font-mono text-xs tabular-nums text-ink-secondary">
                <div>Queued: {formatDateTime(activeRun.queuedAt)}</div>
                {activeRun.buildStartedAt ? (
                  <div>Build started: {formatDateTime(activeRun.buildStartedAt)}</div>
                ) : null}
                {activeRun.imageReadyAt ? (
                  <div>Image ready: {formatDateTime(activeRun.imageReadyAt)}</div>
                ) : null}
                {activeRun.cancelledAt ? (
                  <div>Cancelled: {formatDateTime(activeRun.cancelledAt)}</div>
                ) : null}
                {activeRun.timedOutAt ? (
                  <div>Timed out: {formatDateTime(activeRun.timedOutAt)}</div>
                ) : null}
              </dd>
            </div>
          </dl>
        </Card>

        {stages.length > 0 ? (
          <Card className="p-6 space-y-4">
            <div className="border-b border-border pb-3">
              <h2 className="text-lg font-semibold text-ink">Build stages</h2>
              <p className="mt-0.5 text-xs text-ink-muted">
                Stages reflect real execution progress inside the isolated Jenkins and BuildKit pipeline.
              </p>
            </div>
            <ol className="divide-y divide-border rounded-token border border-border bg-bg-secondary" aria-label="Build stage timeline">
              {stages.map((st) => (
                <li
                  key={st.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 transition-colors duration-150"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <StageStatusIcon status={st.status} />
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs tabular-nums text-ink-muted">
                          0{st.orderIndex}
                        </span>
                        <span className="text-sm font-medium text-ink">
                          {BUILD_STAGE_LABELS[st.stage] ?? st.stage}
                        </span>
                        <Badge tone={stageBadgeTone(st.status)}>
                          {BUILD_STAGE_STATUS_LABELS[st.status] ?? st.status}
                        </Badge>
                      </div>
                      {st.summary ? (
                        <p className="break-words text-xs text-ink-secondary">{st.summary}</p>
                      ) : null}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-ink-muted">
                    {formatDurationMs(st.durationMs)}
                  </span>
                </li>
              ))}
            </ol>
          </Card>
        ) : null}

        {latestArtifact ? (
          <Card className="p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <div>
                <h2 className="text-lg font-semibold text-ink">Immutable OCI artifact</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  Verified in local private registry by immutable SHA-256 digest and smoke-checked.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="success">Verified in registry</Badge>
                {latestArtifact.smokeTestStatus ? (
                  <Badge
                    tone={
                      latestArtifact.smokeTestStatus === 'PASSED'
                        ? 'success'
                        : latestArtifact.smokeTestStatus === 'FAILED'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    Smoke test {latestArtifact.smokeTestStatus.toLowerCase()}
                    {latestArtifact.smokeTestHttpStatus
                      ? ` (HTTP ${latestArtifact.smokeTestHttpStatus})`
                      : ''}
                  </Badge>
                ) : null}
                {latestArtifact.retained &&
                latestArtifact.smokeTestStatus === 'PASSED' &&
                latestScan?.policyOutcome === 'PASSED' ? (
                  <Button
                    className="px-3 py-1 text-xs"
                    disabled={deployArtifactMutation.isPending}
                    onClick={() => {
                      const key = `deploy-art-${latestArtifact.id}-${Date.now()}`;
                      void deployArtifactMutation
                        .mutateAsync({
                          target: activeRun.target,
                          artifactId: latestArtifact.id,
                          imageDigest: latestArtifact.imageDigest,
                          idempotencyKey: key,
                        })
                        .then(() => {
                          navigate(`/projects/${encodeURIComponent(projectId)}?tab=builds`);
                        })
                        .catch((err) => {
                          setActionError(
                            err instanceof Error
                              ? err.message
                              : 'Unable to deploy verified image.',
                          );
                        });
                    }}
                  >
                    {deployArtifactMutation.isPending
                      ? 'Deploying...'
                      : activeRun.target === 'AWS'
                        ? 'Deploy to AWS'
                        : 'Deploy this verified image'}
                  </Button>
                ) : null}
              </div>
            </div>

            <dl className="grid gap-4 text-sm sm:grid-cols-2">
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Immutable image reference
                </dt>
                <dd className="mt-1 flex flex-wrap items-center gap-2">
                  <code className="break-all rounded-[var(--df-radius-sm)] border border-border bg-bg-secondary px-2.5 py-1 font-mono text-xs text-ink">
                    {latestArtifact.imageReference}
                  </code>
                  <CopyTextButton value={latestArtifact.imageReference} label="ref" />
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Registry manifest digest
                </dt>
                <dd className="mt-1 flex flex-wrap items-center gap-2">
                  <code className="break-all font-mono text-xs text-ink">
                    {latestArtifact.imageDigest}
                  </code>
                  <CopyTextButton value={latestArtifact.imageDigest} label="digest" />
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Size &amp; build duration
                </dt>
                <dd className="mt-1 text-xs tabular-nums text-ink">
                  {formatBytes(latestArtifact.sizeBytes)} · Built in{' '}
                  {formatDurationMs(latestArtifact.buildDurationMs)}
                  {latestArtifact.jenkinsBuildNumber
                    ? ` (Jenkins #${latestArtifact.jenkinsBuildNumber})`
                    : ''}
                </dd>
              </div>

              {latestArtifact.localImageId ? (
                <div className="min-w-0">
                  <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Local image ID
                  </dt>
                  <dd className="mt-1 flex flex-wrap items-center gap-2">
                    <code className="break-all font-mono text-xs text-ink-secondary">
                      {latestArtifact.localImageId}
                    </code>
                    <CopyTextButton value={latestArtifact.localImageId} label="image ID" />
                  </dd>
                </div>
              ) : null}

              {latestArtifact.archiveChecksum ? (
                <div className="min-w-0">
                  <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Source archive SHA-256
                  </dt>
                  <dd className="mt-1">
                    <code className="break-all font-mono text-xs text-ink-secondary">
                      {latestArtifact.archiveChecksum}
                    </code>
                  </dd>
                </div>
              ) : null}

              {latestArtifact.smokeTestSummary ? (
                <div className="min-w-0 sm:col-span-2">
                  <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Isolated smoke verification
                  </dt>
                  <dd className="mt-1 break-words text-xs text-ink-secondary">
                    {latestArtifact.smokeTestSummary}
                  </dd>
                </div>
              ) : null}
            </dl>
          </Card>
        ) : null}

        {latestScan ? (
          <Card className="p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <div>
                <h2 className="text-lg font-semibold text-ink">Vulnerability scan</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  {latestScan.scannerVersion}
                  {latestScan.dbFreshness ? ` · ${latestScan.dbFreshness}` : ''} · Scanned{' '}
                  {formatDateTime(latestScan.scannedAt)}
                </p>
              </div>
              <Badge
                tone={
                  latestScan.policyOutcome === 'PASSED' ? 'success' : 'danger'
                }
              >
                {latestScan.policyOutcome === 'PASSED'
                  ? 'Policy passed'
                  : latestScan.policyOutcome === 'FAILED_POLICY'
                    ? 'Policy blocked'
                    : 'Scanner error'}
              </Badge>
            </div>

            {latestScan.infrastructureError ? (
              <Alert
                tone="error"
                title="Scanner infrastructure failure"
                message={latestScan.infrastructureError}
              />
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-ink-secondary">{latestScan.policySummary}</p>
                <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
                  <div className="rounded-token border border-border bg-bg-secondary px-3 py-2">
                    <div className="text-ink-muted">Critical</div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-ink">
                      {latestScan.criticalCount}
                    </div>
                  </div>
                  <div className="rounded-token border border-border bg-bg-secondary px-3 py-2">
                    <div className="text-ink-muted">High</div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-ink">
                      {latestScan.highCount}
                    </div>
                  </div>
                  <div className="rounded-token border border-border bg-bg-secondary px-3 py-2">
                    <div className="text-ink-muted">Medium</div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-ink">
                      {latestScan.mediumCount}
                    </div>
                  </div>
                  <div className="rounded-token border border-border bg-bg-secondary px-3 py-2">
                    <div className="text-ink-muted">Low</div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-ink">
                      {latestScan.lowCount}
                    </div>
                  </div>
                  <div className="rounded-token border border-border bg-bg-secondary px-3 py-2">
                    <div className="text-ink-muted">Unknown</div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-ink">
                      {latestScan.unknownCount}
                    </div>
                  </div>
                </div>

                {latestScan.findings.length > 0 ? (
                  <details className="rounded-token border border-border bg-bg-secondary p-3">
                    <summary className="cursor-pointer text-xs font-semibold text-ink">
                      Inspect top {latestScan.findings.length} vulnerability finding(s)
                    </summary>
                    <div className="mt-3 overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-border text-ink-muted">
                          <tr>
                            <th className="py-1.5 pr-3">CVE</th>
                            <th className="py-1.5 pr-3">Severity</th>
                            <th className="py-1.5 pr-3">Package</th>
                            <th className="py-1.5 pr-3">Installed</th>
                            <th className="py-1.5">Fixed</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                          {latestScan.findings.map((f, idx) => (
                            <tr key={`${f.vulnerabilityId}-${f.packageName}-${idx}`}>
                              <td className="py-1.5 pr-3 font-mono text-ink">
                                {f.vulnerabilityId}
                              </td>
                              <td className="py-1.5 pr-3 font-medium text-ink">
                                {f.severity}
                              </td>
                              <td className="py-1.5 pr-3 font-mono text-ink-secondary">
                                {f.packageName}
                              </td>
                              <td className="py-1.5 pr-3 font-mono text-ink-muted">
                                {f.installedVersion}
                              </td>
                              <td className="py-1.5 font-mono text-ink-muted">
                                {f.fixedVersion || '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                ) : null}
              </div>
            )}
          </Card>
        ) : null}

        {(orderedLogs.length > 0 ||
          activeRun.buildAttemptNumber > 0 ||
          activeRun.status === 'BUILD_QUEUED' ||
          activeRun.status === 'BUILDING' ||
          activeRun.status === 'SCANNING') ? (
          <Card className="p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <div>
                <h2 className="text-lg font-semibold text-ink">Build logs</h2>
                <p className="mt-0.5 text-xs text-ink-muted">
                  Sanitized live Jenkins and BuildKit output ({streamLabel}).
                </p>
              </div>
            </div>
            <BuildLogViewer
              logs={orderedLogs}
              stages={stages}
              isActive={isActive}
            />
          </Card>
        ) : null}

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
            <ol className="divide-y divide-border rounded-token border border-border bg-bg-secondary" aria-label="Deployment run timeline">
              {orderedEvents.map((event) => (
                <li
                  key={event.seq}
                  className="p-3.5 space-y-1.5"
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
                        {DEPLOYMENT_RUN_STATUS_LABELS[event.status] ?? event.status}
                      </span>
                      {event.attemptNumber > 0 ? (
                        <span className="text-xs text-ink-muted tabular-nums">
                          Attempt {event.attemptNumber}
                        </span>
                      ) : null}
                    </div>
                    <time
                      dateTime={event.createdAt}
                      className="shrink-0 font-mono text-xs tabular-nums text-ink-muted"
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
    </div>
  );
}
