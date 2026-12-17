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
  useDeployFromPreparedMutation,
  useLinkPendingAwsDeployMutation,
  usePrepareDeploymentMutation,
  usePreparedDeploymentsQuery,
  useProjectRuntimeQuery,
  useQueueDeploymentMutation,
} from '../../lib/queries';
import { Dialog } from '../ui/Dialog';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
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
  const deployMutation = useDeployFromPreparedMutation(projectId);
  const linkPendingMutation = useLinkPendingAwsDeployMutation(projectId);
  const awsRuntimeQuery = useProjectRuntimeQuery(projectId, target === 'AWS', 'AWS');

  const [pendingIdempotencyKey, setPendingIdempotencyKey] = useState<string>(() =>
    createIdempotencyKey('prep'),
  );
  const [queueKeysBySnapshot, setQueueKeysBySnapshot] = useState<Record<string, string>>({});
  const [deployKeysBySnapshot, setDeployKeysBySnapshot] = useState<Record<string, string>>({});
  const [reviewSnapshot, setReviewSnapshot] = useState<PreparedDeploymentDto | null>(null);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [canLinkPendingDeploy, setCanLinkPendingDeploy] = useState(false);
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

  async function handleConfirmDeploy(snapshot: PreparedDeploymentDto) {
    if (deployMutation.isPending) return;
    setDeployError(null);
    setCanLinkPendingDeploy(false);
    const idempotencyKey =
      deployKeysBySnapshot[snapshot.id] || createIdempotencyKey('deploy');
    if (!deployKeysBySnapshot[snapshot.id]) {
      setDeployKeysBySnapshot((prev) => ({ ...prev, [snapshot.id]: idempotencyKey }));
    }

    try {
      const res = await deployMutation.mutateAsync({
        preparedDeploymentId: snapshot.id,
        idempotencyKey,
      });
      setDeployKeysBySnapshot((prev) => ({
        ...prev,
        [snapshot.id]: createIdempotencyKey('deploy'),
      }));
      setReviewSnapshot(null);
      navigate(`/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(res.run.id)}`);
    } catch (error) {
      if (error instanceof ApiClientError && error.statusCode === 409) {
        setDeployKeysBySnapshot((prev) => ({
          ...prev,
          [snapshot.id]: createIdempotencyKey('deploy'),
        }));
        if (error.details?.canLinkPendingDeploy === true) {
          setCanLinkPendingDeploy(true);
        }
      }
      setDeployError(
        error instanceof ApiClientError || error instanceof Error
          ? error.message
          : 'Could not start deployment.',
      );
    }
  }

  async function handleLinkPendingAws(snapshot: PreparedDeploymentDto) {
    setDeployError(null);
    try {
      await linkPendingMutation.mutateAsync({
        preparedDeploymentId: snapshot.id,
        idempotencyKey: createIdempotencyKey('link-aws'),
      });
      setReviewSnapshot(null);
      setCanLinkPendingDeploy(false);
      navigate(`/projects/${encodeURIComponent(projectId)}?tab=infrastructure`);
    } catch (error) {
      setDeployError(
        error instanceof Error
          ? error.message
          : 'Unable to link deployment to pending AWS provisioning.',
      );
    }
  }

  const deployments = deploymentsQuery.data?.deployments ?? [];

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-ink">
            Review &amp; prepare deployment request
          </h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Freeze the current branch SHA, configuration, and variable versions into an immutable
            snapshot before building an image or deploying locally.
          </p>
        </div>

        <Button
          className="shrink-0 self-start"
          onClick={() => void handlePrepare()}
          disabled={!canPrepare || prepareMutation.isPending}
        >
          {prepareMutation.isPending ? 'Preparing...' : 'Prepare deployment'}
        </Button>
      </div>

      {prepareError ? <Alert message={prepareError} /> : null}
      {preparedNotice ? (
        <Alert
          tone="success"
          title="Deployment request prepared"
          message={`Saved ${preparedNotice.target} snapshot for ${preparedNotice.repoFullName} (${preparedNotice.branch}) at ${preparedNotice.commitSha.slice(0, 7)}.`}
        />
      ) : null}

      <dl className="grid gap-4 border-b border-border pb-5 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0">
          <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
            Target environment
          </dt>
          <dd className="mt-1 font-semibold text-ink">{target}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
            Repository &amp; branch
          </dt>
          <dd className="mt-1 break-all font-mono text-xs text-ink">
            {repository
              ? `${repository.fullName} @ ${repository.selectedBranch}`
              : 'Not connected yet'}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
            Saved application config
          </dt>
          <dd className="mt-1 text-ink">
            {config
              ? `${config.framework} (v${config.version})`
              : `No ${target} configuration saved`}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
            Target variables
          </dt>
          <dd className="mt-1 text-ink tabular-nums">
            {variables.length} configured (
            {variables.filter((v) => v.isSecret).length} secret)
          </dd>
        </div>
      </dl>

      {!canPrepare ? (
        <p className="text-xs text-ink-muted">
          {!repository
            ? 'Connect a GitHub repository and branch in Repository first.'
            : `Save ${target} application configuration in Configuration before preparing.`}
        </p>
      ) : null}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">Prepared requests</h3>
          <span className="text-xs text-ink-muted">
            Build image stops at Image ready · Deploy builds and launches locally
          </span>
        </div>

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
          <div className="space-y-2" role="status" aria-label="Loading prepared requests">
            <Skeleton className="h-20 w-full" />
          </div>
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
          <ul className="divide-y divide-border rounded-token border border-border bg-bg-secondary">
            {deployments.map((item) => {
              const isQueuingThis =
                queueMutation.isPending && queuingSnapshotId === item.id;

              return (
                <li key={item.id} className="p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge tone="success">Prepared</Badge>
                      <Badge tone="neutral">{item.target}</Badge>
                      <span className="break-all font-mono text-xs font-semibold text-ink">
                        {item.repoFullName} @ {item.branch}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-ink-muted">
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

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        className="px-3 py-1.5 text-xs"
                        onClick={() => void handleQueue(item.id)}
                        disabled={queueMutation.isPending || deployMutation.isPending}
                      >
                        {isQueuingThis ? 'Queueing...' : 'Build image'}
                      </Button>
                      <Button
                        className="px-3 py-1.5 text-xs"
                        onClick={() => {
                          setDeployError(null);
                          setCanLinkPendingDeploy(false);
                          setReviewSnapshot(item);
                        }}
                        disabled={queueMutation.isPending || deployMutation.isPending}
                        title={
                          item.target === 'AWS'
                            ? 'Review pinned commit, AWS host readiness, and deploy to EC2'
                            : 'Review and deploy locally'
                        }
                      >
                        {item.target === 'AWS' ? 'Deploy to AWS' : 'Deploy'}
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Accessible Deployment Review Modal */}
      <Dialog
        open={Boolean(reviewSnapshot)}
        title={
          reviewSnapshot?.target === 'AWS'
            ? 'Review AWS EC2 deployment'
            : 'Review local deployment'
        }
        description={
          reviewSnapshot?.target === 'AWS'
            ? 'Confirm immutable commit, AWS environment destination, security group ingress, and cost impact before publishing to ECR and running via Systems Manager.'
            : 'Confirm immutable revision parameters before building in Jenkins and starting an isolated local container.'
        }
        onClose={() => setReviewSnapshot(null)}
        closeDisabled={deployMutation.isPending || linkPendingMutation.isPending}
        maxWidthClassName="max-w-xl"
        headerRight={
          reviewSnapshot ? <Badge tone="accent">{reviewSnapshot.target}</Badge> : null
        }
      >
        {reviewSnapshot ? (
          <div className="space-y-4">
            {deployError ? (
              <Alert
                title="Could not start deployment"
                message={deployError}
                action={
                  canLinkPendingDeploy && reviewSnapshot.target === 'AWS' ? (
                    <Button
                      variant="secondary"
                      className="text-xs"
                      disabled={linkPendingMutation.isPending}
                      onClick={() => void handleLinkPendingAws(reviewSnapshot)}
                    >
                      {linkPendingMutation.isPending
                        ? 'Linking...'
                        : 'Link & resume after infra approval'}
                    </Button>
                  ) : undefined
                }
              />
            ) : null}

            <dl className="grid gap-3 rounded-token border border-border bg-bg-secondary p-4 text-xs sm:grid-cols-2">
              <div className="min-w-0 sm:col-span-2">
                <dt className="uppercase tracking-wide text-ink-muted">Repository &amp; branch</dt>
                <dd className="mt-1 font-mono text-ink break-all">
                  {reviewSnapshot.repoFullName} @ {reviewSnapshot.branch}
                </dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="uppercase tracking-wide text-ink-muted">Pinned commit SHA</dt>
                <dd className="mt-1 flex items-center gap-2">
                  <CopyShaButton sha={reviewSnapshot.commitSha} />
                </dd>
              </div>
              <div>
                <dt className="uppercase tracking-wide text-ink-muted">Framework</dt>
                <dd className="mt-1 font-mono text-ink">
                  {reviewSnapshot.configSnapshot.framework} (v{reviewSnapshot.configVersion})
                </dd>
              </div>
              <div>
                <dt className="uppercase tracking-wide text-ink-muted">App root</dt>
                <dd className="mt-1 font-mono text-ink">
                  {reviewSnapshot.configSnapshot.repoRoot}
                </dd>
              </div>
              <div>
                <dt className="uppercase tracking-wide text-ink-muted">Internal port</dt>
                <dd className="mt-1 font-mono text-ink">
                  {reviewSnapshot.configSnapshot.framework === 'REACT_VITE'
                    ? '8080 (static nginx)'
                    : reviewSnapshot.configSnapshot.containerPort ?? 3000}
                </dd>
              </div>
              <div>
                <dt className="uppercase tracking-wide text-ink-muted">Health-check path</dt>
                <dd className="mt-1 font-mono text-ink">
                  {reviewSnapshot.configSnapshot.framework === 'REACT_VITE'
                    ? '/'
                    : reviewSnapshot.configSnapshot.healthCheckPath ?? '/'}
                </dd>
              </div>
              {reviewSnapshot.target === 'AWS' ? (
                <>
                  <div>
                    <dt className="uppercase tracking-wide text-ink-muted">AWS destination</dt>
                    <dd className="mt-1 font-mono text-ink">
                      {awsRuntimeQuery.data?.infraEnvironment?.verifiedRegion ?? 'ap-south-1'} ·{' '}
                      {awsRuntimeQuery.data?.infraEnvironment?.observedResources?.instanceId ??
                        awsRuntimeQuery.data?.infraEnvironment?.status ??
                        'Unconfigured'}
                    </dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wide text-ink-muted">Instance &amp; ingress</dt>
                    <dd className="mt-1 font-mono text-ink">
                      {awsRuntimeQuery.data?.infraEnvironment?.desiredConfig?.instanceType ?? 't3.micro'} ·{' '}
                      {awsRuntimeQuery.data?.infraEnvironment?.observedResources?.appIngressCidr ??
                        'Closed ingress'}
                    </dd>
                  </div>
                </>
              ) : null}
              <div className="sm:col-span-2">
                <dt className="uppercase tracking-wide text-ink-muted">
                  Variable keys ({reviewSnapshot.variableRefs.length})
                </dt>
                <dd className="mt-1 font-mono text-ink-secondary">
                  {reviewSnapshot.variableRefs.length === 0
                    ? 'None configured'
                    : reviewSnapshot.variableRefs
                        .map((v) => `${v.key}${v.isSecret ? ' (secret)' : ''}`)
                        .join(', ')}
                </dd>
              </div>
            </dl>

            {reviewSnapshot.configSnapshot.framework === 'REACT_VITE' ? (
              <p className="text-xs text-ink-muted">
                Static React/Vite builds bake only public <code className="font-mono">VITE_*</code>{' '}
                variables into assets during build; secret runtime variables are not injected into
                static containers.
              </p>
            ) : reviewSnapshot.target === 'AWS' ? (
              <p className="text-xs text-ink-muted">
                Authorized AWS variables are written transiently to project-scoped SSM Parameter
                Store SecureString during release startup, removed after injection, and kept out of
                images and logs. EC2 &amp; public IPv4 hourly AWS charges apply while compute runs.
              </p>
            ) : (
              <p className="text-xs text-ink-muted">
                Authorized LOCAL variables are injected ephemerally only when launching the runtime
                container — never baked into image layers or logs.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
              <Button
                variant="secondary"
                disabled={deployMutation.isPending || linkPendingMutation.isPending}
                onClick={() => setReviewSnapshot(null)}
              >
                Cancel
              </Button>
              {reviewSnapshot.target === 'AWS' &&
              awsRuntimeQuery.data?.infraEnvironment &&
              awsRuntimeQuery.data.infraEnvironment.status !== 'READY' ? (
                <Button
                  variant="secondary"
                  disabled={linkPendingMutation.isPending}
                  onClick={() => void handleLinkPendingAws(reviewSnapshot)}
                >
                  {linkPendingMutation.isPending
                    ? 'Linking...'
                    : 'Link to pending infra'}
                </Button>
              ) : null}
              <Button
                disabled={deployMutation.isPending || linkPendingMutation.isPending}
                onClick={() => void handleConfirmDeploy(reviewSnapshot)}
              >
                {deployMutation.isPending
                  ? 'Starting deploy...'
                  : reviewSnapshot.target === 'AWS'
                    ? 'Confirm & Deploy to AWS'
                    : 'Confirm & Deploy'}
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </Card>
  );
}
