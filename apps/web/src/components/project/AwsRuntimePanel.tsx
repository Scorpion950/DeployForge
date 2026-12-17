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
  useCancelPendingAwsDeployMutation,
  useDeploymentRunsQuery,
  useProjectRuntimeQuery,
  useRedeployArtifactMutation,
  useRefreshRuntimeMutation,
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

function reachabilityBadgeMeta(status: string | null | undefined): {
  label: string;
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
} {
  switch (status) {
    case 'VERIFIED':
      return { label: 'Verified public Nginx endpoint', tone: 'success' };
    case 'UNVERIFIED_EXTERNAL':
      return { label: 'Container healthy · external check unverified', tone: 'warning' };
    case 'CLOSED_INGRESS':
      return { label: 'Closed ingress (localhost-only)', tone: 'neutral' };
    case 'STALE_IP':
      return { label: 'EC2 IP changed · refresh required', tone: 'danger' };
    case 'HOST_STOPPED':
      return { label: 'EC2 compute stopped', tone: 'danger' };
    case 'UNREACHABLE':
      return { label: 'Nginx endpoint unreachable', tone: 'danger' };
    default:
      return { label: 'Pending reachability check', tone: 'neutral' };
  }
}

function formatAwsPhase(phase: string | null | undefined): string {
  switch (phase) {
    case 'HOST_PREFLIGHT':
      return 'Checking EC2 & SSM readiness';
    case 'PUBLISHING_TO_ECR':
      return 'Publishing to private ECR';
    case 'SSM_DEPLOYING':
      return 'Deploying inactive slot & switching host Nginx';
    case 'ROUTING':
      return 'Verifying routed stability';
    case 'RECOVERING':
      return 'Restoring previous release';
    case 'RECOVERED':
      return 'Recovered previous release';
    default:
      return phase || 'In progress';
  }
}

