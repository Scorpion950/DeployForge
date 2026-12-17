import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { type DeployTarget, UpdateProjectSchema } from '@deployforge/contracts';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { PageHeader } from '../components/PageHeader';
import {
  AppConfigPanel,
  type AppConfigFormDraft,
  type VariableFormDraft,
} from '../components/project/AppConfigPanel';
import { DeploymentRunsPanel } from '../components/project/DeploymentRunsPanel';
import { GitHubConnectionPanel } from '../components/project/GitHubConnectionPanel';
import { InfrastructurePanel } from '../components/project/InfrastructurePanel';
import { LocalRuntimePanel } from '../components/project/LocalRuntimePanel';
import { MonitoringPanel } from '../components/project/MonitoringPanel';
import { AwsRuntimePanel } from '../components/project/AwsRuntimePanel';
import { PrepareDeploymentPanel } from '../components/project/PrepareDeploymentPanel';
import { PushAutomationPanel } from '../components/project/PushAutomationPanel';
import { ReleaseHistoryPanel } from '../components/project/ReleaseHistoryPanel';
import {
  InfraEnvironmentStatusBadge,
  RunStatusBadge,
  RuntimeStateBadge,
} from '../components/project/RunStatusBadge';
import { ExternalLinkIcon } from '../components/ui/Icons';
import {
  Alert,
  Badge,
  Button,
  Card,
  InputField,
  Skeleton,
  TextareaField,
} from '../components/ui/Primitives';
import { TabBar } from '../components/ui/Tabs';
import { useToast } from '../components/ui/Toast';
import { ApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  useDeleteProjectMutation,
  useDeploymentRunsQuery,
  useGitHubStatusQuery,
  useProjectConfigQuery,
  useProjectInfraQuery,
  useProjectQuery,
  useProjectRepositoryQuery,
  useProjectRuntimeQuery,
  useSessionQuery,
  useUpdateProjectMutation,
} from '../lib/queries';

type ProjectTabId =
  | 'overview'
  | 'repository'
  | 'configuration'
  | 'environment'
  | 'builds'
  | 'monitoring'
  | 'infrastructure'
  | 'settings';

const PROJECT_TABS: ReadonlyArray<{ id: ProjectTabId; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'repository', label: 'Repository' },
  { id: 'configuration', label: 'Configuration' },
  { id: 'environment', label: 'Environment' },
  { id: 'builds', label: 'Builds' },
  { id: 'monitoring', label: 'Monitoring' },
  { id: 'infrastructure', label: 'Infrastructure' },
  { id: 'settings', label: 'Settings' },
];

function parseTabParam(raw: string | null): ProjectTabId {
  if (raw && PROJECT_TABS.some((t) => t.id === raw)) {
    return raw as ProjectTabId;
  }
  return 'overview';
}

