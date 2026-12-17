import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AWS_DEMO_INSTANCE_OPTIONS,
  calculateAwsDemoCostEstimate,
  type AwsDemoInstanceType,
  type InfraEnvironmentConfigDto,
  type InfraOperationEventDto,
  type InfraPlanChangeAction,
  type InfraPlanDto,
  type InfraPlannedResourceChangeDto,
  SaveInfraConfigSchema,
} from '@deployforge/contracts';
import { formatDateTime } from '../../lib/format';
import { api } from '../../lib/api';
import {
  useApproveInfraPlanMutation,
  useAwsRuntimeStatusQuery,
  useCancelInfraOperationMutation,
  useDeleteEcrImagesMutation,
  useEcrImagesQuery,
  useExecuteInfraPlanMutation,
  useProjectInfraQuery,
  useRejectInfraPlanMutation,
  useRequestInfraDestroyPlanMutation,
  useRequestInfraDriftCheckMutation,
  useRequestInfraPlanMutation,
  useRequestInfraReconcilePlanMutation,
  useSaveInfraConfigMutation,
} from '../../lib/queries';
import { Dialog } from '../ui/Dialog';
import { Alert, Badge, Button, Card, InputField, Skeleton } from '../ui/Primitives';
import { ExternalLinkIcon } from '../ui/Icons';
import { useToast } from '../ui/Toast';
import { InfraEnvironmentStatusBadge } from './RunStatusBadge';

interface InfrastructurePanelProps {
  projectId: string;
  projectSlug: string;
}

function createIdemKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const DEFAULT_CONFIG: InfraEnvironmentConfigDto = {
  environmentName: 'aws-demo',
  region: 'ap-south-1',
  availabilityZone: 'ap-south-1a',
  instanceType: 't3.micro',
  vpcCidr: '10.20.0.0/16',
  publicSubnetCidr: '10.20.1.0/24',
  rootVolumeSizeGb: 30,
  rootVolumeDeleteOnTermination: true,
  assignPublicIp: true,
  enableEcr: true,
  appIngressCidr: null,
  appHttpDemoAcknowledged: false,
  instanceProfileName: 'DeployForgeEC2Role',
  pinnedAmiId: null,
  estimatedDemoHours: 4,
  enableCloudWatchLogs: false,
  cloudWatchLogRetentionDays: 7,
  preflightAcknowledgements: {
    confirmedAccountAndBilling: false,
    confirmedServiceQuotas: false,
    acknowledgedCostAndUnknowns: false,
    operatorNotes: '',
  },
};

function ActionLabel({ action, replaceOrder }: { action: InfraPlanChangeAction; replaceOrder?: string }) {
  const map: Record<InfraPlanChangeAction, { label: string; symbol: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }> = {
    create: { label: 'Added', symbol: '+', tone: 'success' },
    update: { label: 'Changed', symbol: '~', tone: 'accent' },
    replace: {
      label: replaceOrder === 'create-then-destroy' ? 'Replaced (+ / -)' : 'Replaced (- / +)',
      symbol: '↻',
      tone: 'warning',
    },
    delete: { label: 'Removed', symbol: '-', tone: 'danger' },
    read: { label: 'Read', symbol: '◎', tone: 'neutral' },
    'no-op': { label: 'Unchanged', symbol: '=', tone: 'neutral' },
  };
  const meta = map[action];
  return (
    <Badge tone={meta.tone}>
      <span aria-hidden="true" className="mr-0.5 font-mono font-bold">{meta.symbol}</span>
      <span>{meta.label}</span>
    </Badge>
  );
}

