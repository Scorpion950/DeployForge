import {
  type ApiErrorResponseDto,
  type ApplicationConfigDto,
  type AuthSessionResponseDto,
  type CreateProjectInput,
  CSRF_HEADER_NAME,
  type CsrfResponseDto,
  DEFAULT_API_BASE_URL,
  type DeploymentRunDetailResponseDto,
  type DeploymentRunDto,
  type DeploymentRunListResponseDto,
  type DeployTarget,
  type GitHubAuthorizeResponseDto,
  type GitHubBranchListResponseDto,
  type GitHubIntegrationStatusDto,
  type GitHubRepositoryListResponseDto,
  type LoginInput,
  type MessageResponseDto,
  type PrepareDeploymentInput,
  type PreparedDeploymentDto,
  type PreparedDeploymentListResponseDto,
  type ProjectConfigWorkspaceDto,
  type ProjectDto,
  type ProjectListResponseDto,
  type ProjectRepositoryDto,
  type ProjectVariableDto,
  type QueueDeploymentInput,
  type RetryDeploymentRunInput,
  type SaveAppConfigInput,
  type SelectRepositoryInput,
  type SignupInput,
  type UpdateAccountInput,
  type UpdateBranchInput,
  type UpdateProjectInput,
  type UpsertVariableInput,
  type UserDto,
} from '@deployforge/contracts';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, '') || DEFAULT_API_BASE_URL;

export const APP_NAME = import.meta.env.VITE_APP_NAME || 'DeployForge';

let cachedCsrfToken: string | null = null;

export class ApiClientError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly errors?: Array<{ field: string; message: string }>;
  readonly details?: Record<string, unknown>;

  constructor(payload: ApiErrorResponseDto) {
    super(payload.message);
    this.name = 'ApiClientError';
    this.statusCode = payload.statusCode;
    this.code = payload.code;
    this.errors = payload.errors;
    this.details = payload.details;
  }
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export function setCachedCsrfToken(token: string | null): void {
  cachedCsrfToken = token;
}

async function ensureCsrfToken(): Promise<string> {
  const fromCookie = readCookie('df_csrf');
  if (fromCookie) {
    cachedCsrfToken = fromCookie;
    return fromCookie;
  }
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }

  const response = await fetch(`${API_BASE_URL}/auth/csrf`, {
    method: 'GET',
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error('Unable to initialize CSRF protection.');
  }
  const data = (await response.json()) as CsrfResponseDto;
  cachedCsrfToken = data.csrfToken;
  return data.csrfToken;
}

async function apiFetch<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
  } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (method !== 'GET') {
    headers[CSRF_HEADER_NAME] = await ensureCsrfToken();
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (!response.ok) {
    let errorPayload: ApiErrorResponseDto;
    try {
      errorPayload = (await response.json()) as ApiErrorResponseDto;
    } catch {
      errorPayload = {
        statusCode: response.status,
        code: 'HTTP_ERROR',
        message: response.statusText || 'Request failed.',
        timestamp: new Date().toISOString(),
        path,
      };
    }
    throw new ApiClientError(errorPayload);
  }

  const text = await response.text();
  if (!text) {
    return null as T;
  }
  return JSON.parse(text) as T;
}

