import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  ApplicationRuntimeDto,
  DeployTarget,
  DeploymentReleaseDto,
  DeploymentReleaseSource,
  DeploymentReleaseStatus,
} from '@deployforge/contracts';
import { formatDateTime } from '../../lib/format';
import {
  useProjectReleasesQuery,
  useRetireReleaseMutation,
  useRollbackReleaseMutation,
} from '../../lib/queries';
import { ConfirmDialog } from '../ConfirmDialog';
import { Dialog } from '../ui/Dialog';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';

function releaseSourceBadge(source: DeploymentReleaseSource): {
  label: string;
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
} {
  switch (source) {
    case 'GITHUB_PUSH':
      return { label: 'GitHub push', tone: 'accent' };
    case 'ROLLBACK':
      return { label: 'Rollback', tone: 'warning' };
    case 'AUTO_RECOVERY':
      return { label: 'Auto-recovered', tone: 'warning' };
    default:
      return { label: 'Manual', tone: 'neutral' };
  }
}

function releaseStatusBadge(status: DeploymentReleaseStatus): {
  label: string;
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
} {
  switch (status) {
    case 'ACTIVE':
      return { label: 'Serving now', tone: 'success' };
    case 'RETAINED':
      return { label: 'Retained', tone: 'neutral' };
    case 'ROLLED_BACK':
      return { label: 'Superseded by rollback', tone: 'warning' };
    case 'FAILED_BEFORE_SWITCH':
      return { label: 'Failed before switch', tone: 'danger' };
    case 'FAILED_AFTER_SWITCH':
      return { label: 'Failed after switch', tone: 'danger' };
    case 'RETIRED':
      return { label: 'Retired', tone: 'neutral' };
  }
}

function makeKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function ReleaseHistoryPanel({
  projectId,
  target,
  runtime,
  canExecuteTarget = true,
  targetDisabledReason,
}: {
  projectId: string;
  target: DeployTarget;
  runtime: ApplicationRuntimeDto | null;
  canExecuteTarget?: boolean;
  targetDisabledReason?: string | null;
}) {
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [copiedDigestId, setCopiedDigestId] = useState<string | null>(null);
  const [reviewRelease, setReviewRelease] = useState<DeploymentReleaseDto | null>(null);
  const [retireRelease, setRetireRelease] = useState<DeploymentReleaseDto | null>(null);
  const [confirmEffectsAck, setConfirmEffectsAck] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const rollbackCancelRef = useRef<HTMLButtonElement>(null);

  const releasesQuery = useProjectReleasesQuery(projectId, target, true, cursor);
  const rollbackMutation = useRollbackReleaseMutation(projectId);
  const retireMutation = useRetireReleaseMutation(projectId);

  async function copyDigest(id: string, digest: string) {
    try {
      await navigator.clipboard.writeText(digest);
      setCopiedDigestId(id);
      window.setTimeout(() => setCopiedDigestId((prev) => (prev === id ? null : prev)), 1600);
    } catch {
      // Ignore clipboard rejection
    }
  }

  async function handleConfirmRollback() {
    if (!reviewRelease || !confirmEffectsAck) return;
    setActionError(null);
    setActionNotice(null);
    try {
      await rollbackMutation.mutateAsync({
        releaseId: reviewRelease.id,
        input: {
          target,
          expectedCurrentGeneration: runtime?.activeGeneration ?? 0,
          idempotencyKey: makeKey('rollback'),
          reason: `Owner rolled back to g${reviewRelease.generation} (${reviewRelease.commitSha.slice(0, 7)})`,
          confirmRollback: true,
        },
      });
      setActionNotice(
        `Queued verified rollback to generation g${reviewRelease.generation} (${reviewRelease.commitSha.slice(0, 7)}). Automatic push deployments were paused cleanly.`,
      );
      setReviewRelease(null);
      setConfirmEffectsAck(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to start rollback.');
    }
  }

  async function handleConfirmRetire() {
    if (!retireRelease) return;
    setActionError(null);
    try {
      await retireMutation.mutateAsync({
        releaseId: retireRelease.id,
        input: {
          reason: 'Retired rollback eligibility for cleanup review.',
        },
      });
      setActionNotice(
        `Retired rollback eligibility for release g${retireRelease.generation}. Its retained ECR image may now be deleted cleanly.`,
      );
      setRetireRelease(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to retire release eligibility.');
    }
  }

  const data = releasesQuery.data;
  const releases = data?.releases ?? [];
  const serving = data?.servingRelease ?? null;

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-ink">
            Release history &amp; verified rollback ({target})
          </h3>
          <p className="text-xs text-ink-secondary">
            Every release pins an immutable commit SHA, OCI digest, and snapshot. Rollback restores
            a verified artifact cleanly without rebuilding the branch.
          </p>
        </div>
        {data ? (
          <Badge tone="neutral">{data.totalCount} recorded</Badge>
        ) : null}
      </div>

      {actionNotice ? (
        <Alert tone="info" title="Release update" message={actionNotice} />
      ) : null}
      {actionError && !reviewRelease && !retireRelease ? (
        <Alert tone="error" title="Release action failed" message={actionError} />
      ) : null}

      {runtime?.lastAttemptOutcome === 'FAILED_BEFORE_SWITCH' ? (
        <Alert
          tone="error"
          title="Latest rollout failed before switching traffic"
          message={
            runtime.lastErrorMessage ||
            `Candidate failed readiness checks before Nginx traffic moved. Serving release g${runtime.activeGeneration} remained online.`
          }
        />
      ) : runtime?.lastAttemptOutcome === 'AUTO_RECOVERED' ? (
        <Alert
          tone="info"
          title="Automatic recovery restored the previous healthy release"
          message={
            runtime.lastRecoveryReason ||
            runtime.lastErrorMessage ||
            'A post-switch stabilization check failed; DeployForge switched back to the previous release and paused push automation.'
          }
        />
      ) : null}

      {releasesQuery.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : releasesQuery.isError ? (
        <Alert
          tone="error"
          title="Unable to load release history"
          message={
            releasesQuery.error instanceof Error
              ? releasesQuery.error.message
              : 'Request failed.'
          }
          action={
            <Button variant="secondary" onClick={() => void releasesQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : releases.length === 0 ? (
        <p className="text-sm text-ink-secondary">
          No immutable releases have been recorded for {target} yet. Deploy a verified snapshot to
          establish a rollback baseline.
        </p>
      ) : (
        <div className="space-y-3">
          {releases.map((rel) => {
            const sourceMeta = releaseSourceBadge(rel.source);
            const statusMeta = releaseStatusBadge(rel.status);
            const isServing = serving?.id === rel.id || rel.status === 'ACTIVE';
            const canRollback =
              canExecuteTarget && !rel.rollbackBlockedReason && !isServing;
            const disabledReason = !canExecuteTarget
              ? targetDisabledReason || `${target} target execution is currently unavailable.`
              : rel.rollbackBlockedReason;

            return (
              <div
                key={rel.id}
                className={`rounded-token border p-4 transition-colors ${
                  isServing
                    ? 'border-[var(--df-accent-border)] bg-accent-soft/40'
                    : 'border-border bg-bg-secondary/50'
                }`}
              >
                <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-ink">
                        g{rel.generation}
                        {rel.slot ? ` · ${rel.slot}` : ''}
                      </span>
                      <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                      <Badge tone={sourceMeta.tone}>{sourceMeta.label}</Badge>
                      {rel.configVersion ? (
                        <span className="font-mono text-[11px] text-ink-muted">
                          cfg v{rel.configVersion}
                        </span>
                      ) : null}
                      {rel.durationMs !== null ? (
                        <span className="font-mono text-[11px] text-ink-muted">
                          {(rel.durationMs / 1000).toFixed(1)}s
                        </span>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <CopyShaButton sha={rel.commitSha} />
                      <span className="font-mono text-ink-secondary">{rel.branch}</span>
                      <code className="break-all font-mono text-[11px] text-ink-muted">
                        {rel.imageDigest.slice(0, 19)}…
                      </code>
                      <button
                        type="button"
                        onClick={() => void copyDigest(rel.id, rel.imageDigest)}
                        className="rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink"
                      >
                        {copiedDigestId === rel.id ? 'Copied digest' : 'Copy digest'}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-ink-muted">
                      <span>Recorded {formatDateTime(rel.activatedAt ?? rel.createdAt)}</span>
                      <span className="font-mono">{rel.releaseMarker}</span>
                      {rel.deploymentRunId ? (
                        <Link
                          to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(rel.deploymentRunId)}`}
                          className="font-medium text-accent hover:underline"
                        >
                          View run &amp; build logs →
                        </Link>
                      ) : null}
                    </div>

                    {rel.failureReason ? (
                      <p className="break-words text-xs text-danger">{rel.failureReason}</p>
                    ) : null}

                    {!canRollback && !isServing && disabledReason ? (
                      <p className="text-[11px] text-ink-muted">{disabledReason}</p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {!isServing && rel.rollbackEligibility === 'ELIGIBLE' ? (
                      <>
                        <Button
                          variant="secondary"
                          disabled={!canRollback || rollbackMutation.isPending}
                          onClick={() => {
                            setActionError(null);
                            setConfirmEffectsAck(false);
                            setReviewRelease(rel);
                          }}
                        >
                          Roll back to g{rel.generation}
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={retireMutation.isPending}
                          onClick={() => {
                            setActionError(null);
                            setRetireRelease(rel);
                          }}
                        >
                          Retire
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {cursor ? (
              <Button variant="secondary" onClick={() => setCursor(undefined)}>
                Back to newest
              </Button>
            ) : (
              <span />
            )}
            {data?.nextCursor ? (
              <Button variant="secondary" onClick={() => setCursor(data.nextCursor!)}>
                Older releases →
              </Button>
            ) : null}
          </div>
        </div>
      )}

      <Dialog
        open={Boolean(reviewRelease)}
        title={reviewRelease ? `Confirm rollback to generation g${reviewRelease.generation}` : 'Confirm rollback'}
        description="Restoring a previous release runs through the same isolated health check and Nginx gateway verification without rebuilding the branch."
        onClose={() => !rollbackMutation.isPending && setReviewRelease(null)}
        closeDisabled={rollbackMutation.isPending}
        initialFocusRef={rollbackCancelRef}
        maxWidthClassName="max-w-lg"
      >
        {reviewRelease ? (
          <div className="space-y-4 text-xs">
            <div className="grid gap-3 rounded-token border border-border bg-bg-secondary p-3 sm:grid-cols-2">
              <div>
                <p className="font-semibold uppercase tracking-wide text-ink-muted">Serving now</p>
                <p className="mt-1 font-mono text-ink">
                  g{runtime?.activeGeneration ?? 0} ·{' '}
                  {runtime?.activeCommitSha ? runtime.activeCommitSha.slice(0, 7) : 'none'}
                </p>
                <p className="mt-0.5 text-ink-muted">
                  Config v{runtime?.activeConfigVersion ?? '—'}
                </p>
              </div>
              <div>
                <p className="font-semibold uppercase tracking-wide text-accent">Target release</p>
                <p className="mt-1 font-mono text-ink">
                  g{reviewRelease.generation} · {reviewRelease.commitSha.slice(0, 7)}
                </p>
                <p className="mt-0.5 text-ink-muted">
                  Config v{reviewRelease.configVersion} · {formatDateTime(reviewRelease.createdAt)}
                </p>
              </div>
              <div className="sm:col-span-2">
                <p className="font-semibold uppercase tracking-wide text-ink-muted">
                  Verified OCI digest
                </p>
                <code className="mt-0.5 block break-all font-mono text-ink-secondary">
                  {reviewRelease.imageDigest}
                </code>
              </div>
            </div>

            <Alert
              tone="info"
              title="Database & external state notice"
              message="Rolling back application code restores the verified image and pinned configuration revision, and pauses automatic push deployments. It does not reverse database migrations, persistent volumes, or external webhook side effects."
            />

            <label className="flex items-start gap-2.5 text-ink-secondary">
              <input
                type="checkbox"
                checked={confirmEffectsAck}
                onChange={(e) => setConfirmEffectsAck(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-border accent-[var(--df-accent)]"
              />
              <span>
                I reviewed the commit SHA, digest, and configuration revision and understand rollback
                resumes serving without reversing data migrations.
              </span>
            </label>

            {actionError ? (
              <p role="alert" className="text-xs font-medium text-danger">
                {actionError}
              </p>
            ) : null}

            <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
              <Button
                ref={rollbackCancelRef}
                variant="secondary"
                onClick={() => setReviewRelease(null)}
                disabled={rollbackMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                disabled={!confirmEffectsAck || rollbackMutation.isPending}
                onClick={() => void handleConfirmRollback()}
              >
                {rollbackMutation.isPending ? 'Queueing rollback...' : 'Confirm rollback & switch'}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={Boolean(retireRelease)}
        title={retireRelease ? `Retire rollback eligibility for g${retireRelease.generation}?` : 'Retire eligibility'}
        description="Retiring marks this historical release ineligible for one-click rollback and releases any ECR recovery protection lock so you can review and clean up its image later."
        confirmLabel="Retire eligibility"
        isBusy={retireMutation.isPending}
        errorMessage={retireRelease ? actionError : null}
        onCancel={() => setRetireRelease(null)}
        onConfirm={() => void handleConfirmRetire()}
      />
    </Card>
  );
}