function ResourceChangeDisclosure({ item }: { item: InfraPlannedResourceChangeDto }) {
  const [expanded, setExpanded] = useState(false);
  const allKeys = Array.from(
    new Set([
      ...Object.keys(item.beforeSummary),
      ...Object.keys(item.afterSummary),
      ...item.sensitiveKeysRedacted,
      ...item.unknownAfterKeys,
    ]),
  );

  return (
    <div className="rounded-token border border-border bg-bg-elevated/60 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ActionLabel action={item.action} replaceOrder={item.replaceOrder} />
          <span className="truncate font-mono text-xs text-ink">{item.address}</span>
        </div>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="df-pressable rounded border border-border bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink"
        >
          {expanded ? 'Hide details' : 'Inspect diff'}
        </button>
      </div>

      {expanded ? (
        <div className="mt-3 border-t border-border pt-2.5 space-y-1.5 text-xs">
          {allKeys.length === 0 ? (
            <p className="text-ink-muted">No allowlisted display attribute diffs on this resource.</p>
          ) : (
            <dl className="grid gap-1.5 sm:grid-cols-2">
              {allKeys.map((key) => {
                const isRedacted = item.sensitiveKeysRedacted.includes(key);
                const isUnknown = item.unknownAfterKeys.includes(key);
                const beforeVal = key in item.beforeSummary ? String(item.beforeSummary[key]) : '—';
                const afterVal = isRedacted
                  ? '[redacted]'
                  : isUnknown
                    ? '(known after apply)'
                    : key in item.afterSummary
                      ? String(item.afterSummary[key])
                      : '—';
                return (
                  <div key={key} className="rounded border border-border/60 bg-bg/60 px-2.5 py-1.5 font-mono">
                    <dt className="text-[11px] text-ink-muted">{key}</dt>
                    <dd className="mt-0.5 truncate text-xs text-ink-secondary">
                      {beforeVal} → <span className="text-ink">{afterVal}</span>
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function InfrastructurePanel({ projectId }: InfrastructurePanelProps) {
  const { pushToast } = useToast();
  const infraQuery = useProjectInfraQuery(projectId, true);
  const saveConfigMutation = useSaveInfraConfigMutation(projectId);
  const requestPlanMutation = useRequestInfraPlanMutation(projectId);
  const requestDriftMutation = useRequestInfraDriftCheckMutation(projectId);
  const requestReconcileMutation = useRequestInfraReconcilePlanMutation(projectId);
  const requestDestroyPlanMutation = useRequestInfraDestroyPlanMutation(projectId);
  const approveMutation = useApproveInfraPlanMutation(projectId);
  const rejectMutation = useRejectInfraPlanMutation(projectId);
  const executeMutation = useExecuteInfraPlanMutation(projectId);
  const cancelMutation = useCancelInfraOperationMutation(projectId);
  const awsRuntimeStatusQuery = useAwsRuntimeStatusQuery(true);
  const observedEcrRepoName = infraQuery.data?.environment?.observedResources?.ecrRepositoryName;
  const canInspectEcr = Boolean(
    observedEcrRepoName &&
      awsRuntimeStatusQuery.data?.awsRuntimeEnabled &&
      awsRuntimeStatusQuery.data?.workerAlive,
  );
  const ecrImagesQuery = useEcrImagesQuery(projectId, canInspectEcr);
  const deleteEcrMutation = useDeleteEcrImagesMutation(projectId);

  const [selectedEcrDigests, setSelectedEcrDigests] = useState<string[]>([]);
  const [ecrRepoConfirm, setEcrRepoConfirm] = useState('');
  const [ecrError, setEcrError] = useState<string | null>(null);

  const [form, setForm] = useState<InfraEnvironmentConfigDto>(DEFAULT_CONFIG);
  const [formDirty, setFormDirty] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [approveAckCost, setApproveAckCost] = useState(false);
  const [approveNote, setApproveNote] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [destroyConfirmInput, setDestroyConfirmInput] = useState('');
  const [liveEvents, setLiveEvents] = useState<InfraOperationEventDto[]>([]);

  const lastSeqRef = useRef(0);

  // Synchronize initial config from server unless user is actively editing
  useEffect(() => {
    const serverCfg = infraQuery.data?.environment?.desiredConfig;
    if (serverCfg && !formDirty) {
      setForm(serverCfg);
    }
  }, [infraQuery.data?.environment?.desiredConfig, formDirty]);

  useEffect(() => {
    const events = infraQuery.data?.events;
    if (events) {
      setLiveEvents(events);
      const maxSeq = events.reduce((m, e) => Math.max(m, e.seq), 0);
      if (maxSeq > lastSeqRef.current) lastSeqRef.current = maxSeq;
    }
  }, [infraQuery.data?.events]);

  const hasEnvironment = Boolean(infraQuery.data?.environment);
  const refetchInfra = infraQuery.refetch;

  // Authenticated SSE stream for active/live infra progress without resetting scroll/focus
  useEffect(() => {
    if (!hasEnvironment || typeof EventSource === 'undefined') return;
    const url = api.getInfraStreamUrl(projectId, lastSeqRef.current);
    const source = new EventSource(url, { withCredentials: true });

    const onEvent = (ev: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(ev.data) as InfraOperationEventDto;
        if (parsed.seq > lastSeqRef.current) {
          lastSeqRef.current = parsed.seq;
        }
        setLiveEvents((prev) =>
          prev.some((p) => p.seq === parsed.seq) ? prev : [...prev, parsed].slice(-80),
        );
      } catch {
        // Ignore malformed frame
      }
    };

    const onState = () => {
      void refetchInfra();
    };

    source.addEventListener('infra-event', onEvent);
    source.addEventListener('infra-state', onState);
    return () => {
      source.close();
    };
  }, [projectId, hasEnvironment, refetchInfra]);

  const liveCostEstimate = useMemo(
    () =>
      calculateAwsDemoCostEstimate({
        instanceType: form.instanceType,
        rootVolumeSizeGb: form.rootVolumeSizeGb,
        assignPublicIp: form.assignPublicIp,
        enableEcr: form.enableEcr,
        demoHours: form.estimatedDemoHours,
      }),
    [form.instanceType, form.rootVolumeSizeGb, form.assignPublicIp, form.enableEcr, form.estimatedDemoHours],
  );

  if (infraQuery.isLoading) {
    return (
      <div className="space-y-4" role="status" aria-label="Loading AWS infrastructure workspace">
        <Skeleton className="h-28 w-full rounded-token-lg" />
        <Skeleton className="h-64 w-full rounded-token-lg" />
      </div>
    );
  }

  if (infraQuery.isError || !infraQuery.data) {
    return (
      <Alert
        title="Could not load infrastructure workspace"
        message={
          infraQuery.error instanceof Error
            ? infraQuery.error.message
            : 'Unable to load AWS infrastructure status.'
        }
        action={
          <Button variant="secondary" onClick={() => void infraQuery.refetch()}>
            Retry
          </Button>
        }
      />
    );
  }

  const { capability, environment, activeOperation, pendingPlan, recentPlans } = infraQuery.data;
  const activeOpRunning = Boolean(activeOperation);
  const acksComplete =
    form.preflightAcknowledgements.confirmedAccountAndBilling &&
    form.preflightAcknowledgements.confirmedServiceQuotas &&
    form.preflightAcknowledgements.acknowledgedCostAndUnknowns;

  async function handleSaveConfig() {
    setFormError(null);
    setActionError(null);
    const parsed = SaveInfraConfigSchema.safeParse(form);
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message || 'Check configuration fields.');
      return;
    }
    try {
      await saveConfigMutation.mutateAsync(parsed.data);
      setFormDirty(false);
      pushToast({ tone: 'success', message: 'AWS Mumbai configuration saved' });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save configuration.');
    }
  }

  async function handlePlanRequest(kind: 'PLAN' | 'DRIFT_CHECK' | 'RECONCILE_PLAN' | 'DESTROY_PLAN') {
    setActionError(null);
    try {
      const payload = { idempotencyKey: createIdemKey(kind.toLowerCase()) };
      if (kind === 'PLAN') await requestPlanMutation.mutateAsync(payload);
      else if (kind === 'DRIFT_CHECK') await requestDriftMutation.mutateAsync(payload);
      else if (kind === 'RECONCILE_PLAN') await requestReconcileMutation.mutateAsync(payload);
      else await requestDestroyPlanMutation.mutateAsync(payload);
      pushToast({ tone: 'info', message: `${kind.replace('_', ' ')} queued` });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Operation request failed.');
    }
  }

  async function handleApprove(plan: InfraPlanDto) {
    setActionError(null);
    try {
      await approveMutation.mutateAsync({
        planId: plan.id,
        input: { note: approveNote, confirmCostAcknowledgement: true },
      });
      setApproveNote('');
      setApproveAckCost(false);
      pushToast({ tone: 'success', message: 'Plan approved for single-use execution' });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Approval failed.');
    }
  }

  async function handleReject(plan: InfraPlanDto) {
    setActionError(null);
    try {
      await rejectMutation.mutateAsync({
        planId: plan.id,
        input: { reason: rejectReason },
      });
      setRejectOpen(false);
      setRejectReason('');
      pushToast({ tone: 'info', message: 'Plan rejected cleanly' });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Rejection failed.');
    }
  }

  async function handleExecute(plan: InfraPlanDto) {
    setActionError(null);
    try {
      await executeMutation.mutateAsync({
        planId: plan.id,
        input: {
          idempotencyKey: createIdemKey('exec'),
          ...(plan.isDestroyPlan
            ? { typedEnvironmentConfirm: destroyConfirmInput }
            : {}),
        },
      });
      setDestroyConfirmInput('');
      pushToast({
        tone: plan.isDestroyPlan ? 'info' : 'success',
        message: plan.isDestroyPlan
          ? 'Approved destroy plan queued'
          : 'Approved Terraform plan apply queued',
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Execution failed.');
    }
  }

  const observed = environment?.observedResources ?? null;

  return (
    <div className="space-y-6">
      {/* 1. Readiness & Capability Banner */}
      <Card className="p-6 space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-ink">
                AWS Infrastructure ({capability.defaultRegion})
              </h2>
              {environment ? (
                <InfraEnvironmentStatusBadge status={environment.status} />
              ) : (
                <Badge tone="neutral">Not configured</Badge>
              )}
              {environment?.driftDetected ? (
                <Badge tone="warning">Drift detected</Badge>
              ) : null}
            </div>
            <p className="text-sm text-ink-secondary">
              Provisions and verifies a scoped Mumbai VPC, zero-inbound security group, IMDSv2 + SSM-ready EC2 host, and optional private ECR repository. Application rollout to EC2 is handled separately after infrastructure verification.
            </p>
          </div>
          <div className="shrink-0 font-mono text-xs text-ink-muted space-y-0.5 sm:text-right">
            <div>
              AWS mode:{' '}
              <span className={capability.awsEnabled ? 'text-success font-semibold' : 'text-ink-secondary'}>
                {capability.awsEnabled ? 'Enabled (opt-in)' : 'Disabled (safe default)'}
              </span>
            </div>
            <div>
              Active env cap:{' '}
              <span className="tabular-nums text-ink-secondary">
                {capability.activeEnvironmentCount} / {capability.activeEnvironmentCap}
              </span>
            </div>
            <div>
              Account:{' '}
              <span className="text-ink-secondary">
                {environment?.verifiedAccountIdMasked ||
                  environment?.accountIdMasked ||
                  'Unverified'}
              </span>
            </div>
          </div>
        </div>

        <div className="grid gap-3 rounded-token border border-border bg-bg-elevated/60 p-3.5 text-xs sm:grid-cols-3">
          <div>
            <span className="block text-[11px] uppercase tracking-wide text-ink-muted">
              State backend
            </span>
            <span className="mt-0.5 block font-mono text-ink-secondary">
              {capability.backendConfigured
                ? `S3 (${capability.stateBucketMasked}) · native lockfile`
                : 'Not configured'}
            </span>
          </div>
          <div>
            <span className="block text-[11px] uppercase tracking-wide text-ink-muted">
              Your operator policy
            </span>
            <span className="mt-0.5 block text-ink-secondary">
              {capability.canApprove
                ? 'Authorized to approve & apply'
                : 'Read-only planning only (requires operator role to approve)'}
            </span>
          </div>
          <div>
            <span className="block text-[11px] uppercase tracking-wide text-ink-muted">
              Scope &amp; Local Mode
            </span>
            <span className="mt-0.5 block text-ink-secondary">
              Local Mode builds &amp; runtimes remain isolated and independent of AWS.
            </span>
          </div>
        </div>

        {!capability.awsEnabled || capability.setupRequirements.length > 0 ? (
          <Alert
            tone="info"
            title={
              capability.awsEnabled
                ? 'AWS operator prerequisites incomplete'
                : 'AWS infrastructure is disabled by default'
            }
            message={capability.setupRequirements.join(' ')}
          />
        ) : null}

        {environment?.lastErrorMessage ? (
          <Alert
            tone="error"
            title={environment.lastErrorCode || 'Last infrastructure error'}
            message={environment.lastErrorMessage}
          />
        ) : null}

        {actionError ? <Alert tone="error" message={actionError} /> : null}
      </Card>

      {/* 2. Active Pending / Approved Plan Review Card */}
      {pendingPlan ? (
        <Card className="border-accent/40 p-6 space-y-5">
          <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-ink">
                  Reviewed Terraform Plan ({pendingPlan.intent})
                </h3>
                <Badge tone={pendingPlan.approvalStatus === 'APPROVED' ? 'success' : 'accent'}>
                  {pendingPlan.approvalStatus === 'APPROVED'
                    ? 'Approved (single-use)'
                    : 'Awaiting operator approval'}
                </Badge>
                {pendingPlan.isDestroyPlan ? <Badge tone="danger">Scoped Destroy</Badge> : null}
              </div>
              <p className="font-mono text-xs text-ink-muted">
                SHA-256 {pendingPlan.planSha256.slice(0, 16)} · Config v{pendingPlan.desiredConfigVersion} · Account {pendingPlan.accountIdMasked} · Expires {formatDateTime(pendingPlan.expiresAt)}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 font-mono text-xs tabular-nums">
              <Badge tone="success">+{pendingPlan.changeSummary.counts.create} Add</Badge>
              <Badge tone="accent">~{pendingPlan.changeSummary.counts.update} Change</Badge>
              <Badge tone="warning">↻{pendingPlan.changeSummary.counts.replace} Replace</Badge>
              <Badge tone="danger">-{pendingPlan.changeSummary.counts.delete} Destroy</Badge>
            </div>
          </div>

          {pendingPlan.riskFlags.length > 0 ? (
            <div className="space-y-2">
              {pendingPlan.riskFlags.map((flag) => (
                <Alert
                  key={flag.code}
                  tone={flag.severity === 'HIGH' ? 'error' : 'info'}
                  title={flag.title}
                  message={flag.detail}
                />
              ))}
            </div>
          ) : null}

          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Allowlisted planned resource changes
            </p>
            {pendingPlan.changeSummary.resources.length === 0 ? (
              <p className="text-sm text-ink-secondary">
                No managed resource changes detected in this plan (no-op).
              </p>
            ) : (
              <div className="space-y-2">
                {pendingPlan.changeSummary.resources.map((item) => (
                  <ResourceChangeDisclosure key={item.address} item={item} />
                ))}
              </div>
            )}
          </div>

          {pendingPlan.approvalStatus === 'PENDING' ? (
            <div className="space-y-3 rounded-token border border-border bg-bg-elevated p-4">
              {!capability.canApprove ? (
                <p className="text-xs text-ink-secondary">
                  {capability.operatorPolicySummary} Ask an authorized operator to review and approve plan{' '}
                  <span className="font-mono">{pendingPlan.planSha256.slice(0, 12)}</span>.
                </p>
              ) : (
                <>
                  <label className="flex items-start gap-2.5 text-xs text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={approveAckCost}
                      onChange={(e) => setApproveAckCost(e.target.checked)}
                      className="mt-0.5 rounded border-border bg-bg text-accent focus:ring-accent"
                    />
                    <span>
                      I inspected the diffs above, confirmed unknown outbound charges &amp; EBS/ECR persistence, and authorize single-use execution of plan{' '}
                      <span className="font-mono">{pendingPlan.planSha256.slice(0, 12)}</span>.
                    </span>
                  </label>
                  <div className="flex flex-wrap items-center gap-3">
                    <input
                      type="text"
                      value={approveNote}
                      onChange={(e) => setApproveNote(e.target.value)}
                      placeholder="Optional approval note (audit trail)"
                      aria-label="Approval note"
                      className="min-w-[220px] flex-1 rounded-token border border-border bg-bg px-3 py-1.5 text-xs text-ink placeholder:text-ink-muted"
                    />
                    <Button
                      disabled={!approveAckCost || approveMutation.isPending}
                      onClick={() => void handleApprove(pendingPlan)}
                    >
                      {approveMutation.isPending ? 'Approving...' : 'Approve plan'}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => setRejectOpen(true)}
                    >
                      Reject plan
                    </Button>
                  </div>
                </>
              )}
            </div>
          ) : pendingPlan.approvalStatus === 'APPROVED' && !pendingPlan.isDestroyPlan ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-token border border-success/30 bg-success/5 p-4">
              <div className="text-xs text-ink-secondary">
                Approved by <strong className="text-ink">{pendingPlan.approvedByDisplayName || 'Operator'}</strong>{' '}
                {pendingPlan.approvedAt ? `on ${formatDateTime(pendingPlan.approvedAt)}` : ''}. Applying consumes this single-use approval atomically.
              </div>
              <Button
                disabled={!capability.canApprove || activeOpRunning || executeMutation.isPending || !pendingPlan.hasChanges}
                onClick={() => void handleExecute(pendingPlan)}
              >
                {executeMutation.isPending ? 'Queueing apply...' : 'Apply approved plan'}
              </Button>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* 3. Configuration & Cost Scenarios */}
      <div className="grid gap-6 lg:grid-cols-12">
        <Card className="p-6 space-y-5 lg:col-span-7">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-ink">
                Mumbai (ap-south-1) environment settings
              </h3>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Single-node demo architecture — NAT gateways, ALBs, Elastic IPs, and RDS are avoided by design.
              </p>
            </div>
            {formDirty ? <Badge tone="warning">Unsaved edits</Badge> : null}
          </div>

          {formError ? <Alert message={formError} /> : null}

          <fieldset className="space-y-4">
            <legend className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              EC2 Instance Size (Tradeoffs)
            </legend>
            <div className="grid gap-2.5 sm:grid-cols-3">
              {AWS_DEMO_INSTANCE_OPTIONS.map((opt) => {
                const selected = form.instanceType === opt.instanceType;
                return (
                  <button
                    key={opt.instanceType}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setFormDirty(true);
                      setForm((prev) => ({
                        ...prev,
                        instanceType: opt.instanceType as AwsDemoInstanceType,
                      }));
                    }}
                    className={`df-pressable rounded-token border p-3 text-left transition-colors ${
                      selected
                        ? 'border-accent bg-accent/10'
                        : 'border-border bg-bg-elevated/60 hover:bg-surface-muted'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono text-xs font-semibold text-ink">
                        {opt.instanceType}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-accent-text">
                        ${opt.hourlyUsd.toFixed(4)}/hr
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-ink-secondary">
                      {opt.vcpu} vCPU · {opt.memoryGib} GiB
                    </p>
                    <p className="mt-1 text-[11px] leading-snug text-ink-muted">
                      {opt.tradeoff}
                    </p>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="infra-az" className="block text-sm font-medium text-ink">
                Availability Zone
              </label>
              <select
                id="infra-az"
                value={form.availabilityZone}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({ ...prev, availabilityZone: e.target.value }));
                }}
                className="block w-full rounded-token border border-border bg-bg-elevated px-3 py-2 text-sm text-ink"
              >
                <option value="ap-south-1a">ap-south-1a</option>
                <option value="ap-south-1b">ap-south-1b</option>
                <option value="ap-south-1c">ap-south-1c</option>
              </select>
            </div>

            <InputField
              name="rootVolumeSizeGb"
              label="Root EBS gp3 (GiB)"
              type="number"
              min={30}
              max={80}
              value={String(form.rootVolumeSizeGb)}
              onChange={(e) => {
                setFormDirty(true);
                setForm((prev) => ({
                  ...prev,
                  rootVolumeSizeGb: Number(e.target.value) || 30,
                }));
              }}
            />

            <InputField
              name="vpcCidr"
              label="VPC CIDR (RFC1918)"
              type="text"
              value={form.vpcCidr}
              onChange={(e) => {
                setFormDirty(true);
                setForm((prev) => ({ ...prev, vpcCidr: e.target.value }));
              }}
            />

            <InputField
              name="publicSubnetCidr"
              label="Public Subnet CIDR"
              type="text"
              value={form.publicSubnetCidr}
              onChange={(e) => {
                setFormDirty(true);
                setForm((prev) => ({ ...prev, publicSubnetCidr: e.target.value }));
              }}
            />

            <InputField
              name="estimatedDemoHours"
              label="Assumed demo session hours"
              type="number"
              min={1}
              max={24}
              value={String(form.estimatedDemoHours)}
              onChange={(e) => {
                setFormDirty(true);
                setForm((prev) => ({
                  ...prev,
                  estimatedDemoHours: Math.max(1, Math.min(24, Number(e.target.value) || 4)),
                }));
              }}
            />

            <InputField
              name="pinnedAmiId"
              label="Pinned AL2023 AMI ID (optional)"
              type="text"
              placeholder="Resolved automatically on plan"
              value={form.pinnedAmiId ?? ''}
              onChange={(e) => {
                setFormDirty(true);
                setForm((prev) => ({
                  ...prev,
                  pinnedAmiId: e.target.value.trim() || null,
                }));
              }}
            />
          </div>

          <div className="space-y-2 border-t border-border pt-4 text-xs text-ink-secondary">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={form.assignPublicIp}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({ ...prev, assignPublicIp: e.target.checked }));
                }}
              />
              <span>Assign ephemeral public IPv4 ($0.005/hr) for outbound SSM (inbound ports stay closed)</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={form.enableEcr}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({ ...prev, enableEcr: e.target.checked }));
                }}
              />
              <span>Provision private AES256 ECR repository ($0.10/GB-mo) for container images</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={form.rootVolumeDeleteOnTermination}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({ ...prev, rootVolumeDeleteOnTermination: e.target.checked }));
                }}
              />
              <span>Delete encrypted root EBS gp3 volume when EC2 instance terminates</span>
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={Boolean(form.enableCloudWatchLogs)}
                  onChange={(e) => {
                    setFormDirty(true);
                    setForm((prev) => ({ ...prev, enableCloudWatchLogs: e.target.checked }));
                  }}
                />
                <span>Opt in to Terraform-managed CloudWatch Log Group (redacted lifecycle events)</span>
              </label>
              {form.enableCloudWatchLogs ? (
                <select
                  aria-label="CloudWatch Log Group retention days"
                  value={form.cloudWatchLogRetentionDays ?? 7}
                  onChange={(e) => {
                    setFormDirty(true);
                    setForm((prev) => ({
                      ...prev,
                      cloudWatchLogRetentionDays: Number(e.target.value),
                    }));
                  }}
                  className="rounded-token border border-border bg-bg-secondary px-2 py-1 text-xs text-ink"
                >
                  <option value={7}>7 days retention</option>
                  <option value={14}>14 days retention</option>
                  <option value={30}>30 days retention</option>
                </select>
              ) : null}
            </div>

            <div className="mt-3 grid gap-3 rounded-token border border-border bg-bg-elevated/50 p-3.5 sm:grid-cols-2">
              <InputField
                name="appIngressCidr"
                label="Operator HTTP (80) allowlist CIDR (optional /32)"
                type="text"
                placeholder="Leave blank to keep all inbound ports closed"
                value={form.appIngressCidr ?? ''}
                onChange={(e) => {
                  const val = e.target.value.trim() || null;
                  setFormDirty(true);
                  setForm((prev) => ({
                    ...prev,
                    appIngressCidr: val,
                    appHttpDemoAcknowledged: val ? prev.appHttpDemoAcknowledged : false,
                  }));
                }}
              />
              <div className="flex flex-col justify-end space-y-1.5">
                <label className="flex items-start gap-2 text-xs text-ink-secondary">
                  <input
                    type="checkbox"
                    disabled={!form.appIngressCidr}
                    checked={Boolean(form.appHttpDemoAcknowledged)}
                    onChange={(e) => {
                      setFormDirty(true);
                      setForm((prev) => ({
                        ...prev,
                        appHttpDemoAcknowledged: e.target.checked,
                      }));
                    }}
                  />
                  <span>
                    Acknowledge plain HTTP (port 80) for non-sensitive IPv4 /32 demo traffic only
                    (no automatic IP detection; ISP IP changes require a fresh ingress plan)
                  </span>
                </label>
              </div>
            </div>
          </div>

          <div className="space-y-2.5 rounded-token border border-border bg-bg-elevated/60 p-4 text-xs">
            <p className="font-semibold text-ink">Pre-apply operator checklist (required before planning)</p>
            <label className="flex items-start gap-2 text-ink-secondary">
              <input
                type="checkbox"
                checked={form.preflightAcknowledgements.confirmedAccountAndBilling}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({
                    ...prev,
                    preflightAcknowledgements: {
                      ...prev.preflightAcknowledgements,
                      confirmedAccountAndBilling: e.target.checked,
                    },
                  }));
                }}
              />
              <span>Confirmed active AWS account, Mumbai region, Free Tier/credit expiry &amp; AWS Budget alert.</span>
            </label>
            <label className="flex items-start gap-2 text-ink-secondary">
              <input
                type="checkbox"
                checked={form.preflightAcknowledgements.confirmedServiceQuotas}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({
                    ...prev,
                    preflightAcknowledgements: {
                      ...prev.preflightAcknowledgements,
                      confirmedServiceQuotas: e.target.checked,
                    },
                  }));
                }}
              />
              <span>Confirmed VPC, Internet Gateway, and EC2 vCPU quotas &amp; AZ offering in ap-south-1.</span>
            </label>
            <label className="flex items-start gap-2 text-ink-secondary">
              <input
                type="checkbox"
                checked={form.preflightAcknowledgements.acknowledgedCostAndUnknowns}
                onChange={(e) => {
                  setFormDirty(true);
                  setForm((prev) => ({
                    ...prev,
                    preflightAcknowledgements: {
                      ...prev.preflightAcknowledgements,
                      acknowledgedCostAndUnknowns: e.target.checked,
                    },
                  }));
                }}
              />
              <span>Acknowledged known hourly/monthly rates, unknown variable egress fees, and taxes.</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Button
              variant="secondary"
              disabled={saveConfigMutation.isPending || activeOpRunning}
              onClick={() => void handleSaveConfig()}
            >
              {saveConfigMutation.isPending ? 'Saving...' : 'Save configuration'}
            </Button>
            <Button
              disabled={
                !capability.canRequestPlan ||
                formDirty ||
                !acksComplete ||
                activeOpRunning ||
                requestPlanMutation.isPending
              }
              onClick={() => void handlePlanRequest('PLAN')}
            >
              {requestPlanMutation.isPending ? 'Queueing plan...' : 'Request Terraform plan'}
            </Button>
          </div>
        </Card>

        {/* Cost Scenarios Card */}
        <Card className="p-6 space-y-4 lg:col-span-5">
          <div>
            <h3 className="text-base font-semibold text-ink">Estimated AWS Cost (USD, ap-south-1)</h3>
            <p className="mt-0.5 text-xs text-ink-muted">
              Rates retrieved {liveCostEstimate.retrievedDate}. {liveCostEstimate.source}.{' '}
              <a
                href={liveCostEstimate.calculatorUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent-text hover:underline"
              >
                AWS Calculator
              </a>
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {[liveCostEstimate.scenarios.shortDemo, liveCostEstimate.scenarios.monthly730h].map((s) => (
              <div key={s.id} className="rounded-token border border-border bg-bg-elevated p-3.5">
                <p className="text-[11px] font-medium uppercase tracking-wide text-ink-muted">
                  {s.label}
                </p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-ink">
                  ${s.knownTotalUsd.toFixed(2)}{' '}
                  <span className="text-xs font-normal text-warning-text">+ variable</span>
                </p>
              </div>
            ))}
          </div>

          <div className="space-y-2 border-t border-border pt-3 text-xs">
            {liveCostEstimate.scenarios.monthly730h.items.map((item) => (
              <div key={item.id} className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-ink-secondary">{item.label}</div>
                  <div className="font-mono text-[11px] text-ink-muted">{item.formula}</div>
                </div>
                <div className="shrink-0 font-mono tabular-nums text-right">
                  {item.status === 'UNKNOWN_REQUIRES_ACK' ? (
                    <span className="text-warning-text">Unknown (usage)</span>
                  ) : (
                    <span className="text-ink">${(item.amountUsd ?? 0).toFixed(2)}/mo</span>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-token border border-border/80 bg-bg-elevated/60 p-3 text-xs text-ink-secondary space-y-1">
            <div>
              <strong>While EC2 stopped:</strong>{' '}
              <span className="font-mono tabular-nums">
                ~${liveCostEstimate.lifecycleImpact.whileStoppedMonthlyUsd.toFixed(2)}/mo
              </span>{' '}
              (EBS + S3 state + ECR). {liveCostEstimate.lifecycleImpact.whileStoppedNotes}
            </div>
            <div>
              <strong>After destroy:</strong>{' '}
              {liveCostEstimate.lifecycleImpact.afterDestroyMonthlyEstimateNote}
            </div>
          </div>

          <ul className="list-disc pl-4 text-[11px] text-ink-muted space-y-1">
            {liveCostEstimate.exclusions.map((ex) => (
              <li key={ex}>{ex}</li>
            ))}
          </ul>
        </Card>
      </div>

      {/* 4. Provisioned Resources & Drift Verification */}
      {environment ? (
        <Card className="p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-ink">
                Verified Resources &amp; Drift Detection
              </h3>
              <p className="mt-0.5 text-xs text-ink-secondary">
                {observed
                  ? `Last verified ${environment.verifiedAt ? formatDateTime(environment.verifiedAt) : 'recently'} in ${observed.region}.`
                  : 'Resources populate strictly after an approved plan executes and AWS read checks succeed.'}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={
                  !capability.awsEnabled ||
                  activeOpRunning ||
                  (environment.status !== 'READY' && environment.status !== 'DRIFTED')
                }
                onClick={() => void handlePlanRequest('DRIFT_CHECK')}
              >
                Check drift
              </Button>
              {environment.status === 'DRIFTED' || environment.status === 'NEEDS_RECONCILIATION' ? (
                <Button
                  disabled={!capability.awsEnabled || activeOpRunning}
                  onClick={() => void handlePlanRequest('RECONCILE_PLAN')}
                >
                  Generate reconciliation plan
                </Button>
              ) : null}
            </div>
          </div>

          {observed ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
              <div className="rounded-token border border-border bg-bg-elevated p-3 space-y-1">
                <div className="text-ink-muted">VPC &amp; Subnet</div>
                <div className="font-mono text-ink truncate">{observed.vpcId || '—'}</div>
                <div className="font-mono text-ink-secondary truncate">{observed.subnetId || '—'}</div>
                {observed.consoleLinks.vpc ? (
                  <a
                    href={observed.consoleLinks.vpc}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-accent-text hover:underline"
                  >
                    <span>VPC Console</span>
                    <ExternalLinkIcon className="h-3 w-3" />
                  </a>
                ) : null}
              </div>

              <div className="rounded-token border border-border bg-bg-elevated p-3 space-y-1">
                <div className="text-ink-muted">EC2 Compute &amp; Checks</div>
                <div className="font-mono text-ink truncate">
                  {observed.instanceId || '—'} ({observed.instanceState || 'unknown'})
                </div>
                <div className="font-mono text-ink-secondary">
                  System: {observed.instanceSystemStatus || '—'} · Inst: {observed.instanceStatusCheck || '—'}
                </div>
                {observed.consoleLinks.ec2Instance ? (
                  <a
                    href={observed.consoleLinks.ec2Instance}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-accent-text hover:underline"
                  >
                    <span>EC2 Console</span>
                    <ExternalLinkIcon className="h-3 w-3" />
                  </a>
                ) : null}
              </div>

              <div className="rounded-token border border-border bg-bg-elevated p-3 space-y-1">
                <div className="text-ink-muted">SSM Fleet Manager &amp; SG</div>
                <div className="font-mono text-ink">SSM: {observed.ssmPingStatus || 'Pending'}</div>
                <div className="font-mono text-ink-secondary">
                  SG inbound: {observed.appIngressCidr || 'Closed (0 rules)'} · Encrypted gp3:{' '}
                  {observed.rootVolumeEncrypted ? 'Yes' : 'No'}
                </div>
                <div className="font-mono text-ink-secondary">
                  Bootstrap: {observed.bootstrapVerified ? 'Verified' : 'Incomplete'} · IMDS block:{' '}
                  {observed.imdsBlockedVerified ? 'Yes' : '—'}
                </div>
                {observed.dockerVersion || observed.nginxVersion || observed.ssmAgentVersion ? (
                  <div className="font-mono text-[11px] text-ink-muted truncate">
                    Docker {observed.dockerVersion ?? '—'} · Nginx {observed.nginxVersion ?? '—'} · SSM {observed.ssmAgentVersion ?? '—'}
                  </div>
                ) : null}
                {observed.consoleLinks.ssmManagedNodes ? (
                  <a
                    href={observed.consoleLinks.ssmManagedNodes}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-accent-text hover:underline"
                  >
                    <span>SSM Console</span>
                    <ExternalLinkIcon className="h-3 w-3" />
                  </a>
                ) : null}
              </div>

              <div className="rounded-token border border-border bg-bg-elevated p-3 space-y-1">
                <div className="text-ink-muted">Private ECR &amp; State Backend</div>
                <div className="font-mono text-ink truncate">
                  {observed.ecrRepositoryName || 'ECR disabled'}
                </div>
                <div className="font-mono text-ink-secondary truncate">
                  Profile: {observed.instanceProfileName || '—'}
                </div>
                {observed.consoleLinks.ecrRepository ? (
                  <a
                    href={observed.consoleLinks.ecrRepository}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-accent-text hover:underline"
                  >
                    <span>ECR Console</span>
                    <ExternalLinkIcon className="h-3 w-3" />
                  </a>
                ) : null}
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* Private ECR Artifact Inventory & Reviewed Deletion */}
      {observed?.ecrRepositoryName ? (
        <Card className="p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-ink">
                Private ECR Image Inventory
              </h3>
              <p className="mt-0.5 text-xs text-ink-secondary">
                Repository <code className="font-mono">{observed.ecrRepositoryName}</code> has{' '}
                <code className="font-mono">force_delete=false</code>. Active runtime and latest
                recovery digests stay protected until retired.
              </p>
            </div>
            {canInspectEcr ? (
              <Button
                variant="secondary"
                className="text-xs"
                disabled={ecrImagesQuery.isFetching}
                onClick={() => void ecrImagesQuery.refetch()}
              >
                {ecrImagesQuery.isFetching ? 'Refreshing ECR...' : 'Refresh ECR inventory'}
              </Button>
            ) : null}
          </div>

          {!canInspectEcr ? (
            <Alert
              tone="info"
              title="ECR inspection requires aws-runtime executor"
              message="Start Compose profile aws-runtime with AWS_RUNTIME_ENABLED=true and a valid runtime session to inspect or delete private ECR digests."
            />
          ) : ecrImagesQuery.isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : ecrImagesQuery.isError ? (
            <Alert
              title="Could not inspect ECR repository"
              message={
                ecrImagesQuery.error instanceof Error
                  ? ecrImagesQuery.error.message
                  : 'ECR inspection failed.'
              }
            />
          ) : ecrImagesQuery.data && ecrImagesQuery.data.images.length === 0 ? (
            <p className="text-xs text-ink-muted">
              No container images currently stored in {ecrImagesQuery.data.repositoryName}.
            </p>
          ) : ecrImagesQuery.data ? (
            <div className="space-y-3">
              {ecrError ? <Alert title="ECR deletion failed" message={ecrError} /> : null}
              <ul className="divide-y divide-border rounded-token border border-border bg-bg-secondary text-xs">
                {ecrImagesQuery.data.images.map((img) => {
                  const checked = selectedEcrDigests.includes(img.imageDigest);
                  return (
                    <li
                      key={img.imageDigest}
                      className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <label className="flex min-w-0 items-start gap-2.5">
                        <input
                          type="checkbox"
                          disabled={img.protected}
                          checked={checked}
                          onChange={(e) => {
                            setSelectedEcrDigests((prev) =>
                              e.target.checked
                                ? [...prev, img.imageDigest]
                                : prev.filter((d) => d !== img.imageDigest),
                            );
                          }}
                        />
                        <div className="min-w-0 space-y-0.5">
                          <div className="font-mono text-ink truncate">{img.imageDigest}</div>
                          <div className="text-ink-muted">
                            Tags: {img.imageTags.join(', ') || 'untagged'} ·{' '}
                            {(img.imageSizeBytes / (1024 * 1024)).toFixed(1)} MiB
                            {img.commitSha ? ` · commit ${img.commitSha.slice(0, 7)}` : ''}
                          </div>
                          {img.protectionReason ? (
                            <div className="text-[11px] text-warning-text">{img.protectionReason}</div>
                          ) : null}
                        </div>
                      </label>
                      <Badge
                        tone={
                          img.ownership === 'ACTIVE_RUNTIME'
                            ? 'success'
                            : img.ownership === 'PRIOR_RECOVERY'
                              ? 'accent'
                              : img.ownership === 'UNRECOGNIZED'
                                ? 'warning'
                                : 'neutral'
                        }
                      >
                        {img.ownership}
                      </Badge>
                    </li>
                  );
                })}
              </ul>

              {selectedEcrDigests.length > 0 ? (
                <div className="flex flex-wrap items-end gap-3 rounded-token border border-danger/30 bg-danger/5 p-3">
                  <div className="flex-1 min-w-[200px]">
                    <InputField
                      name="ecrRepoConfirm"
                      label={`Type "${observed.ecrRepositoryName}" to delete ${selectedEcrDigests.length} selected digest(s)`}
                      type="text"
                      value={ecrRepoConfirm}
                      onChange={(e) => setEcrRepoConfirm(e.target.value)}
                    />
                  </div>
                  <Button
                    variant="danger"
                    disabled={
                      !capability.canApprove ||
                      ecrRepoConfirm.trim() !== observed.ecrRepositoryName ||
                      deleteEcrMutation.isPending
                    }
                    onClick={() => {
                      setEcrError(null);
                      void deleteEcrMutation
                        .mutateAsync({
                          imageDigests: selectedEcrDigests,
                          confirmRepositoryName: ecrRepoConfirm.trim(),
                        })
                        .then(() => {
                          setSelectedEcrDigests([]);
                          setEcrRepoConfirm('');
                          pushToast({
                            tone: 'success',
                            message: 'Selected ECR images deleted from repository',
                          });
                        })
                        .catch((err) => {
                          setEcrError(err instanceof Error ? err.message : 'ECR delete failed.');
                        });
                    }}
                  >
                    {deleteEcrMutation.isPending ? 'Deleting...' : 'Delete selected images'}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* 5. Progress Timeline & Plan Audit History */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-6 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-ink">Infrastructure timeline</h3>
            {activeOperation ? (
              <div className="flex items-center gap-2">
                <Badge tone="accent">{activeOperation.phase || activeOperation.status}</Badge>
                <Button
                  variant="secondary"
                  className="h-7 px-2.5 text-xs"
                  disabled={cancelMutation.isPending}
                  onClick={() => void cancelMutation.mutateAsync(activeOperation.id)}
                >
                  Cancel
                </Button>
              </div>
            ) : null}
          </div>
          {liveEvents.length === 0 ? (
            <p className="text-xs text-ink-muted">
              Configuration changes, plan hashes, approvals, drift checks, and apply events appear here in order.
            </p>
          ) : (
            <div className="max-h-72 overflow-y-auto space-y-2 pr-1">
              {liveEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="rounded border border-border/70 bg-bg-elevated/60 px-3 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                    <span className="font-mono">{ev.type}</span>
                    <span className="font-mono tabular-nums">{formatDateTime(ev.createdAt)}</span>
                  </div>
                  <p className="mt-0.5 text-ink-secondary">{ev.message}</p>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card className="p-6 space-y-3">
          <h3 className="text-base font-semibold text-ink">Plan review history</h3>
          {recentPlans.length === 0 ? (
            <p className="text-xs text-ink-muted">No Terraform plans generated for this project yet.</p>
          ) : (
            <div className="space-y-2">
              {recentPlans.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-bg-elevated/60 px-3 py-2 text-xs"
                >
                  <div>
                    <span className="font-mono font-medium text-ink">
                      {p.intent} · {p.planSha256.slice(0, 10)}
                    </span>
                    <div className="text-[11px] text-ink-muted">
                      v{p.desiredConfigVersion} · {formatDateTime(p.createdAt)}
                    </div>
                  </div>
                  <Badge
                    tone={
                      p.approvalStatus === 'CONSUMED'
                        ? 'success'
                        : p.approvalStatus === 'REJECTED' || p.approvalStatus === 'FAILED_EXECUTION'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {p.approvalStatus}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* 6. Separate Danger Area: Scoped Destroy & Residual Verification */}
      {environment ? (
        <Card className="border-danger/30 bg-surface p-6 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <h3 className="text-base font-semibold text-ink">
                Danger area · Destroy AWS demo environment
              </h3>
              <p className="text-xs text-ink-secondary">
                Produces a separate reviewed destroy plan scoped strictly to stack{' '}
                <span className="font-mono">{environment.stackId.slice(0, 8)}</span>. Shared S3 state bucket and non-empty ECR images remain protected.
              </p>
            </div>
            <Button
              variant="danger"
              disabled={
                !capability.awsEnabled ||
                activeOpRunning ||
                environment.status === 'NOT_CONFIGURED' ||
                environment.status === 'DESTROYED'
              }
              onClick={() => void handlePlanRequest('DESTROY_PLAN')}
            >
              Prepare destroy plan
            </Button>
          </div>

          {pendingPlan && pendingPlan.isDestroyPlan && pendingPlan.approvalStatus === 'APPROVED' ? (
            <div className="rounded-token border border-danger/40 bg-danger/5 p-4 space-y-3">
              <p className="text-xs text-ink">
                Destroy plan <span className="font-mono">{pendingPlan.planSha256.slice(0, 12)}</span>{' '}
                is approved. Type <strong className="font-mono">{environment.environmentName}</strong> to execute teardown:
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  value={destroyConfirmInput}
                  onChange={(e) => setDestroyConfirmInput(e.target.value)}
                  placeholder={environment.environmentName}
                  aria-label="Type environment name to confirm destroy"
                  className="rounded-token border border-danger/40 bg-bg px-3 py-1.5 font-mono text-xs text-ink"
                />
                <Button
                  variant="danger"
                  disabled={
                    !capability.canApprove ||
                    destroyConfirmInput.trim() !== environment.environmentName ||
                    executeMutation.isPending
                  }
                  onClick={() => void handleExecute(pendingPlan)}
                >
                  {executeMutation.isPending ? 'Destroying...' : 'Authorize & destroy'}
                </Button>
              </div>
            </div>
          ) : null}

          {environment.lastResidualReport && environment.lastResidualReport.length > 0 ? (
            <div className="space-y-2 pt-2 border-t border-border">
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Post-destroy AWS resource &amp; cost inventory
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                {environment.lastResidualReport.map((item) => (
                  <div
                    key={item.category}
                    className="rounded border border-border/70 bg-bg-elevated/60 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-ink">{item.category}</span>
                      <Badge
                        tone={
                          item.status === 'REMOVED'
                            ? 'success'
                            : item.status === 'RETAINED'
                              ? 'warning'
                              : 'neutral'
                        }
                      >
                        {item.status}
                      </Badge>
                    </div>
                    <div className="mt-1 text-[11px] text-ink-secondary">{item.billingImpact}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      <Dialog
        open={rejectOpen}
        onClose={() => setRejectOpen(false)}
        title="Reject Terraform plan"
        description="Provide an audit reason explaining why this plan should not be applied."
      >
        <div className="space-y-4">
          <InputField
            name="rejectionReason"
            label="Rejection reason"
            type="text"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder="e.g. Unexpected replacement or CIDR mismatch"
          />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRejectOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={rejectReason.trim().length < 3 || rejectMutation.isPending || !pendingPlan}
              onClick={() => pendingPlan && void handleReject(pendingPlan)}
            >
              Reject plan
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