export const api = {
  async getSession(): Promise<AuthSessionResponseDto | null> {
    try {
      const session = await apiFetch<AuthSessionResponseDto>('/auth/session');
      setCachedCsrfToken(session.csrfToken);
      return session;
    } catch (error) {
      if (error instanceof ApiClientError && error.statusCode === 401) {
        setCachedCsrfToken(null);
        return null;
      }
      throw error;
    }
  },

  async signup(input: SignupInput): Promise<AuthSessionResponseDto> {
    const session = await apiFetch<AuthSessionResponseDto>('/auth/signup', {
      method: 'POST',
      body: input,
    });
    setCachedCsrfToken(session.csrfToken);
    return session;
  },

  async login(input: LoginInput): Promise<AuthSessionResponseDto> {
    const session = await apiFetch<AuthSessionResponseDto>('/auth/login', {
      method: 'POST',
      body: input,
    });
    setCachedCsrfToken(session.csrfToken);
    return session;
  },

  async logout(): Promise<MessageResponseDto> {
    const result = await apiFetch<MessageResponseDto>('/auth/logout', {
      method: 'POST',
    });
    setCachedCsrfToken(null);
    return result;
  },

  updateAccount(input: UpdateAccountInput): Promise<UserDto> {
    return apiFetch<UserDto>('/account', {
      method: 'PATCH',
      body: input,
    });
  },

  listProjects(): Promise<ProjectListResponseDto> {
    return apiFetch<ProjectListResponseDto>('/projects');
  },

  createProject(input: CreateProjectInput): Promise<ProjectDto> {
    return apiFetch<ProjectDto>('/projects', {
      method: 'POST',
      body: input,
    });
  },

  getProject(id: string): Promise<ProjectDto> {
    return apiFetch<ProjectDto>(`/projects/${encodeURIComponent(id)}`);
  },

  updateProject(id: string, input: UpdateProjectInput): Promise<ProjectDto> {
    return apiFetch<ProjectDto>(`/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },

  deleteProject(id: string): Promise<MessageResponseDto> {
    return apiFetch<MessageResponseDto>(`/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getGitHubStatus(): Promise<GitHubIntegrationStatusDto> {
    return apiFetch<GitHubIntegrationStatusDto>('/integrations/github/status');
  },

  authorizeGitHub(projectId: string): Promise<GitHubAuthorizeResponseDto> {
    return apiFetch<GitHubAuthorizeResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/github/authorize`,
      { method: 'POST' },
    );
  },

  disconnectGitHubUser(): Promise<MessageResponseDto> {
    return apiFetch<MessageResponseDto>('/integrations/github/connection', {
      method: 'DELETE',
    });
  },

  listGitHubRepositories(projectId: string): Promise<GitHubRepositoryListResponseDto> {
    return apiFetch<GitHubRepositoryListResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/github/repositories`,
    );
  },

  getProjectRepository(projectId: string): Promise<ProjectRepositoryDto | null> {
    return apiFetch<ProjectRepositoryDto | null>(
      `/projects/${encodeURIComponent(projectId)}/repository`,
    );
  },

  selectProjectRepository(
    projectId: string,
    input: SelectRepositoryInput,
  ): Promise<ProjectRepositoryDto> {
    return apiFetch<ProjectRepositoryDto>(
      `/projects/${encodeURIComponent(projectId)}/repository`,
      { method: 'PUT', body: input },
    );
  },

  listProjectBranches(projectId: string): Promise<GitHubBranchListResponseDto> {
    return apiFetch<GitHubBranchListResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/github/branches`,
    );
  },

  updateProjectBranch(
    projectId: string,
    input: UpdateBranchInput,
  ): Promise<ProjectRepositoryDto> {
    return apiFetch<ProjectRepositoryDto>(
      `/projects/${encodeURIComponent(projectId)}/repository/branch`,
      { method: 'PATCH', body: input },
    );
  },

  disconnectProjectRepository(projectId: string): Promise<MessageResponseDto> {
    return apiFetch<MessageResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/repository`,
      { method: 'DELETE' },
    );
  },

  getProjectConfig(
    projectId: string,
    target: DeployTarget,
  ): Promise<ProjectConfigWorkspaceDto> {
    return apiFetch<ProjectConfigWorkspaceDto>(
      `/projects/${encodeURIComponent(projectId)}/config?target=${encodeURIComponent(target)}`,
    );
  },

  saveProjectConfig(
    projectId: string,
    input: SaveAppConfigInput,
  ): Promise<ApplicationConfigDto> {
    return apiFetch<ApplicationConfigDto>(
      `/projects/${encodeURIComponent(projectId)}/config`,
      { method: 'PUT', body: input },
    );
  },

  upsertProjectVariable(
    projectId: string,
    input: UpsertVariableInput,
  ): Promise<ProjectVariableDto> {
    return apiFetch<ProjectVariableDto>(
      `/projects/${encodeURIComponent(projectId)}/variables`,
      { method: 'PUT', body: input },
    );
  },

  deleteProjectVariable(
    projectId: string,
    target: DeployTarget,
    key: string,
  ): Promise<MessageResponseDto> {
    return apiFetch<MessageResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/variables/${encodeURIComponent(key)}?target=${encodeURIComponent(target)}`,
      { method: 'DELETE' },
    );
  },

  prepareDeployment(
    projectId: string,
    input: PrepareDeploymentInput,
  ): Promise<PreparedDeploymentDto> {
    return apiFetch<PreparedDeploymentDto>(
      `/projects/${encodeURIComponent(projectId)}/deployments/prepare`,
      { method: 'POST', body: input },
    );
  },

  listPreparedDeployments(
    projectId: string,
  ): Promise<PreparedDeploymentListResponseDto> {
    return apiFetch<PreparedDeploymentListResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/deployments`,
    );
  },

  queueDeployment(
    projectId: string,
    input: QueueDeploymentInput,
  ): Promise<DeploymentRunDto> {
    return apiFetch<DeploymentRunDto>(
      `/projects/${encodeURIComponent(projectId)}/deployments/queue`,
      { method: 'POST', body: input },
    );
  },

  listDeploymentRuns(projectId: string): Promise<DeploymentRunListResponseDto> {
    return apiFetch<DeploymentRunListResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runs`,
    );
  },

  getDeploymentRun(
    projectId: string,
    runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    return apiFetch<DeploymentRunDetailResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`,
    );
  },

  cancelDeploymentRun(
    projectId: string,
    runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    return apiFetch<DeploymentRunDetailResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' },
    );
  },

  retryDeploymentRun(
    projectId: string,
    runId: string,
    input: RetryDeploymentRunInput,
  ): Promise<DeploymentRunDto> {
    return apiFetch<DeploymentRunDto>(
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/retry`,
      { method: 'POST', body: input },
    );
  },

  getDeploymentRunStreamUrl(
    projectId: string,
    runId: string,
    afterSeq?: number,
  ): string {
    const base = `${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events/stream`;
    if (afterSeq && afterSeq > 0) {
      return `${base}?afterSeq=${encodeURIComponent(String(afterSeq))}`;
    }
    return base;
  },
};