export function AwsRuntimePanel({
  projectId,
  onOpenInfrastructure,
}: {
  projectId: string;
  onOpenInfrastructure?: () => void;
}) {
  const queryClient = useQueryClient();
  const runtimeQuery = useProjectRuntimeQuery(projectId, true, 'AWS');
  const runsQuery = useDeploymentRunsQuery(projectId, true);

  const startMutation = useStartRuntimeMutation(projectId);
  const stopMutation = useStopRuntimeMutation(projectId);
  const restartMutation = useRestartRuntimeMutation(projectId);
  const removeMutation = useRemoveRuntimeMutation(projectId);
  const refreshMutation = useRefreshRuntimeMutation(projectId);
  const redeployMutation = useRedeployArtifactMutation(projectId);
  const cancelPendingMutation = useCancelPendingAwsDeployMutation(projectId);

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
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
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
      'AWS',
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
        void queryClient.invalidateQueries({
          queryKey: queryKeys.projectRuntime(projectId, 'AWS'),
        });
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
          r.latestArtifact &&
          r.latestArtifact.retained &&
          r.latestArtifact.smokeTestStatus === 'PASSED' &&
          r.latestScan?.policyOutcome === 'PASSED',
      ) ?? null
    );
  }, [runsQuery.data]);

  const capability = runtimeQuery.data?.awsCapability;
  const infraEnv = runtimeQuery.data?.infraEnvironment;
  const pendingAws = runtimeQuery.data?.pendingAwsDeployment;
  const latestPub = runtimeQuery.data?.latestAwsPublication;

  const anyMutationPending =
    startMutation.isPending ||
    stopMutation.isPending ||
    restartMutation.isPending ||
    removeMutation.isPending ||
    refreshMutation.isPending ||
    redeployMutation.isPending;

  async function runAction(
    actionName: string,
    executor: (idempotencyKey: string) => Promise<unknown>,
  ) {
    setActionError(null);
    const key = activeActionKey || createKey(`aws-${actionName}`);
    if (!activeActionKey) {
      setActiveActionKey(key);
    }

    try {
      await executor(key);
      setActiveActionKey(null);
      await runtimeQuery.refetch();
    } catch (error) {
      if (error instanceof ApiClientError && error.statusCode === 409) {
        setActiveActionKey(null);
      }
      setActionError(
        error instanceof Error ? error.message : 'Unable to execute AWS runtime action.',
      );
    }
  }

  async function copyText(text: string, which: 'url' | 'digest') {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'url') {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 1800);
      } else {
        setCopiedDigest(true);
        setTimeout(() => setCopiedDigest(false), 1800);
      }
    } catch {
      // Clipboard blocked
    }
  }

  if (runtimeQuery.isLoading) {
    return (
      <Card className="p-6 space-y-4">
        <Skeleton className="h-6 w-56" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-28 w-full" />
      </Card>
    );
  }

  if (runtimeQuery.isError) {
    return (
      <Alert
        title="Could not load AWS runtime status"
        message={
          runtimeQuery.error instanceof Error
            ? runtimeQuery.error.message
            : 'Unable to fetch AWS runtime details.'
        }
        action={
          <Button variant="secondary" onClick={() => void runtimeQuery.refetch()}>
            Retry
          </Button>
        }
      />
    );
  }

  const operationBusy =
    Boolean(activeOp) &&
    (activeOp?.status === 'QUEUED' || activeOp?.status === 'IN_PROGRESS');

  const awsCanExecute = Boolean(capability?.canDeployToAws);
  const reachMeta = reachabilityBadgeMeta(runtime?.reachabilityStatus);
  const canOpenApp = Boolean(
    runtime &&
      runtime.applicationUrl &&
      runtime.allowedIngressCidr &&
      runtime.observedState === 'RUNNING' &&
      (runtime.reachabilityStatus === 'VERIFIED' ||
        runtime.reachabilityStatus === 'UNVERIFIED_EXTERNAL'),
  );

  const canStart =
    awsCanExecute &&
    runtime &&
    runtime.observedState === 'STOPPED' &&
    Boolean(runtime.activeArtifactId);
  const canStop =
    awsCanExecute &&
    runtime &&
    (runtime.observedState === 'RUNNING' ||
      runtime.observedState === 'UNHEALTHY' ||
      runtime.observedState === 'STARTING' ||
      runtime.observedState === 'HEALTH_CHECKING' ||
      runtime.observedState === 'ROUTING');
  const canRestart =
    awsCanExecute &&
    runtime &&
    (runtime.observedState === 'RUNNING' || runtime.observedState === 'UNHEALTHY');
  const canRemove =
    awsCanExecute &&
    runtime &&
    runtime.observedState !== 'NOT_DEPLOYED' &&
    runtime.observedState !== 'REMOVED';

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-ink">AWS EC2 application runtime</h2>
            <RuntimeStateBadge
              state={runtime?.observedState ?? 'NOT_DEPLOYED'}
            />
            {runtime ? (
              <Badge tone={reachMeta.tone}>{reachMeta.label}</Badge>
            ) : null}
          </div>
          <p className="text-xs text-ink-muted">
            Publishes verified linux/amd64 images to private ECR and deploys via AWS Systems
            Manager and host Nginx in{' '}
            <code className="font-mono">{runtime?.awsRegion ?? capability?.defaultRegion ?? 'ap-south-1'}</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge tone={capability?.awsRuntimeEnabled ? 'success' : 'neutral'}>
            {capability?.awsRuntimeEnabled ? 'AWS runtime enabled' : 'AWS runtime disabled'}
          </Badge>
          <Badge tone={capability?.workerAlive ? 'success' : 'warning'}>
            {capability?.workerAlive ? 'Executor online' : 'Executor offline'}
          </Badge>
          <Badge tone={infraEnv?.status === 'READY' ? 'success' : 'neutral'}>
            Infra: {infraEnv?.status ?? 'NONE'}
          </Badge>
        </div>
      </div>

      {capability && !capability.canDeployToAws ? (
        <Alert
          tone="info"
          title="AWS runtime execution is disabled or executor is offline"
          message={
            (capability.setupRequirements ?? []).join(' ') ||
            'AWS deployment is opt-in and disabled by default. Local Mode remains completely usable without AWS.'
          }
        />
      ) : null}

      {infraEnv && infraEnv.status !== 'READY' ? (
        <Alert
          tone={infraEnv.status === 'FAILED' || infraEnv.status === 'DRIFTED' ? 'error' : 'info'}
          title={`AWS infrastructure status: ${infraEnv.status}`}
          message={
            infraEnv.observedResources?.bootstrapError ||
            infraEnv.lastErrorMessage ||
            'Complete Terraform planning, cost review, approval, and EC2 bootstrap verification in the Infrastructure tab before deploying.'
          }
          action={
            onOpenInfrastructure ? (
              <Button variant="secondary" className="text-xs" onClick={onOpenInfrastructure}>
                Open infrastructure
              </Button>
            ) : undefined
          }
        />
      ) : !infraEnv ? (
        <Alert
          tone="info"
          title="No AWS infrastructure configured yet"
          message="Configure your ap-south-1 EC2 host, review costs, and approve the Terraform plan under Infrastructure before deploying to AWS."
          action={
            onOpenInfrastructure ? (
              <Button variant="secondary" className="text-xs" onClick={onOpenInfrastructure}>
                Configure infrastructure
              </Button>
            ) : undefined
          }
        />
      ) : null}

      {pendingAws ? (
        <div
          className="rounded-token border border-border bg-bg-secondary p-4 text-xs space-y-2"
          role="region"
          aria-label="Linked pending AWS deployment"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-ink">Linked pending AWS deployment</span>
              <Badge
                tone={
                  pendingAws.status === 'RESUMED'
                    ? 'success'
                    : pendingAws.status === 'BLOCKED'
                      ? 'danger'
                      : pendingAws.status === 'CANCELLED'
                        ? 'neutral'
                        : 'accent'
                }
              >
                {pendingAws.status}
              </Badge>
            </div>
            {(pendingAws.status === 'WAITING_FOR_INFRA' || pendingAws.status === 'BLOCKED') ? (
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                disabled={cancelPendingMutation.isPending}
                onClick={() => void cancelPendingMutation.mutateAsync(pendingAws.id)}
              >
                {cancelPendingMutation.isPending ? 'Cancelling...' : 'Cancel pending deploy'}
              </Button>
            ) : null}
          </div>
          <p className="text-ink-secondary">
            Commit <code className="font-mono">{pendingAws.snapshotCommitSha.slice(0, 7)}</code> ·
            Config v{pendingAws.snapshotConfigVersion}.
            {pendingAws.status === 'WAITING_FOR_INFRA'
              ? ' Will automatically resume once after verified infrastructure provisioning completes.'
              : null}
            {pendingAws.blockedReason ? ` ${pendingAws.blockedReason}` : null}
          </p>
          {pendingAws.resumedDeploymentRunId ? (
            <Link
              to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(pendingAws.resumedDeploymentRunId)}`}
              className="inline-block font-mono text-accent-text hover:underline"
            >
              Inspect resumed deployment run →
            </Link>
          ) : null}
        </div>
      ) : null}

      {actionError ? <Alert title="Runtime action failed" message={actionError} /> : null}

      {runtime?.lastErrorMessage ? (
        <Alert
          title={
            runtime.activeGeneration > 0
              ? `Latest AWS deployment attempt failed (${runtime.lastErrorCode || 'ERROR'}) — previous verified release preserved`
              : `Runtime issue (${runtime.lastErrorCode || 'ERROR'})`
          }
          message={runtime.lastErrorMessage}
        />
      ) : null}

      {activeOp ? (
        <div
          className="rounded-token border border-accent/35 bg-accent/5 px-4 py-3 text-xs space-y-1.5"
          aria-live="polite"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-ink">
              {RUNTIME_OPERATION_TYPE_LABELS[activeOp.type] ?? activeOp.type}:{' '}
              <span className="font-mono text-accent-text">
                {activeOp.phase || RUNTIME_OPERATION_STATUS_LABELS[activeOp.status]}
              </span>
            </span>
            <div className="flex items-center gap-2 font-mono tabular-nums text-ink-muted">
              {activeOp.ssmCommandId ? <span>SSM {activeOp.ssmCommandId.slice(0, 12)}</span> : null}
              {activeOp.ssmInvocationStatus ? <span>({activeOp.ssmInvocationStatus})</span> : null}
              <span>#{activeOp.id.slice(0, 8)}</span>
            </div>
          </div>
          {activeOp.commandDeadlineAt ? (
            <p className="text-[11px] font-mono text-ink-muted">
              Command timeout deadline: {formatDateTime(activeOp.commandDeadlineAt)}
            </p>
          ) : null}
        </div>
      ) : null}

      {!runtime ? (
        <div className="rounded-token border border-border bg-bg-secondary p-4 text-sm text-ink-secondary">
          No application has been deployed to AWS for this project yet. Prepare an{' '}
          <strong className="text-ink">AWS</strong> snapshot below, review pinned revision and cost
          details, then request deployment.
        </div>
      ) : (
        <div className="space-y-5">
          {/* Application URL & Reachability strip */}
          <div className="flex flex-col gap-3 rounded-token border border-border bg-bg-secondary p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-1">
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                EC2 Nginx endpoint {runtime.allowedIngressCidr ? '(plain HTTP non-sensitive demo)' : '(closed ingress)'}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {runtime.applicationUrl && runtime.allowedIngressCidr ? (
                  <code className="truncate font-mono text-sm font-semibold text-accent-text">
                    {runtime.applicationUrl}
                  </code>
                ) : (
                  <span className="font-mono text-xs text-ink-secondary">
                    {runtime.publicIp
                      ? `Host IP ${runtime.publicIp} — port 80 closed by security group`
                      : 'No public endpoint active'}
                  </span>
                )}
                {runtime.ec2InstanceId ? (
                  <Badge tone="neutral">{runtime.ec2InstanceId}</Badge>
                ) : null}
                {runtime.allowedIngressCidr ? (
                  <Badge tone="neutral">Allow {runtime.allowedIngressCidr}</Badge>
                ) : null}
              </div>
              {runtime.reachabilityError ? (
                <p className="text-xs text-ink-secondary">{runtime.reachabilityError}</p>
              ) : null}
              {runtime.reachabilityCheckedAt ? (
                <p className="font-mono text-[11px] tabular-nums text-ink-muted">
                  Last reachability check: {formatDateTime(runtime.reachabilityCheckedAt)}
                </p>
              ) : null}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {canOpenApp ? (
                <>
                  <Button
                    variant="secondary"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void copyText(runtime.applicationUrl, 'url')}
                  >
                    {copiedUrl ? (
                      <>
                        <CheckIcon className="h-3.5 w-3.5 text-success-text" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="h-3.5 w-3.5" />
                        <span>Copy URL</span>
                      </>
                    )}
                  </Button>
                  <a
                    href={runtime.applicationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="df-pressable inline-flex items-center gap-1.5 rounded-token bg-accent px-3 py-1.5 text-xs font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                  >
                    <span>Open app</span>
                    <ExternalLinkIcon className="h-3.5 w-3.5" />
                  </a>
                </>
              ) : null}
            </div>
          </div>

          {/* Serving Release & AWS Provenance Metadata */}
          <dl className="grid gap-4 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div className="min-w-0">
              <dt className="uppercase tracking-wide text-ink-muted">Serving now</dt>
              <dd className="mt-1 space-y-1">
                {runtime.activeRepoFullName ? (
                  <div className="break-all font-mono text-ink">
                    {runtime.activeRepoFullName} @ {runtime.activeBranch}
                    {runtime.activeSlot ? ` (${runtime.activeSlot} slot · g${runtime.activeGeneration})` : ''}
                  </div>
                ) : (
                  <span className="text-ink-muted">No active release serving</span>
                )}
                {runtime.activeCommitSha ? <CopyShaButton sha={runtime.activeCommitSha} /> : null}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="uppercase tracking-wide text-ink-muted">ECR image &amp; generation</dt>
              <dd className="mt-1 space-y-1 font-mono text-ink-secondary">
                {runtime.activeImageDigest ? (
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-ink">
                      {runtime.activeImageDigest.slice(0, 19)}…
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText(runtime.activeImageDigest || '', 'digest')}
                      className="rounded border border-border px-1.5 py-0.5 text-[10px] text-ink-secondary hover:bg-surface-muted"
                    >
                      {copiedDigest ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                ) : (
                  <span className="text-ink-muted">—</span>
                )}
                <div>
                  Gen #{runtime.activeGeneration}
                  {runtime.activeFramework ? ` · ${runtime.activeFramework}` : ''}
                  {runtime.activeConfigVersion ? ` · v${runtime.activeConfigVersion}` : ''}
                </div>
                {runtime.activeReleaseMarker ? (
                  <div className="text-[11px] text-ink-muted">
                    Marker: {runtime.activeReleaseMarker}
                  </div>
                ) : null}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="uppercase tracking-wide text-ink-muted">SSM &amp; container health</dt>
              <dd className="mt-1 space-y-0.5 font-mono text-ink-secondary">
                <div>
                  {runtime.healthStatus}
                  {runtime.lastHealthHttpStatus ? ` (HTTP ${runtime.lastHealthHttpStatus})` : ''}
                </div>
                <div className="text-ink-muted">
                  Port {runtime.internalPort ?? '—'} · Path {runtime.healthCheckPath ?? '/'}
                </div>
                {runtime.lastHealthCheckedAt ? (
                  <div className="tabular-nums text-[11px] text-ink-muted">
                    Checked {formatDateTime(runtime.lastHealthCheckedAt)}
                  </div>
                ) : null}
              </dd>
            </div>

            <div className="min-w-0">
              <dt className="uppercase tracking-wide text-ink-muted">Latest ECR publication</dt>
              <dd className="mt-1 space-y-0.5 font-mono text-ink-secondary">
                {latestPub ? (
                  <>
                    <div className="truncate text-ink">{latestPub.destinationTag}</div>
                    <div>
                      {latestPub.os}/{latestPub.architecture} · {latestPub.reusedExisting ? 'Reused' : 'Pushed'}
                    </div>
                    <div className="truncate text-[11px] text-ink-muted">
                      {latestPub.ecrRepositoryName}
                    </div>
                  </>
                ) : (
                  <span className="text-ink-muted">Pending ECR publication</span>
                )}
              </dd>
            </div>
          </dl>

          {activeOp ? (
            <div className="rounded-token border border-[var(--df-accent-border)] bg-accent-soft px-4 py-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">
                  {RUNTIME_OPERATION_TYPE_LABELS[activeOp.type]} ·{' '}
                  {RUNTIME_OPERATION_STATUS_LABELS[activeOp.status]} ·{' '}
                  {formatAwsPhase(activeOp.phase)}
                </span>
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
              </div>
            </div>
          ) : null}

          {/* Runtime Lifecycle Controls */}
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button
              variant="secondary"
              disabled={!awsCanExecute || anyMutationPending || operationBusy}
              onClick={() =>
                void runAction('refresh', (idempotencyKey) =>
                  refreshMutation.mutateAsync({ target: 'AWS', idempotencyKey }),
                )
              }
            >
              {refreshMutation.isPending ? 'Refreshing...' : 'Refresh status'}
            </Button>

            {canStart ? (
              <Button
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('start', (idempotencyKey) =>
                    startMutation.mutateAsync({ target: 'AWS', idempotencyKey }),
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
                onClick={() => setConfirmStopOpen(true)}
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
                    restartMutation.mutateAsync({ target: 'AWS', idempotencyKey }),
                  )
                }
              >
                {restartMutation.isPending ? 'Restarting...' : 'Restart'}
              </Button>
            ) : null}

            {awsCanExecute && latestEligibleRun?.latestArtifact ? (
              <Button
                variant="secondary"
                disabled={anyMutationPending || operationBusy}
                onClick={() =>
                  void runAction('redeploy', (idempotencyKey) =>
                    redeployMutation.mutateAsync({
                      target: 'AWS',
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
                {removeMutation.isPending ? 'Removing...' : 'Remove from EC2'}
              </Button>
            ) : null}
          </div>

          {orderedEvents.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-4">
              <h3 className="text-sm font-semibold text-ink">AWS deployment &amp; lifecycle events</h3>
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
              <h3 className="text-sm font-semibold text-ink">EC2 container logs</h3>
              <p className="text-xs text-ink-muted">
                Bounded redacted stdout/stderr retrieved through Systems Manager from the owned
                workload container.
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
        open={confirmStopOpen}
        title="Stop AWS application container"
        description="Stopping withdraws host Nginx routing and stops the application container on EC2. Your EC2 host and attached EBS/IPv4 stay running and may continue to incur AWS charges until stopped or destroyed under Infrastructure."
        confirmLabel="Stop application"
        isBusy={stopMutation.isPending}
        onCancel={() => setConfirmStopOpen(false)}
        onConfirm={() => {
          setConfirmStopOpen(false);
          void runAction('stop', (idempotencyKey) =>
            stopMutation.mutateAsync({ target: 'AWS', idempotencyKey }),
          );
        }}
      />

      <ConfirmDialog
        open={confirmRemoveOpen}
        title="Remove AWS application workload"
        description="Removing deletes the Nginx route, managed container, and isolated container network on your EC2 host. Retained ECR images, S3 Terraform state, and EC2 compute remain intact for separate reviewed cleanup."
        confirmLabel="Remove workload"
        isBusy={removeMutation.isPending}
        onCancel={() => setConfirmRemoveOpen(false)}
        onConfirm={() => {
          setConfirmRemoveOpen(false);
          void runAction('remove', (idempotencyKey) =>
            removeMutation.mutateAsync({ target: 'AWS', idempotencyKey }),
          );
        }}
      />
    </Card>
  );
}
