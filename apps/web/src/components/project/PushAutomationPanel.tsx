import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  DeployTarget,
  ProjectAutomationRuleDto,
  ProjectRepositoryDto,
} from '@deployforge/contracts';
import { formatDateTime } from '../../lib/format';
import {
  useProjectAutomationQuery,
  useResumeAutomationMutation,
  useUpdateAutomationMutation,
} from '../../lib/queries';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';

function TargetAutomationCard({
  projectId,
  target,
  rule,
  repository,
  webhookConfigured,
  onSuccess,
}: {
  projectId: string;
  target: DeployTarget;
  rule: ProjectAutomationRuleDto | null;
  repository: ProjectRepositoryDto | null | undefined;
  webhookConfigured: boolean;
  onSuccess: (msg: string) => void;
}) {
  const updateMutation = useUpdateAutomationMutation(projectId);
  const resumeMutation = useResumeAutomationMutation(projectId);

  const [branch, setBranch] = useState(
    rule?.branch || repository?.selectedBranch || 'main',
  );
  const [confirmPolicy, setConfirmPolicy] = useState(false);
  const [awsOptIn, setAwsOptIn] = useState(rule?.awsOperatorOptIn ?? false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setBranch(rule?.branch || repository?.selectedBranch || 'main');
    setAwsOptIn(rule?.awsOperatorOptIn ?? false);
  }, [rule?.branch, rule?.awsOperatorOptIn, repository?.selectedBranch]);

  const isEnabled = Boolean(rule?.enabled);
  const isPaused = Boolean(rule?.paused);

  async function handleEnableOrUpdate() {
    setErrorMsg(null);
    try {
      await updateMutation.mutateAsync({
        target,
        enabled: true,
        branch: branch.trim(),
        expectedVersion: rule?.version,
        confirmPolicy,
        awsOperatorOptIn: target === 'AWS' ? awsOptIn : false,
      });
      setConfirmPolicy(false);
      onSuccess(`Enabled push deployments for ${target} branch "${branch.trim()}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save automation settings.');
    }
  }

  async function handleDisable() {
    setErrorMsg(null);
    try {
      await updateMutation.mutateAsync({
        target,
        enabled: false,
        branch: branch.trim() || repository?.selectedBranch || 'main',
        expectedVersion: rule?.version,
        confirmPolicy: false,
        awsOperatorOptIn: false,
      });
      onSuccess(`Disabled push deployments for ${target}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to disable automation.');
    }
  }

  async function handleResume() {
    setErrorMsg(null);
    try {
      await resumeMutation.mutateAsync({
        target,
        expectedVersion: rule?.version,
        confirmResume: true,
      });
      onSuccess(`Resumed ${target} branch push deployments cleanly.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to resume automation.');
    }
  }

  return (
    <div className="rounded-token border border-border bg-bg-secondary/60 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-ink">{target} target push trigger</span>
          {!isEnabled ? (
            <Badge tone="neutral">Off</Badge>
          ) : isPaused ? (
            <Badge tone="warning">Paused</Badge>
          ) : (
            <Badge tone="success">Active</Badge>
          )}
          {rule?.approvedConfigVersion ? (
            <span className="font-mono text-[11px] text-ink-muted">
              approved cfg v{rule.approvedConfigVersion}
            </span>
          ) : null}
        </div>
        {isEnabled ? (
          <Button
            variant="secondary"
            disabled={updateMutation.isPending}
            onClick={() => void handleDisable()}
          >
            Disable
          </Button>
        ) : null}
      </div>

      {isPaused && rule?.pauseReason ? (
        <Alert
          tone="info"
          title="Push automation is paused"
          message={`${rule.pauseReason} Manual intervention or configuration changes pause automatic deployments to avoid redeploying a bad revision.`}
          action={
            <Button
              disabled={resumeMutation.isPending}
              onClick={() => void handleResume()}
            >
              {resumeMutation.isPending ? 'Resuming...' : 'Resume push deployments'}
            </Button>
          }
        />
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 text-xs">
        <div>
          <label
            htmlFor={`auto-branch-${target}`}
            className="block font-medium text-ink-secondary"
          >
            Exact GitHub branch (refs/heads/&lt;branch&gt;)
          </label>
          <input
            id={`auto-branch-${target}`}
            type="text"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="main"
            className="mt-1 w-full rounded-token border border-border bg-surface px-3 py-1.5 font-mono text-xs text-ink focus:border-accent focus:outline-none"
          />
        </div>
        <div className="space-y-1">
          <p className="font-medium text-ink-secondary">Bound repository</p>
          <p className="font-mono text-ink">
            {repository?.fullName ?? 'No repository connected yet'}
          </p>
          {rule?.lastDeliveryOutcome ? (
            <p className="text-[11px] text-ink-muted">
              Last delivery: {rule.lastDeliveryOutcome}
              {rule.lastDeliveryAt ? ` · ${formatDateTime(rule.lastDeliveryAt)}` : ''}
            </p>
          ) : null}
        </div>
      </div>

      {!isEnabled ? (
        <div className="space-y-2.5 text-xs">
          <label className="flex items-start gap-2 text-ink-secondary">
            <input
              type="checkbox"
              checked={confirmPolicy}
              onChange={(e) => setConfirmPolicy(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-border accent-[var(--df-accent)]"
            />
            <span>
              Deploy verified commits pushed to this exact trusted branch using saved{' '}
              {target} config (material config/secret changes automatically pause triggers).
            </span>
          </label>

          {target === 'AWS' ? (
            <label className="flex items-start gap-2 text-ink-secondary">
              <input
                type="checkbox"
                checked={awsOptIn}
                onChange={(e) => setAwsOptIn(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-border accent-[var(--df-accent)]"
              />
              <span>
                Operator opt-in: run automated builds/ECR pushes on my already provisioned READY EC2
                host (pushes never trigger Terraform, start EC2, or open ingress).
              </span>
            </label>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              disabled={
                updateMutation.isPending ||
                !repository ||
                !confirmPolicy ||
                (target === 'AWS' && !awsOptIn)
              }
              onClick={() => void handleEnableOrUpdate()}
            >
              {updateMutation.isPending ? 'Saving...' : `Enable ${target} push automation`}
            </Button>
            {!webhookConfigured ? (
              <span className="text-[11px] text-ink-muted">
                Note: GITHUB_WEBHOOK_SECRET is not configured yet; rule can be prepared now and
                webhook delivery starts once configured.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {errorMsg ? <Alert tone="error" message={errorMsg} /> : null}
    </div>
  );
}

export function PushAutomationPanel({
  projectId,
  repository,
}: {
  projectId: string;
  repository: ProjectRepositoryDto | null | undefined;
}) {
  const automationQuery = useProjectAutomationQuery(projectId, true);
  const [notice, setNotice] = useState<string | null>(null);

  if (automationQuery.isLoading) {
    return (
      <Card className="p-6 space-y-3">
        <Skeleton className="h-6 w-56" />
        <Skeleton className="h-28 w-full" />
      </Card>
    );
  }

  if (automationQuery.isError) {
    return (
      <Alert
        tone="error"
        title="Could not load push automation settings"
        message={
          automationQuery.error instanceof Error
            ? automationQuery.error.message
            : 'Unable to fetch automation status.'
        }
        action={
          <Button variant="secondary" onClick={() => void automationQuery.refetch()}>
            Retry
          </Button>
        }
      />
    );
  }

  const detail = automationQuery.data;
  const localRule = detail?.rules.find((r) => r.target === 'LOCAL') ?? null;
  const awsRule = detail?.rules.find((r) => r.target === 'AWS') ?? null;
  const deliveries = detail?.recentDeliveries ?? [];

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-ink">Deploy on GitHub push</h2>
            <Badge tone={detail?.webhookConfigured ? 'success' : 'neutral'}>
              {detail?.webhookConfigured ? 'Webhook receiver ready' : 'Webhook secret unset'}
            </Badge>
          </div>
          <p className="text-xs text-ink-secondary">
            Verified GitHub App push webhooks enqueue the exact pushed commit SHA through
            DeployForge’s trusted build and blue-green promotion pipeline.
          </p>
        </div>
      </div>

      {notice ? <Alert tone="info" message={notice} /> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <TargetAutomationCard
          projectId={projectId}
          target="LOCAL"
          rule={localRule}
          repository={repository}
          webhookConfigured={Boolean(detail?.webhookConfigured)}
          onSuccess={(m) => setNotice(m)}
        />
        <TargetAutomationCard
          projectId={projectId}
          target="AWS"
          rule={awsRule}
          repository={repository}
          webhookConfigured={Boolean(detail?.webhookConfigured)}
          onSuccess={(m) => setNotice(m)}
        />
      </div>

      <div className="space-y-2 border-t border-border pt-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
          Recent webhook deliveries (sanitized)
        </h3>
        {deliveries.length === 0 ? (
          <p className="text-xs text-ink-secondary">
            No signed webhook deliveries recorded for this project’s repository yet.
          </p>
        ) : (
          <div className="space-y-2">
            {deliveries.map((d) => (
              <div
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-token border border-border bg-bg-secondary/40 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Badge
                    tone={
                      d.outcome === 'ACCEPTED'
                        ? 'success'
                        : d.outcome === 'BLOCKED'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {d.outcome}
                  </Badge>
                  <span className="font-mono text-ink-muted">{d.eventType}</span>
                  {d.afterSha ? <CopyShaButton sha={d.afterSha} /> : null}
                  {d.reason ? (
                    <span className="truncate text-ink-secondary max-w-md">{d.reason}</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-3 text-[11px] text-ink-muted shrink-0">
                  <span>{formatDateTime(d.receivedAt)}</span>
                  {d.deploymentRunId ? (
                    <Link
                      to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(d.deploymentRunId)}`}
                      className="font-medium text-accent hover:underline"
                    >
                      Run →
                    </Link>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
