import { useMemo, useState } from 'react';
import type {
  GitHubIntegrationStatusDto,
  ProjectRepositoryDto,
} from '@deployforge/contracts';
import { ApiClientError, api } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import {
  useDisconnectGitHubUserMutation,
  useDisconnectRepositoryMutation,
  useGitHubReposQuery,
  useProjectBranchesQuery,
  useSelectRepositoryMutation,
  useUpdateBranchMutation,
} from '../../lib/queries';
import { SearchIcon } from '../ui/Icons';
import { Alert, Badge, Button, Card, Skeleton } from '../ui/Primitives';
import { CopyShaButton } from './CopyShaButton';

interface GitHubConnectionPanelProps {
  projectId: string;
  githubStatus: GitHubIntegrationStatusDto | undefined;
  statusLoading: boolean;
  statusError: unknown;
  onRetryStatus: () => void;
  repository: ProjectRepositoryDto | null | undefined;
  repoLoading: boolean;
  callbackBanner: string | null;
}

export function GitHubConnectionPanel({
  projectId,
  githubStatus,
  statusLoading,
  statusError,
  onRetryStatus,
  repository,
  repoLoading,
  callbackBanner,
}: GitHubConnectionPanelProps) {
  const [repoSearch, setRepoSearch] = useState('');
  const [branchSearch, setBranchSearch] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [authorizing, setAuthorizing] = useState(false);

  const isLocalhost =
    typeof window !== 'undefined' ? window.location.hostname === 'localhost' : true;

  const userConnected = Boolean(githubStatus?.configured && githubStatus.userConnected);
  const reposQuery = useGitHubReposQuery(projectId, userConnected && !repository);
  const branchesQuery = useProjectBranchesQuery(
    projectId,
    userConnected && Boolean(repository),
  );

  const selectRepoMutation = useSelectRepositoryMutation(projectId);
  const updateBranchMutation = useUpdateBranchMutation(projectId);
  const disconnectRepoMutation = useDisconnectRepositoryMutation(projectId);
  const disconnectUserMutation = useDisconnectGitHubUserMutation(projectId);

  const filteredRepos = useMemo(() => {
    const list = reposQuery.data?.repositories ?? [];
    const term = repoSearch.trim().toLowerCase();
    if (!term) return list;
    return list.filter((repo) => repo.fullName.toLowerCase().includes(term));
  }, [reposQuery.data, repoSearch]);

  const filteredBranches = useMemo(() => {
    const list = branchesQuery.data?.branches ?? [];
    const term = branchSearch.trim().toLowerCase();
    if (!term) return list;
    return list.filter((branch) => branch.name.toLowerCase().includes(term));
  }, [branchesQuery.data, branchSearch]);

  async function handleConnectGitHub() {
    setActionError(null);
    setAuthorizing(true);
    try {
      const { authorizeUrl } = await api.authorizeGitHub(projectId);
      window.location.assign(authorizeUrl);
    } catch (error) {
      setAuthorizing(false);
      setActionError(
        error instanceof Error
          ? error.message
          : 'Unable to start GitHub authorization.',
      );
    }
  }

  async function handleSelectRepo(
    installationId: string,
    githubRepoId: string,
    defaultBranch: string,
  ) {
    setActionError(null);
    try {
      await selectRepoMutation.mutateAsync({
        installationId,
        githubRepoId,
        branch: defaultBranch,
      });
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : 'Could not connect that repository.',
      );
    }
  }

  async function handleSelectBranch(branchName: string) {
    setActionError(null);
    try {
      await updateBranchMutation.mutateAsync({ branch: branchName });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Could not switch branch.',
      );
    }
  }

  async function handleDisconnectRepo() {
    setActionError(null);
    try {
      await disconnectRepoMutation.mutateAsync();
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Could not disconnect repository.',
      );
    }
  }

  async function handleDisconnectUser() {
    setActionError(null);
    try {
      await disconnectUserMutation.mutateAsync();
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Could not disconnect GitHub.',
      );
    }
  }

  return (
    <Card className="p-6 space-y-5">
      <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-ink">
            GitHub repository &amp; branch
          </h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Authorize a GitHub App with read-only Contents and Metadata access to bind a
            repository and resolve commit SHAs.
          </p>
        </div>

        {githubStatus?.userConnected ? (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Badge tone="success">GitHub: @{githubStatus.githubLogin}</Badge>
            <Button
              variant="ghost"
              onClick={() => void handleDisconnectUser()}
              disabled={disconnectUserMutation.isPending}
            >
              {disconnectUserMutation.isPending ? 'Disconnecting...' : 'Disconnect GitHub'}
            </Button>
          </div>
        ) : null}
      </div>

      {callbackBanner ? <Alert tone="info" message={callbackBanner} /> : null}
      {actionError ? <Alert message={actionError} /> : null}

      {statusLoading || repoLoading ? (
        <div className="space-y-3" role="status" aria-label="Checking GitHub connection">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      ) : statusError ? (
        <Alert
          title="Could not check GitHub integration"
          message={
            statusError instanceof Error
              ? statusError.message
              : 'Unable to reach GitHub integration status.'
          }
          action={
            <Button variant="secondary" onClick={onRetryStatus}>
              Retry
            </Button>
          }
        />
      ) : !githubStatus?.configured ? (
        <div className="space-y-2 border-t border-border pt-4">
          <p className="text-sm font-semibold text-ink">
            GitHub App configuration is not complete on this server
          </p>
          <p className="text-sm text-ink-secondary">
            To connect repositories, configure{' '}
            <code className="font-mono text-xs text-ink">
              {githubStatus?.missing.join(', ') || 'GitHub App environment variables'}
            </code>{' '}
            in <code className="font-mono text-xs text-ink">.env.dev</code>, place the PEM key at{' '}
            <code className="font-mono text-xs text-ink">.local-secrets/github-app.pem</code>, and set
            the callback URL to{' '}
            <code className="font-mono text-xs text-ink">{githubStatus?.callbackUrl}</code>.
          </p>
          <p className="text-xs text-ink-muted">
            See <code className="font-mono">README.md</code> for local GitHub App setup instructions. Account management and saved application configuration continue to work normally.
          </p>
        </div>
      ) : !githubStatus.userConnected ? (
        <div className="space-y-4">
          {!isLocalhost ? (
            <Alert
              tone="info"
              title="Use localhost for GitHub OAuth"
              message="Your GitHub callback URL uses http://localhost:8081. Open this project on localhost so your signed-in session cookie stays on the same hostname during the callback."
              action={
                <a
                  href={`http://localhost:8081/projects/${encodeURIComponent(projectId)}`}
                  className="df-pressable inline-flex items-center justify-center rounded-token bg-accent px-3 py-1.5 text-xs font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                >
                  Open on localhost
                </a>
              }
            />
          ) : null}

          <div className="flex flex-col gap-3 rounded-token border border-border bg-bg-secondary p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-sm font-medium text-ink">
                Connect your GitHub account
              </p>
              <p className="text-xs text-ink-muted">
                DeployForge requests read-only repository access through your GitHub App installations.
              </p>
            </div>
            <Button
              onClick={() => void handleConnectGitHub()}
              disabled={authorizing}
            >
              {authorizing ? 'Redirecting to GitHub...' : 'Connect GitHub'}
            </Button>
          </div>
        </div>
      ) : repository ? (
        <div className="space-y-5">
          <div className="flex flex-col gap-3 rounded-token border border-border bg-bg-secondary p-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-semibold text-ink">
                  {repository.fullName}
                </span>
                <Badge tone={repository.isPrivate ? 'neutral' : 'accent'}>
                  {repository.isPrivate ? 'Private' : 'Public'}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-ink-secondary">
                <span>
                  Branch:{' '}
                  <strong className="font-mono text-ink">
                    {repository.selectedBranch}
                  </strong>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  Commit SHA: <CopyShaButton sha={repository.resolvedCommitSha} />
                </span>
              </div>
              <p className="font-mono text-xs tabular-nums text-ink-muted">
                SHA resolved {formatDateTime(repository.shaResolvedAt)}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                variant="secondary"
                onClick={() => void handleDisconnectRepo()}
                disabled={disconnectRepoMutation.isPending}
              >
                {disconnectRepoMutation.isPending
                  ? 'Disconnecting...'
                  : 'Change repository'}
              </Button>
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="w-full sm:max-w-xs space-y-1.5">
                <label htmlFor="branch-search-input" className="block text-sm font-medium text-ink">
                  Switch branch
                </label>
                <div className="relative">
                  <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                  <input
                    id="branch-search-input"
                    name="branchSearch"
                    type="search"
                    placeholder="Filter branches..."
                    value={branchSearch}
                    onChange={(event) => setBranchSearch(event.target.value)}
                    className="block w-full rounded-token border border-border bg-surface py-2 pl-9 pr-3 text-sm text-ink placeholder:text-ink-muted hover:border-border-strong"
                  />
                </div>
              </div>
              <Button
                variant="secondary"
                onClick={() => void branchesQuery.refetch()}
                disabled={branchesQuery.isFetching}
              >
                {branchesQuery.isFetching ? 'Refreshing...' : 'Refresh branches'}
              </Button>
            </div>

            {branchesQuery.isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : branchesQuery.isError ? (
              <Alert
                title="Could not load branches"
                message={
                  branchesQuery.error instanceof Error
                    ? branchesQuery.error.message
                    : 'Unable to fetch branches from GitHub.'
                }
                action={
                  branchesQuery.error instanceof ApiClientError &&
                  branchesQuery.error.code === 'GITHUB_REAUTH_REQUIRED' ? (
                    <Button onClick={() => void handleConnectGitHub()}>
                      Reconnect GitHub
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      onClick={() => void branchesQuery.refetch()}
                    >
                      Retry
                    </Button>
                  )
                }
              />
            ) : filteredBranches.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-token border border-border bg-bg-secondary px-4 py-3 text-sm text-ink-muted">
                <span>
                  {branchesQuery.data?.branches.length === 0
                    ? 'This repository has no branches yet.'
                    : 'No branches match your search.'}
                </span>
                {branchSearch ? (
                  <Button variant="ghost" className="text-xs" onClick={() => setBranchSearch('')}>
                    Clear search
                  </Button>
                ) : null}
              </div>
            ) : (
              <ul
                aria-label="Repository branches"
                className="max-h-60 divide-y divide-border overflow-y-auto rounded-token border border-border bg-bg-secondary"
              >
                {filteredBranches.map((branch) => {
                  const isSelected = branch.name === repository.selectedBranch;
                  return (
                    <li
                      key={branch.name}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono font-medium text-ink">
                          {branch.name}
                        </span>
                        <span className="font-mono text-xs tabular-nums text-ink-muted">
                          {branch.commitSha.slice(0, 7)}
                        </span>
                        {branch.protected ? <Badge>Protected</Badge> : null}
                      </div>
                      <Button
                        variant={isSelected ? 'secondary' : 'primary'}
                        className="px-3 py-1.5 text-xs"
                        disabled={isSelected || updateBranchMutation.isPending}
                        onClick={() => void handleSelectBranch(branch.name)}
                      >
                        {isSelected ? 'Selected' : 'Use branch'}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="w-full sm:max-w-sm space-y-1.5">
              <label htmlFor="repo-search-input" className="block text-sm font-medium text-ink">
                Select an authorized repository
              </label>
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                <input
                  id="repo-search-input"
                  name="repoSearch"
                  type="search"
                  placeholder="Search by owner/repository..."
                  value={repoSearch}
                  onChange={(event) => setRepoSearch(event.target.value)}
                  className="block w-full rounded-token border border-border bg-surface py-2 pl-9 pr-3 text-sm text-ink placeholder:text-ink-muted hover:border-border-strong"
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                onClick={() => void reposQuery.refetch()}
                disabled={reposQuery.isFetching}
              >
                {reposQuery.isFetching ? 'Refreshing...' : 'Refresh list'}
              </Button>
              <Button
                variant="ghost"
                onClick={() => void handleConnectGitHub()}
                disabled={authorizing}
              >
                Reconnect
              </Button>
            </div>
          </div>

          {reposQuery.isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : reposQuery.isError ? (
            <Alert
              title="Could not list repositories"
              message={
                reposQuery.error instanceof Error
                  ? reposQuery.error.message
                  : 'Unable to retrieve repositories from GitHub.'
              }
              action={
                reposQuery.error instanceof ApiClientError &&
                reposQuery.error.code === 'GITHUB_REAUTH_REQUIRED' ? (
                  <Button onClick={() => void handleConnectGitHub()}>
                    Reconnect GitHub
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    onClick={() => void reposQuery.refetch()}
                  >
                    Retry
                  </Button>
                )
              }
            />
          ) : (reposQuery.data?.repositories.length ?? 0) === 0 ? (
            <div className="rounded-token border border-border bg-bg-secondary p-4 space-y-2">
              <p className="text-sm font-medium text-ink">
                No repositories installed for this GitHub App
              </p>
              <p className="text-xs text-ink-secondary">
                Install or grant the DeployForge GitHub App access to at least one
                repository in your GitHub settings, then click Refresh list.
              </p>
            </div>
          ) : filteredRepos.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-token border border-border bg-bg-secondary px-4 py-3 text-sm text-ink-muted">
              <span>No repositories match &ldquo;{repoSearch}&rdquo;.</span>
              <Button variant="ghost" className="text-xs" onClick={() => setRepoSearch('')}>
                Clear search
              </Button>
            </div>
          ) : (
            <ul
              aria-label="Authorized repositories"
              className="max-h-72 divide-y divide-border overflow-y-auto rounded-token border border-border bg-bg-secondary"
            >
              {filteredRepos.map((repo) => (
                <li
                  key={`${repo.installationId}-${repo.githubRepoId}`}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-medium text-ink">
                        {repo.fullName}
                      </span>
                      <Badge tone={repo.isPrivate ? 'neutral' : 'accent'}>
                        {repo.isPrivate ? 'Private' : 'Public'}
                      </Badge>
                    </div>
                    <p className="text-xs text-ink-muted">
                      Default branch: <span className="font-mono">{repo.defaultBranch}</span>
                    </p>
                  </div>
                  <Button
                    className="px-3 py-1.5 text-xs"
                    disabled={selectRepoMutation.isPending}
                    onClick={() =>
                      void handleSelectRepo(
                        repo.installationId,
                        repo.githubRepoId,
                        repo.defaultBranch,
                      )
                    }
                  >
                    {selectRepoMutation.isPending ? 'Connecting...' : 'Select'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
