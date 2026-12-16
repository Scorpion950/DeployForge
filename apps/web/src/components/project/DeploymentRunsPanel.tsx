import { Link } from 'react-router-dom';
import { formatDateTime } from '../../lib/format';
import { useDeploymentRunsQuery } from '../../lib/queries';
import { Alert, Badge, Button, Card } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';
import { RunStatusBadge } from './RunStatusBadge';

export function DeploymentRunsPanel({ projectId }: { projectId: string }) {
  const runsQuery = useDeploymentRunsQuery(projectId, true);
  const runs = runsQuery.data?.runs ?? [];

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-4">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-ink">
            4. Deployment runs &amp; preflight history
          </h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Persistent validation runs queued from immutable snapshots. Reopen any run to inspect
            live worker events or take action.
          </p>
        </div>
        <Button
          variant="secondary"
          className="px-3 py-1.5 text-xs"
          onClick={() => void runsQuery.refetch()}
          disabled={runsQuery.isFetching}
        >
          {runsQuery.isFetching ? 'Refreshing...' : 'Refresh'}
        </Button>
      </div>

      {runsQuery.isLoading ? (
        <p className="text-sm text-ink-muted">Loading deployment runs...</p>
      ) : runsQuery.isError ? (
        <Alert
          title="Could not load deployment runs"
          message={
            runsQuery.error instanceof Error
              ? runsQuery.error.message
              : 'Unable to load deployment run history.'
          }
          action={
            <Button variant="secondary" onClick={() => void runsQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : runs.length === 0 ? (
        <p className="text-sm text-ink-muted">
          No deployment runs queued yet. Queue any prepared snapshot above to start preflight
          validation.
        </p>
      ) : (
        <ul className="space-y-3">
          {runs.map((run) => (
            <li key={run.id}>
              <div className="rounded-token border border-border bg-surface p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <RunStatusBadge status={run.status} />
                    <Badge tone="neutral">{run.target}</Badge>
                    <span className="break-all font-mono text-xs font-semibold text-ink">
                      {run.repoFullName} @ {run.branch}
                    </span>
                  </div>
                  <span className="shrink-0 text-xs tabular-nums text-ink-muted">
                    {formatDateTime(run.createdAt)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-secondary">
                    <span>
                      Run:{' '}
                      <code className="font-mono text-ink tabular-nums">
                        {run.id.slice(0, 8)}
                      </code>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      SHA: <CopyShaButton sha={run.commitSha} />
                    </span>
                    <span>
                      Config:{' '}
                      <strong className="font-mono text-ink">
                        {run.configSnapshot.framework} v{run.configVersion}
                      </strong>
                    </span>
                    <span className="tabular-nums">
                      Attempt:{' '}
                      <strong className="text-ink">
                        {run.attemptNumber}/{run.maxAttempts}
                      </strong>
                    </span>
                    {run.retryOfRunId ? (
                      <span>
                        Retry of{' '}
                        <code className="font-mono text-ink">
                          {run.retryOfRunId.slice(0, 8)}
                        </code>
                      </span>
                    ) : null}
                  </div>

                  <Link
                    to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}`}
                    className="inline-flex items-center justify-center rounded-token border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted transition-colors"
                  >
                    View run
                  </Link>
                </div>

                {run.status === 'FAILED' && run.failureMessage ? (
                  <p className="break-words text-xs font-medium text-danger">
                    {run.failureCode ? `${run.failureCode}: ` : ''}
                    {run.failureMessage}
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
