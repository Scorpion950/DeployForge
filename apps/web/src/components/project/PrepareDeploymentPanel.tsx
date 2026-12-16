import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type {
  ApplicationConfigDto,
  DeployTarget,
  PreparedDeploymentDto,
  ProjectRepositoryDto,
  ProjectVariableDto,
} from '@deployforge/contracts';
import { ApiClientError } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import {
  usePrepareDeploymentMutation,
  usePreparedDeploymentsQuery,
  useQueueDeploymentMutation,
} from '../../lib/queries';
import { Alert, Badge, Button, Card } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';

interface PrepareDeploymentPanelProps {
  projectId: string;
  target: DeployTarget;
  repository: ProjectRepositoryDto | null | undefined;
  config: ApplicationConfigDto | null | undefined;
  variables: ProjectVariableDto[];
}

function createIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function PrepareDeploymentPanel({
  projectId,
  target,
  repository,
  config,
  variables,
}: PrepareDeploymentPanelProps) {
  const navigate = useNavigate();
  const deploymentsQuery = usePreparedDeploymentsQuery(projectId, true);
  const prepareMutation = usePrepareDeploymentMutation(projectId);
  const queueMutation = useQueueDeploymentMutation(projectId);

  const [pendingIdempotencyKey, setPendingIdempotencyKey] = useState<string>(() =>
    createIdempotencyKey('prep'),
  );
  const [queueKeysBySnapshot, setQueueKeysBySnapshot] = useState<Record<string, string>>({});
  const [queuingSnapshotId, setQueuingSnapshotId] = useState<string | null>(null);
  const [queueError, setQueueError] = useState<{
    snapshotId: string;
    message: string;
    activeRunId?: string;
  } | null>(null);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [preparedNotice, setPreparedNotice] = useState<PreparedDeploymentDto | null>(null);

  const canPrepare = Boolean(repository && config);

  async function handlePrepare() {
    setPrepareError(null);
    setPreparedNotice(null);
    try {
      const created = await prepareMutation.mutateAsync({
        target,
        idempotencyKey: pendingIdempotencyKey,
      });
      setPreparedNotice(created);
      setPendingIdempotencyKey(createIdempotencyKey('prep'));
    } catch (error) {
      setPrepareError(
        error instanceof Error
          ? error.message
          : 'Could not prepare deployment request.',
      );
    }
  }

  async function handleQueue(snapshotId: string) {
    setQueueError(null);
    const idempotencyKey =
      queueKeysBySnapshot[snapshotId] || createIdempotencyKey('queue');
    if (!queueKeysBySnapshot[snapshotId]) {
      setQueueKeysBySnapshot((prev) => ({ ...prev, [snapshotId]: idempotencyKey }));
    }

    setQueuingSnapshotId(snapshotId);
    try {
      const run = await queueMutation.mutateAsync({
        preparedDeploymentId: snapshotId,
        idempotencyKey,
      });
      setQueueKeysBySnapshot((prev) => ({
        ...prev,
        [snapshotId]: createIdempotencyKey('queue'),
      }));
      navigate(`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}`);
    } catch (error) {
      if (error instanceof ApiClientError) {
        const activeRunId =
          error.code === 'ACTIVE_DEPLOYMENT_RUN_EXISTS' &&
          typeof error.details?.activeRunId === 'string'
            ? error.details.activeRunId
            : undefined;
        setQueueError({
          snapshotId,
          message: error.message,
          activeRunId,
        });
        if (error.statusCode === 409) {
          setQueueKeysBySnapshot((prev) => ({
            ...prev,
            [snapshotId]: createIdempotencyKey('queue'),
          }));
        }
      } else {
        setQueueError({
          snapshotId,
          message: 'Could not queue deployment run. Please try again.',
        });
      }
    } finally {
      setQueuingSnapshotId(null);
    }
  }

  const deployments = deploymentsQuery.data?.deployments ?? [];

  return (
    <Card className="p-6 space-y-5">
      <div className="border-b border-border pb-4">
        <h2 className="text-lg font-semibold text-ink">
          3. Review &amp; prepare deployment request
        </h2>
        <p className="mt-0.5 text-sm text-ink-muted">
          Rechecks GitHub access, resolves the latest branch SHA, and records an immutable
          deployment snapshot ready to queue for preflight validation.
        </p>
      </div>

      {prepareError ? <Alert message={prepareError} /> : null}
      {preparedNotice ? (
        <Alert
          tone="success"
          title="Deployment request prepared"
          message={`Saved ${preparedNotice.target} snapshot for ${preparedNotice.repoFullName} (${preparedNotice.branch}) at ${preparedNotice.commitSha.slice(0, 7)}.`}
        />
      ) : null}

      <div className="rounded-token border border-border bg-surface-muted p-4 space-y-3">
        <div className="grid gap-3 text-sm sm:grid-cols-2">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Target environment
            </p>
            <p className="mt-0.5 font-semibold text-ink">{target}</p>
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Repository &amp; branch
            </p>
            <p className="mt-0.5 break-all font-mono text-xs text-ink">
              {repository
                ? `${repository.fullName} @ ${repository.selectedBranch}`
                : 'Not connected yet'}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Saved application config
            </p>
            <p className="mt-0.5 text-ink">
              {config
                ? `${config.framework} (v${config.version})`
                : `No ${target} configuration saved`}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
              Target variables
            </p>
            <p className="mt-0.5 text-ink tabular-nums">
              {variables.length} configured (
              {variables.filter((v) => v.isSecret).length} secret)
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          {!canPrepare ? (
            <p className="text-xs text-ink-muted">
              {!repository
                ? 'Connect a GitHub repository and branch above first.'
                : `Save ${target} application configuration above before preparing.`}
            </p>
          ) : (
            <p className="text-xs text-ink-muted">
              Prepared requests are immutable; later config edits create new versions.
            </p>
          )}

          <Button
            onClick={() => void handlePrepare()}
            disabled={!canPrepare || prepareMutation.isPending}
          >
            {prepareMutation.isPending ? 'Preparing...' : 'Prepare deployment'}
          </Button>
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-ink">Prepared requests</h3>
        {queueError ? (
          <Alert
            title="Could not queue deployment"
            message={queueError.message}
            action={
              queueError.activeRunId ? (
                <Link
                  to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(queueError.activeRunId)}`}
                  className="inline-flex items-center rounded-token border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted transition-colors"
                >
                  Open active run
                </Link>
              ) : undefined
            }
          />
        ) : null}

        {deploymentsQuery.isLoading ? (
          <p className="text-sm text-ink-muted">Loading prepared requests...</p>
        ) : deploymentsQuery.isError ? (
          <Alert
            title="Could not load prepared requests"
            message={
              deploymentsQuery.error instanceof Error
                ? deploymentsQuery.error.message
                : 'Unable to load prepared deployment history.'
            }
            action={
              <Button
                variant="secondary"
                onClick={() => void deploymentsQuery.refetch()}
              >
                Retry
              </Button>
            }
          />
        ) : deployments.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No deployment requests prepared for this project yet.
          </p>
        ) : (
          <ul className="space-y-3">
            {deployments.map((item) => {
              const isQueuingThis =
                queueMutation.isPending && queuingSnapshotId === item.id;

              return (
                <li key={item.id}>
                  <div className="rounded-token border border-border bg-surface p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Badge tone="success">Prepared</Badge>
                        <Badge tone="neutral">{item.target}</Badge>
                        <span className="break-all font-mono text-xs font-semibold text-ink">
                          {item.repoFullName} @ {item.branch}
                        </span>
                      </div>
                      <span className="shrink-0 text-xs tabular-nums text-ink-muted">
                        {formatDateTime(item.createdAt)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-secondary">
                        <span className="inline-flex items-center gap-1.5">
                          SHA: <CopyShaButton sha={item.commitSha} />
                        </span>
                        <span>
                          Config:{' '}
                          <strong className="font-mono text-ink">
                            {item.configSnapshot.framework} v{item.configVersion}
                          </strong>
                        </span>
                        <span>
                          Variables:{' '}
                          <strong className="tabular-nums text-ink">
                            {item.variableRefs.length}
                          </strong>
                          {item.variableRefs.length > 0
                            ? ` (${item.variableRefs
                                .map((v) => `${v.key}:v${v.version}`)
                                .join(', ')})`
                            : ''}
                        </span>
                      </div>

                      <Button
                        onClick={() => void handleQueue(item.id)}
                        disabled={queueMutation.isPending}
                      >
                        {isQueuingThis ? 'Queueing...' : 'Queue deployment'}
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