export function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { pushToast } = useToast();

  const sessionQuery = useSessionQuery();
  const isAuthenticated = Boolean(sessionQuery.data);
  const updateMutation = useUpdateProjectMutation(id || '');
  const deleteMutation = useDeleteProjectMutation(id || '');
  const isProjectActive = isAuthenticated && !deleteMutation.isSuccess;
  const projectQuery = useProjectQuery(id, isProjectActive);
  const githubStatusQuery = useGitHubStatusQuery(isAuthenticated);
  const repoQuery = useProjectRepositoryQuery(id || '', isProjectActive && Boolean(projectQuery.data));

  const [target, setTarget] = useState<DeployTarget>('LOCAL');
  const configQuery = useProjectConfigQuery(
    id || '',
    target,
    isProjectActive && Boolean(projectQuery.data),
  );
  const runsQuery = useDeploymentRunsQuery(
    id || '',
    isProjectActive && Boolean(projectQuery.data),
  );
  const runtimeQuery = useProjectRuntimeQuery(
    id || '',
    isProjectActive && Boolean(projectQuery.data),
  );
  const infraQuery = useProjectInfraQuery(
    id || '',
    isProjectActive && Boolean(projectQuery.data),
  );

  // Preserve unsaved configuration and variable form drafts across tab changes
  const [configDraftsByTarget, setConfigDraftsByTarget] = useState<
    Partial<Record<DeployTarget, AppConfigFormDraft>>
  >({});
  const [varDraftsByTarget, setVarDraftsByTarget] = useState<
    Partial<Record<DeployTarget, VariableFormDraft>>
  >({});

  const activeTab = parseTabParam(searchParams.get('tab'));
  function selectTab(nextTab: ProjectTabId) {
    const next = new URLSearchParams(searchParams);
    if (nextTab === 'overview') {
      next.delete('tab');
    } else {
      next.set('tab', nextTab);
    }
    setSearchParams(next, { replace: true });
  }

  const [isEditing, setIsEditing] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [callbackBanner, setCallbackBanner] = useState<string | null>(null);

  useEffect(() => {
    setConfigDraftsByTarget({});
    setVarDraftsByTarget({});
    setIsEditing(false);
    setSaveSuccess(null);
    setFormError(null);
  }, [id]);

  useEffect(() => {
    const githubParam = searchParams.get('github');
    if (githubParam === 'connected') {
      setCallbackBanner('GitHub account connected. Select a repository and branch below.');
      const next = new URLSearchParams(searchParams);
      next.delete('github');
      next.set('tab', 'repository');
      setSearchParams(next, { replace: true });
    } else if (githubParam === 'denied') {
      setCallbackBanner('GitHub authorization was canceled before completion.');
      const next = new URLSearchParams(searchParams);
      next.delete('github');
      next.set('tab', 'repository');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    if (projectQuery.data && !isEditing) {
      setName(projectQuery.data.name);
      setDescription(projectQuery.data.description);
    }
  }, [projectQuery.data, isEditing]);

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);
    setSaveSuccess(null);

    const parsed = UpdateProjectSchema.safeParse({ name, description });
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    try {
      await updateMutation.mutateAsync(parsed.data);
      setIsEditing(false);
      setSaveSuccess('Project changes saved.');
      pushToast({ tone: 'success', message: 'Project changes saved' });
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.message);
        if (error.errors) {
          const serverErrors: Record<string, string> = {};
          for (const item of error.errors) {
            if (!serverErrors[item.field]) {
              serverErrors[item.field] = item.message;
            }
          }
          setFieldErrors(serverErrors);
        }
      } else {
        setFormError('Unable to save changes. Please try again.');
      }
    }
  }

  async function handleDelete() {
    setDeleteError(null);
    try {
      await deleteMutation.mutateAsync();
      setConfirmDeleteOpen(false);
      pushToast({ tone: 'info', message: 'Project deleted' });
      navigate('/workspace', { replace: true });
    } catch (error) {
      setDeleteError(
        error instanceof Error ? error.message : 'Unable to delete project.',
      );
    }
  }

  if (projectQuery.isLoading) {
    return (
      <div className="min-w-0">
        <PageHeader
          title="Loading project..."
          breadcrumbs={[{ label: 'Projects', to: '/workspace' }, { label: 'Project' }]}
        />
        <div
          aria-label="Loading project details"
          role="status"
          className="px-6 py-6 sm:px-8 lg:px-10 space-y-4"
        >
          <Skeleton className="h-32 w-full rounded-token-lg" />
          <div className="grid gap-4 md:grid-cols-3">
            <Skeleton className="h-36 w-full rounded-token-lg" />
            <Skeleton className="h-36 w-full rounded-token-lg" />
            <Skeleton className="h-36 w-full rounded-token-lg" />
          </div>
        </div>
      </div>
    );
  }

  if (projectQuery.isError) {
    const isNotFound =
      projectQuery.error instanceof ApiClientError &&
      projectQuery.error.statusCode === 404;

    return (
      <div className="min-w-0">
        <PageHeader
          title={isNotFound ? 'Project not found' : 'Could not load project'}
          breadcrumbs={[{ label: 'Projects', to: '/workspace' }, { label: 'Unavailable' }]}
        />
        <div className="px-6 py-6 sm:px-8 lg:px-10">
          <Alert
            title={isNotFound ? 'Project not found' : 'Could not load project'}
            message={
              isNotFound
                ? 'This project does not exist or is not accessible with your account.'
                : projectQuery.error instanceof Error
                  ? projectQuery.error.message
                  : 'Unable to load project details.'
            }
            action={
              isNotFound ? (
                <Link
                  to="/workspace"
                  className="df-pressable inline-flex items-center rounded-token border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted"
                >
                  Back to projects
                </Link>
              ) : (
                <Button variant="secondary" onClick={() => void projectQuery.refetch()}>
                  Retry
                </Button>
              )
            }
          />
        </div>
      </div>
    );
  }

  const project = projectQuery.data;
  if (!project) {
    return null;
  }

  const hasRepo = Boolean(repoQuery.data);
  const hasConfig = Boolean(configQuery.data?.config);
  const latestRun = runsQuery.data?.runs?.[0] ?? null;
  const runtime = runtimeQuery.data?.runtime ?? null;
  const infraDetail = infraQuery.data ?? null;
  const isRunning = runtime?.observedState === 'RUNNING' && Boolean(runtime.applicationUrl);

  const nextStepLabel = !githubStatusQuery.data?.configured
    ? 'Configure GitHub App on server or edit project'
    : !githubStatusQuery.data.userConnected
      ? 'Next: Connect GitHub'
      : !hasRepo
        ? 'Next: Select repository and branch'
        : !hasConfig
          ? `Next: Save ${target} configuration`
          : isRunning
            ? 'Live locally'
            : 'Ready: Build or deploy';

  const headerPrimaryAction =
    activeTab === 'builds'
      ? null
      : isRunning && runtime
        ? (
          <a
            href={runtime.applicationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="df-pressable inline-flex h-9 items-center justify-center gap-1.5 rounded-token bg-accent px-3.5 text-xs font-semibold text-[var(--df-accent-ink)] shadow-sm hover:bg-accent-hover"
          >
            <span>Open app</span>
            <ExternalLinkIcon className="h-3.5 w-3.5" />
          </a>
        )
        : !hasRepo
          ? (
            <Button className="h-9 text-xs" onClick={() => selectTab('repository')}>
              Connect repository
            </Button>
          )
          : !hasConfig
            ? (
              <Button className="h-9 text-xs" onClick={() => selectTab('configuration')}>
                Configure app
              </Button>
            )
            : (
              <Button className="h-9 text-xs" onClick={() => selectTab('builds')}>
                Builds &amp; runtime
              </Button>
            );

  return (
    <div className="min-w-0">
      <PageHeader
        title={project.name}
        breadcrumbs={[
          { label: 'Projects', to: '/workspace' },
          { label: project.name },
        ]}
        badge={
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-border bg-surface-muted px-2 py-0.5 font-mono text-[11px] text-ink-muted">
              {project.slug}
            </span>
            <Badge tone={hasRepo && hasConfig ? 'success' : 'accent'}>
              {nextStepLabel}
            </Badge>
          </div>
        }
        actions={headerPrimaryAction}
      >
        <TabBar
          tabs={PROJECT_TABS}
          value={activeTab}
          onChange={selectTab}
          ariaLabel="Project sections"
          idPrefix="project-tab"
          panelIdPrefix="project-tabpanel"
        />
      </PageHeader>

      <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-6">
        {saveSuccess ? <Alert tone="success" message={saveSuccess} /> : null}

        {activeTab === 'overview' ? (
          <div
            key="overview"
            id="project-tabpanel-overview"
            role="tabpanel"
            aria-labelledby="project-tab-overview"
            className="df-tab-panel-enter space-y-6"
          >
            <Card className="p-6 space-y-5">
              <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-ink">Project summary</h2>
                  <p className="max-w-3xl whitespace-pre-wrap text-sm leading-relaxed text-ink-secondary">
                    {project.description || 'No description provided.'}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  className="shrink-0 self-start text-xs"
                  onClick={() => selectTab('settings')}
                >
                  Project settings
                </Button>
              </div>

              <dl className="grid gap-4 text-sm sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Project ID
                  </dt>
                  <dd className="mt-1 truncate font-mono text-xs text-ink-secondary">
                    {project.id}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Last updated
                  </dt>
                  <dd className="mt-1 font-mono text-xs tabular-nums text-ink-secondary">
                    {formatDateTime(project.updatedAt)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Created
                  </dt>
                  <dd className="mt-1 font-mono text-xs tabular-nums text-ink-secondary">
                    {formatDateTime(project.createdAt)}
                  </dd>
                </div>
              </dl>
            </Card>

            <div className="grid gap-4 md:grid-cols-3">
              <Card className="p-5 flex flex-col justify-between gap-4">
                <div className="space-y-1.5">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Repository
                  </p>
                  <p className="text-sm font-medium text-ink truncate">
                    {repoQuery.data ? repoQuery.data.fullName : 'No repository linked'}
                  </p>
                  <p className="font-mono text-xs text-ink-muted">
                    {repoQuery.data
                      ? `Branch: ${repoQuery.data.selectedBranch}`
                      : 'Select repository and branch'}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  className="w-full text-xs"
                  onClick={() => selectTab('repository')}
                >
                  {repoQuery.data ? 'Manage repository' : 'Connect repository'}
                </Button>
              </Card>

              <Card className="p-5 flex flex-col justify-between gap-4">
                <div className="space-y-1.5">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Configuration ({target})
                  </p>
                  <p className="text-sm font-medium text-ink">
                    {configQuery.data?.config
                      ? configQuery.data.config.framework
                      : 'Not configured'}
                  </p>
                  <p className="font-mono text-xs text-ink-muted">
                    {configQuery.data?.config
                      ? `v${configQuery.data.config.version} · root ${configQuery.data.config.repoRoot}`
                      : 'Set build & port settings'}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  className="w-full text-xs"
                  onClick={() => selectTab('configuration')}
                >
                  Configure application
                </Button>
              </Card>

              <Card className="p-5 flex flex-col justify-between gap-4">
                <div className="space-y-1.5">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    Local app &amp; latest build
                  </p>
                  {runtime ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone="neutral">Local</Badge>
                        <RuntimeStateBadge state={runtime.observedState} />
                      </div>
                      <p className="font-mono text-xs text-ink-muted truncate">
                        {runtime.applicationUrl}
                      </p>
                    </>
                  ) : latestRun ? (
                    <>
                      <div className="flex items-center gap-2">
                        <RunStatusBadge status={latestRun.status} />
                        {latestRun.jenkinsBuildNumber ? (
                          <span className="font-mono text-xs tabular-nums text-ink-secondary">
                            #{latestRun.jenkinsBuildNumber}
                          </span>
                        ) : null}
                      </div>
                      <p className="font-mono text-xs tabular-nums text-ink-muted">
                        {latestRun.commitSha.slice(0, 7)} · {formatDateTime(latestRun.createdAt)}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-sm font-medium text-ink">No builds yet</p>
                      <p className="font-mono text-xs text-ink-muted">
                        Prepare a revision snapshot to start
                      </p>
                    </>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {isRunning && runtime ? (
                    <a
                      href={runtime.applicationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="df-pressable inline-flex flex-1 items-center justify-center gap-1 rounded-token bg-accent px-3 py-1.5 text-xs font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                    >
                      <span>Open app</span>
                      <ExternalLinkIcon className="h-3.5 w-3.5" />
                    </a>
                  ) : latestRun ? (
                    <Link
                      to={`/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(latestRun.id)}`}
                      className="df-pressable inline-flex flex-1 items-center justify-center rounded-token bg-accent px-3 py-1.5 text-xs font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                    >
                      Inspect latest
                    </Link>
                  ) : null}
                  <Button
                    variant={latestRun || isRunning ? 'secondary' : 'primary'}
                    className={latestRun || isRunning ? 'text-xs' : 'w-full text-xs'}
                    onClick={() => selectTab('builds')}
                  >
                    Open builds
                  </Button>
                </div>
              </Card>
            </div>

            <Card className="p-5 flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                    AWS Infrastructure (Mumbai ap-south-1)
                  </p>
                  {infraDetail?.environment ? (
                    <InfraEnvironmentStatusBadge status={infraDetail.environment.status} />
                  ) : (
                    <Badge tone="neutral">
                      {infraDetail?.capability.awsEnabled ? 'Not configured' : 'Disabled by default'}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-ink-secondary">
                  {infraDetail?.environment?.observedResources?.instanceId
                    ? `Verified EC2 ${infraDetail.environment.observedResources.instanceId} (${infraDetail.environment.observedResources.instanceType || 'instance'}) · SSM ${infraDetail.environment.observedResources.ssmPingStatus || 'Pending'}`
                    : infraDetail?.capability.awsEnabled
                      ? 'Configure a scoped Mumbai demo stack, inspect Terraform plan & costs, and request operator approval.'
                      : 'Local Mode runs without AWS. Configure opt-in AWS credentials and S3 backend to review Terraform plans.'}
                </p>
              </div>
              <Button
                variant="secondary"
                className="shrink-0 text-xs"
                onClick={() => {
                  setTarget('AWS');
                  selectTab('infrastructure');
                }}
              >
                Open infrastructure
              </Button>
            </Card>
          </div>
        ) : null}

        {activeTab === 'repository' ? (
          <div
            key="repository"
            id="project-tabpanel-repository"
            role="tabpanel"
            aria-labelledby="project-tab-repository"
            className="df-tab-panel-enter space-y-6"
          >
            <GitHubConnectionPanel
              projectId={project.id}
              githubStatus={githubStatusQuery.data}
              statusLoading={githubStatusQuery.isLoading}
              statusError={githubStatusQuery.isError ? githubStatusQuery.error : null}
              onRetryStatus={() => void githubStatusQuery.refetch()}
              repository={repoQuery.data}
              repoLoading={repoQuery.isLoading}
              callbackBanner={callbackBanner}
            />

            <PushAutomationPanel
              projectId={project.id}
              repository={repoQuery.data}
            />
          </div>
        ) : null}

        {activeTab === 'configuration' ? (
          <div
            key="configuration"
            id="project-tabpanel-configuration"
            role="tabpanel"
            aria-labelledby="project-tab-configuration"
            className="df-tab-panel-enter"
          >
            <AppConfigPanel
              projectId={project.id}
              target={target}
              onTargetChange={setTarget}
              section="config"
              configDraft={configDraftsByTarget[target]}
              onConfigDraftChange={(t, draft) =>
                setConfigDraftsByTarget((prev) => ({ ...prev, [t]: draft }))
              }
              varDraft={varDraftsByTarget[target]}
              onVarDraftChange={(t, draft) =>
                setVarDraftsByTarget((prev) => ({ ...prev, [t]: draft }))
              }
            />
          </div>
        ) : null}

        {activeTab === 'environment' ? (
          <div
            key="environment"
            id="project-tabpanel-environment"
            role="tabpanel"
            aria-labelledby="project-tab-environment"
            className="df-tab-panel-enter"
          >
            <AppConfigPanel
              projectId={project.id}
              target={target}
              onTargetChange={setTarget}
              section="environment"
              configDraft={configDraftsByTarget[target]}
              onConfigDraftChange={(t, draft) =>
                setConfigDraftsByTarget((prev) => ({ ...prev, [t]: draft }))
              }
              varDraft={varDraftsByTarget[target]}
              onVarDraftChange={(t, draft) =>
                setVarDraftsByTarget((prev) => ({ ...prev, [t]: draft }))
              }
            />
          </div>
        ) : null}

        {activeTab === 'builds' ? (
          <div
            key="builds"
            id="project-tabpanel-builds"
            role="tabpanel"
            aria-labelledby="project-tab-builds"
            className="df-tab-panel-enter space-y-6"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-token border border-border bg-surface px-4 py-3">
              <div className="space-y-0.5">
                <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Deployment target
                </p>
                <p className="text-xs text-ink-secondary">
                  Local Mode runs independently in local Docker; AWS publishes verified images to
                  private ECR and deploys via Systems Manager to your Mumbai EC2 host.
                </p>
              </div>
              <div
                role="tablist"
                aria-label="Builds and runtime deployment target"
                className="inline-flex rounded-token border border-border bg-bg-secondary p-1"
              >
                {(['LOCAL', 'AWS'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    role="tab"
                    aria-selected={target === t}
                    onClick={() => setTarget(t)}
                    className={`df-pressable rounded px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                      target === t
                        ? 'bg-accent text-[var(--df-accent-ink)]'
                        : 'text-ink-secondary hover:text-ink'
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            {target === 'AWS' ? (
              <AwsRuntimePanel
                projectId={project.id}
                onOpenInfrastructure={() => selectTab('infrastructure')}
              />
            ) : (
              <LocalRuntimePanel projectId={project.id} />
            )}

            <ReleaseHistoryPanel
              projectId={project.id}
              target={target}
              runtime={runtimeQuery.data?.runtime ?? null}
              canExecuteTarget={
                target === 'LOCAL'
                  ? true
                  : Boolean(runtimeQuery.data?.awsCapability?.canDeployToAws)
              }
              targetDisabledReason={
                target === 'AWS' && !runtimeQuery.data?.awsCapability?.canDeployToAws
                  ? 'AWS runtime execution is disabled or offline.'
                  : null
              }
            />

            <PrepareDeploymentPanel
              projectId={project.id}
              target={target}
              repository={repoQuery.data}
              config={configQuery.data?.config}
              variables={configQuery.data?.variables ?? []}
            />

            <DeploymentRunsPanel projectId={project.id} />
          </div>
        ) : null}

        {activeTab === 'monitoring' ? (
          <div
            key="monitoring"
            id="project-tabpanel-monitoring"
            role="tabpanel"
            aria-labelledby="project-tab-monitoring"
            className="df-tab-panel-enter"
          >
            <MonitoringPanel
              projectId={project.id}
              target={target}
              onSelectTarget={setTarget}
              onJumpToLogs={() => selectTab('builds')}
            />
          </div>
        ) : null}

        {activeTab === 'infrastructure' ? (
          <div
            key="infrastructure"
            id="project-tabpanel-infrastructure"
            role="tabpanel"
            aria-labelledby="project-tab-infrastructure"
            className="df-tab-panel-enter"
          >
            <InfrastructurePanel projectId={project.id} projectSlug={project.slug} />
          </div>
        ) : null}

        {activeTab === 'settings' ? (
          <div
            key="settings"
            id="project-tabpanel-settings"
            role="tabpanel"
            aria-labelledby="project-tab-settings"
            className="df-tab-panel-enter max-w-3xl space-y-6"
          >
            <Card className="p-6 sm:p-8">
              {isEditing ? (
                <form onSubmit={(event) => void handleSave(event)} noValidate className="space-y-4">
                  <h2 className="text-lg font-semibold text-ink">Edit project metadata</h2>
                  {formError ? <Alert message={formError} /> : null}

                  <InputField
                    name="name"
                    label="Project name"
                    type="text"
                    required
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    error={fieldErrors.name}
                  />

                  <TextareaField
                    name="description"
                    label="Description"
                    rows={4}
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    error={fieldErrors.description}
                  />

                  <div className="flex flex-wrap items-center gap-3 pt-2">
                    <Button type="submit" disabled={updateMutation.isPending}>
                      {updateMutation.isPending ? 'Saving...' : 'Save changes'}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setIsEditing(false);
                        setName(project.name);
                        setDescription(project.description);
                        setFieldErrors({});
                        setFormError(null);
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1">
                    <h2 className="text-lg font-semibold text-ink">Project metadata</h2>
                    <p className="text-sm text-ink-secondary">
                      Update display name and description shown across your workspace.
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    className="shrink-0 self-start"
                    onClick={() => {
                      setSaveSuccess(null);
                      setIsEditing(true);
                    }}
                  >
                    Edit project
                  </Button>
                </div>
              )}
            </Card>

            <Card className="border-danger/30 bg-surface p-6 sm:p-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-ink">Delete project</h2>
                  <p className="text-sm text-ink-secondary">
                    Permanently remove this project, saved configurations, prepared revisions, and
                    deployment history from DeployForge.
                  </p>
                </div>
                <Button
                  variant="danger"
                  className="shrink-0 self-start"
                  onClick={() => {
                    setDeleteError(null);
                    setConfirmDeleteOpen(true);
                  }}
                >
                  Delete project
                </Button>
              </div>
            </Card>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete project"
        description={`Are you sure you want to permanently delete "${project.name}"? This action cannot be undone.`}
        confirmLabel="Delete project"
        isBusy={deleteMutation.isPending}
        errorMessage={deleteError}
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
