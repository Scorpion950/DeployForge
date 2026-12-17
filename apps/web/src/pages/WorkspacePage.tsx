import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type {
  DeploymentRunListResponseDto,
  LocalRuntimeDetailResponseDto,
  ProjectDto,
  ProjectRepositoryDto,
} from '@deployforge/contracts';
import { ArchMark } from '../components/ArchMark';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { PageHeader } from '../components/PageHeader';
import { RunStatusBadge, RuntimeStateBadge } from '../components/project/RunStatusBadge';
import { DropdownMenu } from '../components/ui/DropdownMenu';
import {
  CopyIcon,
  ExternalLinkIcon,
  MoreVerticalIcon,
  PlusIcon,
  SearchIcon,
} from '../components/ui/Icons';
import { Alert, Button, Card, Skeleton } from '../components/ui/Primitives';
import { useToast } from '../components/ui/Toast';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { queryKeys, useProjectsQuery, useSessionQuery } from '../lib/queries';

type WorkspaceFilter = 'all' | 'running' | 'issues';

export function WorkspacePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const sessionQuery = useSessionQuery();
  const isAuthenticated = Boolean(sessionQuery.data);
  const projectsQuery = useProjectsQuery(isAuthenticated);
  const projects = useMemo(
    () => projectsQuery.data?.projects ?? [],
    [projectsQuery.data?.projects],
  );

  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<WorkspaceFilter>('all');
  const [deleteTarget, setDeleteTarget] = useState<ProjectDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Enrich strictly from already-cached query entries (zero N+1 background fetches)
  const enrichedProjects = useMemo(() => {
    return projects.map((project) => {
      const repo = queryClient.getQueryData<ProjectRepositoryDto | null>(
        queryKeys.projectRepo(project.id),
      );
      const runtimeDetail = queryClient.getQueryData<LocalRuntimeDetailResponseDto>(
        queryKeys.projectRuntime(project.id),
      );
      const runsData = queryClient.getQueryData<DeploymentRunListResponseDto>(
        queryKeys.projectRuns(project.id),
      );
      const runtime = runtimeDetail?.runtime ?? null;
      const latestRun = runsData?.runs?.[0] ?? null;
      const summary = project.summary ?? null;

      const repoLabel = repo?.fullName || runtime?.activeRepoFullName || summary?.repoFullName || null;
      const branchLabel = repo?.selectedBranch || runtime?.activeBranch || summary?.branch || null;
      const observedState = runtime?.observedState ?? summary?.observedState ?? null;
      const applicationUrl = runtime?.applicationUrl ?? summary?.applicationUrl ?? null;
      const latestRunStatus = latestRun?.status ?? summary?.latestRunStatus ?? null;
      const latestRunId = latestRun?.id ?? summary?.latestRunId ?? null;
      const servingShortSha = runtime?.activeCommitSha
        ? runtime.activeCommitSha.slice(0, 7)
        : summary?.servingShortSha ?? null;
      const latestFailureSummary =
        runtime?.lastErrorMessage ||
        (latestRun && (latestRun.status === 'FAILED' || latestRun.status === 'TIMED_OUT')
          ? latestRun.failureMessage
          : null) ||
        summary?.latestFailureSummary ||
        null;

      const isRunning = observedState === 'RUNNING';
      const hasIssue =
        observedState === 'UNHEALTHY' ||
        observedState === 'FAILED' ||
        latestRunStatus === 'FAILED' ||
        latestRunStatus === 'TIMED_OUT';

      return {
        project,
        repoLabel,
        branchLabel,
        runtime,
        latestRun,
        summary,
        observedState,
        applicationUrl,
        latestRunStatus,
        latestRunId,
        servingShortSha,
        latestFailureSummary,
        isRunning,
        hasIssue,
      };
    });
  }, [projects, queryClient]);

  const hasAnyCachedRuntimeOrRun = useMemo(
    () =>
      enrichedProjects.some(
        (item) => item.observedState !== null || item.latestRunStatus !== null,
      ),
    [enrichedProjects],
  );

  const filteredProjects = useMemo(() => {
    const term = searchQuery.trim().toLowerCase();
    return enrichedProjects.filter((item) => {
      if (filter === 'running' && !item.isRunning) {
        return false;
      }
      if (filter === 'issues' && !item.hasIssue) {
        return false;
      }
      if (!term) {
        return true;
      }
      return (
        item.project.name.toLowerCase().includes(term) ||
        item.project.slug.toLowerCase().includes(term) ||
        item.project.description.toLowerCase().includes(term) ||
        (item.repoLabel ? item.repoLabel.toLowerCase().includes(term) : false)
      );
    });
  }, [enrichedProjects, filter, searchQuery]);

  async function handleConfirmDelete() {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteProject(deleteTarget.id);
      queryClient.removeQueries({ queryKey: queryKeys.project(deleteTarget.id) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      pushToast({ tone: 'success', message: `Deleted ${deleteTarget.name}` });
      setDeleteTarget(null);
    } catch (error) {
      setDeleteError(
        error instanceof Error ? error.message : 'Unable to delete project.',
      );
    } finally {
      setDeleteBusy(false);
    }
  }

  async function handleCopyProjectId(project: ProjectDto) {
    try {
      await navigator.clipboard.writeText(project.id);
      pushToast({
        id: `copy-proj-${project.id}`,
        tone: 'success',
        message: 'Project ID copied',
      });
    } catch {
      pushToast({ tone: 'error', message: 'Clipboard access was blocked' });
    }
  }

  const showFilterControls = projects.length > 1 || searchQuery.length > 0 || filter !== 'all';

  return (
    <div className="min-w-0">
      <PageHeader
        title="Projects"
        badge={
          !projectsQuery.isLoading && !projectsQuery.isError ? (
            <span className="rounded-full border border-border bg-surface-muted px-2.5 py-0.5 font-mono text-xs font-medium tabular-nums text-ink-secondary">
              {projects.length}
            </span>
          ) : null
        }
        actions={
          <Link
            to="/projects/new"
            className="df-pressable inline-flex h-9 items-center justify-center gap-1.5 rounded-token bg-accent px-3.5 text-sm font-semibold text-[var(--df-accent-ink)] shadow-sm hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <PlusIcon className="h-4 w-4" />
            <span>Create project</span>
          </Link>
        }
      />

      <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-4">
        {showFilterControls ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative w-full sm:max-w-xs">
              <label htmlFor="workspace-project-search" className="sr-only">
                Search projects
              </label>
              <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
              <input
                id="workspace-project-search"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter by name or repository..."
                className="block h-9 w-full rounded-token border border-border bg-surface pl-9 pr-3 text-sm text-ink placeholder:text-ink-muted transition-colors hover:border-border-strong"
              />
            </div>

            {hasAnyCachedRuntimeOrRun ? (
              <div
                role="group"
                aria-label="Filter projects by state"
                className="inline-flex items-center gap-1 rounded-token border border-border bg-bg-secondary p-1 self-start"
              >
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'running', label: 'Running' },
                    { id: 'issues', label: 'Attention' },
                  ] as const
                ).map((item) => {
                  const active = filter === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter(item.id)}
                      className={`df-pressable rounded-[calc(var(--df-radius-md)-2px)] px-2.5 py-1 text-xs font-medium cursor-pointer ${
                        active
                          ? 'bg-surface-elevated text-ink'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {projectsQuery.isLoading ? (
          <div
            aria-label="Loading projects"
            role="status"
            className="divide-y divide-border rounded-token-lg border border-border bg-surface"
          >
            {[0, 1, 2].map((idx) => (
              <div
                key={idx}
                className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-2">
                  <Skeleton className="h-4 w-44" />
                  <Skeleton className="h-3 w-64" />
                </div>
                <div className="flex items-center gap-3">
                  <Skeleton className="h-3 w-28" />
                  <Skeleton className="h-8 w-20 rounded-token" />
                </div>
              </div>
            ))}
          </div>
        ) : projectsQuery.isError ? (
          <Alert
            title="Could not load projects"
            message={
              projectsQuery.error instanceof Error
                ? projectsQuery.error.message
                : 'An unexpected error occurred while fetching your projects.'
            }
            action={
              <Button variant="secondary" onClick={() => void projectsQuery.refetch()}>
                Retry
              </Button>
            }
          />
        ) : projects.length === 0 ? (
          <Card className="mx-auto max-w-xl p-10 text-center">
            <ArchMark className="mx-auto mb-4 h-11 w-11" />
            <h2 className="text-lg font-semibold text-ink">No projects yet</h2>
            <p className="mx-auto mt-1.5 max-w-md text-sm text-ink-secondary">
              Create a project to connect a GitHub repository, build a verified container image, and deploy locally.
            </p>
            <div className="mt-6">
              <Link
                to="/projects/new"
                className="df-pressable inline-flex items-center justify-center gap-1.5 rounded-token bg-accent px-4 py-2 text-sm font-semibold text-[var(--df-accent-ink)] shadow-sm hover:bg-accent-hover"
              >
                <PlusIcon className="h-4 w-4" />
                <span>Create project</span>
              </Link>
            </div>
          </Card>
        ) : filteredProjects.length === 0 ? (
          <Card className="p-8 text-center space-y-3">
            <p className="text-sm font-medium text-ink">No projects match your current filters</p>
            <p className="text-xs text-ink-muted">
              Try clearing your search query or switching back to all projects.
            </p>
            <div>
              <Button
                variant="secondary"
                onClick={() => {
                  setSearchQuery('');
                  setFilter('all');
                }}
              >
                Clear filters
              </Button>
            </div>
          </Card>
        ) : (
          <ul
            aria-label="Project list"
            className="divide-y divide-border rounded-token-lg border border-border bg-surface"
          >
            {filteredProjects.map(
              ({
                project,
                repoLabel,
                branchLabel,
                runtime,
                latestRun,
                summary,
                observedState,
                applicationUrl,
                latestRunStatus,
                latestRunId,
                servingShortSha,
                latestFailureSummary,
              }) => {
                const showRuntimeBadge =
                  observedState !== null && observedState !== 'NOT_DEPLOYED';
                const canOpenApp =
                  observedState === 'RUNNING' &&
                  Boolean(applicationUrl) &&
                  (summary?.activeTarget !== 'AWS' || summary?.reachabilityStatus === 'VERIFIED');

                return (
                  <li
                    key={project.id}
                    className="df-hover-card flex flex-col gap-3 px-5 py-4 transition-colors sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <Link
                          to={`/projects/${encodeURIComponent(project.id)}`}
                          className="truncate text-base font-semibold text-ink transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
                        >
                          {project.name}
                        </Link>
                        {summary?.activeTarget ? (
                          <span className="rounded border border-border bg-bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ink-secondary">
                            {summary.activeTarget}
                          </span>
                        ) : null}
                        {showRuntimeBadge && observedState ? (
                          <RuntimeStateBadge state={observedState} />
                        ) : null}
                        {latestRunStatus ? <RunStatusBadge status={latestRunStatus} /> : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-secondary">
                        {repoLabel ? (
                          <span className="truncate font-mono text-ink-secondary">
                            {repoLabel}
                            {branchLabel ? ` · ${branchLabel}` : ''}
                          </span>
                        ) : project.description ? (
                          <span className="truncate text-ink-secondary">
                            {project.description}
                          </span>
                        ) : null}

                        {servingShortSha ? (
                          <span className="font-mono text-ink-muted tabular-nums">
                            serving {servingShortSha}
                          </span>
                        ) : latestRun ? (
                          <span className="font-mono text-ink-muted tabular-nums">
                            {latestRun.commitSha.slice(0, 7)}
                          </span>
                        ) : null}
                      </div>

                      {latestFailureSummary ? (
                        <p className="text-xs text-warning truncate">
                          {latestFailureSummary}{' '}
                          {latestRunId ? (
                            <Link
                              to={`/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(latestRunId)}`}
                              className="font-semibold text-accent hover:underline"
                            >
                              Inspect run →
                            </Link>
                          ) : null}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 sm:justify-end shrink-0">
                      <time
                        dateTime={project.updatedAt}
                        className="font-mono text-xs tabular-nums text-ink-muted"
                      >
                        {formatDateTime(project.updatedAt)}
                      </time>

                      <div className="flex items-center gap-2">
                        {canOpenApp && applicationUrl ? (
                          <a
                            href={applicationUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="df-pressable inline-flex h-8 items-center justify-center gap-1.5 rounded-token bg-accent px-3 text-xs font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                          >
                            <span>Open app</span>
                            <ExternalLinkIcon className="h-3.5 w-3.5" />
                          </a>
                        ) : null}

                      <Link
                        to={`/projects/${encodeURIComponent(project.id)}`}
                        aria-label={`Open ${project.name}`}
                        className="df-pressable inline-flex h-8 items-center justify-center rounded-token border border-border bg-surface-muted px-3 text-xs font-medium text-ink hover:border-border-strong hover:bg-surface-elevated"
                      >
                        Open
                      </Link>

                      <DropdownMenu
                        label={`Actions for ${project.name}`}
                        placement="bottom-end"
                        minWidthPx={192}
                        items={[
                          {
                            id: 'builds',
                            label: 'Builds & local runtime',
                            onSelect: () =>
                              navigate(`/projects/${encodeURIComponent(project.id)}?tab=builds`),
                          },
                          {
                            id: 'repo',
                            label: 'Repository & config',
                            onSelect: () =>
                              navigate(`/projects/${encodeURIComponent(project.id)}?tab=repository`),
                          },
                          {
                            id: 'settings',
                            label: 'Project settings',
                            onSelect: () =>
                              navigate(`/projects/${encodeURIComponent(project.id)}?tab=settings`),
                          },
                          {
                            id: 'copy-id',
                            label: 'Copy project ID',
                            icon: <CopyIcon className="h-3.5 w-3.5 text-ink-muted" />,
                            onSelect: () => void handleCopyProjectId(project),
                          },
                          {
                            id: 'delete',
                            label: 'Delete project',
                            tone: 'danger',
                            onSelect: () => {
                              setDeleteError(null);
                              setDeleteTarget(project);
                            },
                          },
                        ]}
                        trigger={({ ref, onClick, ...aria }) => (
                          <button
                            ref={ref}
                            type="button"
                            onClick={onClick}
                            aria-label={`More actions for ${project.name}`}
                            className="df-pressable inline-flex h-8 w-8 items-center justify-center rounded-token border border-border bg-surface-muted text-ink-secondary hover:border-border-strong hover:text-ink cursor-pointer"
                            {...aria}
                          >
                            <MoreVerticalIcon className="h-4 w-4" />
                          </button>
                        )}
                      />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete project"
        description={
          deleteTarget
            ? `Are you sure you want to permanently delete "${deleteTarget.name}"? This action cannot be undone.`
            : ''
        }
        confirmLabel="Delete project"
        isBusy={deleteBusy}
        errorMessage={deleteError}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
