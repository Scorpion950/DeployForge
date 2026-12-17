import { Link } from 'react-router-dom';
import { formatDateTime, formatDurationMs } from '../../lib/format';
import {
  useDeploymentRunsQuery,
  useProjectBuildStatusQuery,
} from '../../lib/queries';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';
import { RunStatusBadge } from './RunStatusBadge';

function computeRunDurationMs(run: {
  startedAt: string | null;
  buildStartedAt: string | null;
  finishedAt: string | null;
}): number | null {
  const startIso = run.startedAt ?? run.buildStartedAt;
  if (!startIso || !run.finishedAt) {
    return null;
  }
  const diff = new Date(run.finishedAt).getTime() - new Date(startIso).getTime();
  return diff >= 0 ? diff : null;
}

export function DeploymentRunsPanel({ projectId }: { projectId: string }) {
  const runsQuery = useDeploymentRunsQuery(projectId, true);
  const buildStatusQuery = useProjectBuildStatusQuery(projectId, true);
  const runs = runsQuery.data?.runs ?? [];
  const buildStatus = buildStatusQuery.data;

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-4">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-ink">
            Deployment &amp; build history
          </h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Persistent preflight and Jenkins build runs. Open any run to watch live logs, inspect
            vulnerability scans, or deploy verified artifacts.
          </p>
        </div>
        <Button
          variant="secondary"
          className="px-3 py-1.5 text-xs"
          onClick={() => {
            void runsQuery.refetch();
            void buildStatusQuery.refetch();
          }}
          disabled={runsQuery.isFetching}
        >
          {runsQuery.isFetching ? 'Refreshing...' : 'Refresh'}
        </Button>
      </div>

      {buildStatus ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
          <Badge tone={buildStatus.jenkinsAvailable ? 'success' : 'warning'}>
            {buildStatus.jenkinsAvailable ? 'Jenkins connected' : 'Jenkins unavailable'}
          </Badge>
          <Badge tone={buildStatus.registryAvailable ? 'success' : 'neutral'}>
            {buildStatus.registryAvailable ? 'Registry ready' : 'Registry unavailable'}
          </Badge>
          {buildStatus.executionAuthorizedForRepo !== undefined ? (
            <Badge tone={buildStatus.executionAuthorizedForRepo ? 'success' : 'danger'}>
              {buildStatus.executionAuthorizedForRepo
                ? 'Repo execution authorized'
                : 'Repo execution not authorized'}
            </Badge>
          ) : null}
          {!buildStatus.jenkinsAvailable ? (
            <span className="text-ink-muted">{buildStatus.jenkinsMessage}</span>
          ) : buildStatus.executionAuthorizedForRepo === false &&
            buildStatus.executionPolicyReason ? (
            <span className="text-danger">{buildStatus.executionPolicyReason}</span>
          ) : null}
        </div>
      ) : null}

      {runsQuery.isLoading ? (
        <div className="space-y-3" aria-label="Loading deployment history" role="status">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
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
          No deployment runs queued yet. Queue any prepared snapshot above to validate and build an
          immutable OCI image.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-token border border-border bg-bg-secondary">
          {runs.map((run) => {
            const durationMs = computeRunDurationMs(run);
            return (
              <li key={run.id} className="p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <RunStatusBadge status={run.status} />
                    <Badge tone="neutral">{run.target}</Badge>
                    <span className="break-all font-mono text-xs font-semibold text-ink">
                      {run.repoFullName} @ {run.branch}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-ink-muted">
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
                    {run.jenkinsBuildNumber ? (
                      <span className="tabular-nums">
                        Build <strong className="font-mono text-ink">#{run.jenkinsBuildNumber}</strong>
                      </span>
                    ) : null}
                    {durationMs !== null ? (
                      <span className="tabular-nums">
                        Duration: <strong className="text-ink">{formatDurationMs(durationMs)}</strong>
                      </span>
                    ) : null}
                    {run.latestArtifact ? (
                      <span className="font-mono text-ink">
                        {run.latestArtifact.imageDigest.slice(0, 19)}
                      </span>
                    ) : null}
                    {run.latestScan ? (
                      <span className="tabular-nums">
                        Scan:{' '}
                        <strong
                          className={
                            run.latestScan.policyOutcome === 'PASSED'
                              ? 'text-success'
                              : 'text-danger'
                          }
                        >
                          {run.latestScan.policyOutcome === 'PASSED'
                            ? `Passed (C:${run.latestScan.criticalCount} H:${run.latestScan.highCount})`
                            : run.latestScan.policyOutcome}
                        </strong>
                      </span>
                    ) : null}
                  </div>

                  <Link
                    to={`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}`}
                    className="df-pressable inline-flex items-center justify-center rounded-token border border-border bg-surface-muted px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong hover:bg-surface-elevated"
                  >
                    {run.status === 'READY_FOR_BUILD' ? 'Review & build image' : 'View build'}
                  </Link>
                </div>

                {(run.status === 'FAILED' || run.status === 'TIMED_OUT') &&
                run.failureMessage ? (
                  <p className="break-words text-xs font-medium text-danger">
                    {run.failureCode ? `${run.failureCode}: ` : ''}
                    {run.failureMessage}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
