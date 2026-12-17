import {
  type ApiErrorResponseDto,
  type ApplicationConfigDto,
  type ApproveInfraPlanInput,
  type AuditLogListResponseDto,
  type AuditOutcome,
  type AuthSessionResponseDto,
  type AwsRuntimeCapabilityDto,
  type BuildServiceStatusDto,
  type CloudWatchMonitoringStatusDto,
  type CreateProjectInput,
  CSRF_HEADER_NAME,
  type CsrfResponseDto,
  DEFAULT_API_BASE_URL,
  type DeleteEcrImagesInput,
  type DeployArtifactInput,
  type DeployFromPreparedResponseDto,
  type DeploymentReleaseDto,
  type DeploymentRunDetailResponseDto,
  type DeploymentRunDto,
  type DeploymentRunListResponseDto,
  type DeploymentRunLogsResponseDto,
  type DeployPreparedInput,
  type DeployTarget,
  type EcrImageInventoryResponseDto,
  type EstimateInfraCostInput,
  type ExecuteInfraPlanInput,
  type GitHubAuthorizeResponseDto,
  type GitHubBranchListResponseDto,
  type GitHubIntegrationStatusDto,
  type GitHubRepositoryListResponseDto,
  type InfraCapabilityDto,
  type InfraCostEstimateDto,
  type InfraEnvironmentDetailResponseDto,
  type InfraEnvironmentDto,
  type InfraOperationDto,
  type InfraOperationResponseDto,
  type InfraPlanDto,
  type LinkPendingAwsDeployInput,
  type LocalRuntimeDetailResponseDto,
  type LoginInput,
  type MessageResponseDto,
  type MonitoringTimeRange,
  type NotificationListResponseDto,
  type OperatorOverviewResponseDto,
  type PendingAwsDeploymentDto,
  type PrepareDeploymentInput,
  type PreparedDeploymentDto,
  type PreparedDeploymentListResponseDto,
  type ProjectAutomationDetailResponseDto,
  type ProjectAutomationRuleDto,
  type ProjectConfigWorkspaceDto,
  type ProjectDto,
  type ProjectListResponseDto,
  type ProjectMonitoringResponseDto,
  type ProjectRepositoryDto,
  type ProjectVariableDto,
  type QueueDeploymentInput,
  type QueueInfraOperationInput,
  type RejectInfraPlanInput,
  type ReleaseHistoryResponseDto,
  type ResumeAutomationRuleInput,
  type RetireReleaseInput,
  type RetryDeploymentRunInput,
  type RollbackReleaseInput,
  type RuntimeLifecycleActionInput,
  type RuntimeLogsResponseDto,
  type RuntimeOperationDto,
  type RuntimeOperationResponseDto,
  type SaveAppConfigInput,
  type SaveInfraConfigInput,
  type SelectRepositoryInput,
  type SignupInput,
  type UpdateAccountInput,
  type UpdateAutomationRuleInput,
  type UpdateBranchInput,
  type UpdateMonitoringPreferencesInput,
  type UpdateProjectInput,
  type UpsertVariableInput,
  type UserDto,
  type UserNotificationDto,
} from '@deployforge/contracts';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, '') || DEFAULT_API_BASE_URL;

export const APP_NAME = import.meta.env.VITE_APP_NAME || 'DeployForge';

let cachedCsrfToken: string | null = null;
let cachedCsrfCookieName: string | null = null;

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

export function setCachedCsrfToken(token: string | null, cookieName?: string): void {
  cachedCsrfToken = token;
  if (cookieName) {
    cachedCsrfCookieName = cookieName;
  }
}

async function ensureCsrfToken(): Promise<string> {
  if (cachedCsrfCookieName) {
    const fromCookie = readCookie(cachedCsrfCookieName);
    if (fromCookie) {
      cachedCsrfToken = fromCookie;
      return fromCookie;
    }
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
  if (data.csrfCookieName) {
    cachedCsrfCookieName = data.csrfCookieName;
  }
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
      setCachedCsrfToken(session.csrfToken, session.csrfCookieName);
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
    setCachedCsrfToken(session.csrfToken, session.csrfCookieName);
    return session;
  },

  async login(input: LoginInput): Promise<AuthSessionResponseDto> {
    const session = await apiFetch<AuthSessionResponseDto>('/auth/login', {
      method: 'POST',
      body: input,
    });
    setCachedCsrfToken(session.csrfToken, session.csrfCookieName);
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
    afterLogSeq?: number,
  ): string {
    const base = `${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events/stream`;
    const params = new URLSearchParams();
    if (afterSeq && afterSeq > 0) {
      params.set('afterSeq', String(afterSeq));
    }
    if (afterLogSeq && afterLogSeq > 0) {
      params.set('afterLogSeq', String(afterLogSeq));
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  },

  getProjectBuildStatus(projectId: string): Promise<BuildServiceStatusDto> {
    return apiFetch<BuildServiceStatusDto>(
      `/projects/${encodeURIComponent(projectId)}/build-status`,
    );
  },

  startDeploymentBuild(
    projectId: string,
    runId: string,
  ): Promise<DeploymentRunDetailResponseDto> {
    return apiFetch<DeploymentRunDetailResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/build`,
      { method: 'POST', body: {} },
    );
  },

  getDeploymentRunLogs(
    projectId: string,
    runId: string,
    params?: { afterSeq?: number; stage?: string; search?: string; limit?: number },
  ): Promise<DeploymentRunLogsResponseDto> {
    const qs = new URLSearchParams();
    if (params?.afterSeq && params.afterSeq > 0) qs.set('afterSeq', String(params.afterSeq));
    if (params?.stage) qs.set('stage', params.stage);
    if (params?.search) qs.set('search', params.search);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<DeploymentRunLogsResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/logs${suffix}`,
    );
  },

  deployFromPrepared(
    projectId: string,
    input: DeployPreparedInput,
  ): Promise<DeployFromPreparedResponseDto> {
    return apiFetch<DeployFromPreparedResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/deployments/deploy`,
      { method: 'POST', body: input },
    );
  },

  getProjectRuntime(
    projectId: string,
    target: DeployTarget = 'LOCAL',
  ): Promise<LocalRuntimeDetailResponseDto> {
    const suffix = target === 'AWS' ? '?target=AWS' : '';
    return apiFetch<LocalRuntimeDetailResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime${suffix}`,
    );
  },

  getAwsRuntimeStatus(): Promise<AwsRuntimeCapabilityDto> {
    return apiFetch<AwsRuntimeCapabilityDto>('/integrations/infra/aws-runtime-status');
  },

  deployExistingArtifact(
    projectId: string,
    input: DeployArtifactInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/deploy-artifact`,
      { method: 'POST', body: input },
    );
  },

  redeployArtifact(
    projectId: string,
    input: DeployArtifactInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/redeploy`,
      { method: 'POST', body: input },
    );
  },

  startRuntime(
    projectId: string,
    input: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/start`,
      { method: 'POST', body: input },
    );
  },

  stopRuntime(
    projectId: string,
    input: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/stop`,
      { method: 'POST', body: input },
    );
  },

  restartRuntime(
    projectId: string,
    input: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/restart`,
      { method: 'POST', body: input },
    );
  },

  removeRuntime(
    projectId: string,
    input: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/remove`,
      { method: 'POST', body: input },
    );
  },

  refreshRuntime(
    projectId: string,
    input: RuntimeLifecycleActionInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/refresh`,
      { method: 'POST', body: input },
    );
  },

  cancelRuntimeOperation(
    projectId: string,
    opId: string,
  ): Promise<RuntimeOperationDto> {
    return apiFetch<RuntimeOperationDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/operations/${encodeURIComponent(opId)}/cancel`,
      { method: 'POST', body: {} },
    );
  },

  getRuntimeLogs(
    projectId: string,
    params?: {
      afterSeq?: number;
      stream?: string;
      search?: string;
      limit?: number;
      target?: DeployTarget;
    },
  ): Promise<RuntimeLogsResponseDto> {
    const qs = new URLSearchParams();
    if (params?.target) qs.set('target', params.target);
    if (params?.afterSeq && params.afterSeq > 0) qs.set('afterSeq', String(params.afterSeq));
    if (params?.stream) qs.set('stream', params.stream);
    if (params?.search) qs.set('search', params.search);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<RuntimeLogsResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/runtime/logs${suffix}`,
    );
  },

  getRuntimeStreamUrl(
    projectId: string,
    afterSeq?: number,
    afterLogSeq?: number,
    target: DeployTarget = 'LOCAL',
  ): string {
    const base = `${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/runtime/events/stream`;
    const params = new URLSearchParams();
    if (target === 'AWS') {
      params.set('target', 'AWS');
    }
    if (afterSeq && afterSeq > 0) {
      params.set('afterSeq', String(afterSeq));
    }
    if (afterLogSeq && afterLogSeq > 0) {
      params.set('afterLogSeq', String(afterLogSeq));
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  },

  getInfraStatus(): Promise<InfraCapabilityDto> {
    return apiFetch<InfraCapabilityDto>('/integrations/infra/status');
  },

  getProjectInfra(projectId: string): Promise<InfraEnvironmentDetailResponseDto> {
    return apiFetch<InfraEnvironmentDetailResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure`,
    );
  },

  estimateInfraCost(
    projectId: string,
    input: EstimateInfraCostInput,
  ): Promise<InfraCostEstimateDto> {
    return apiFetch<InfraCostEstimateDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/estimate`,
      { method: 'POST', body: input },
    );
  },

  saveInfraConfig(
    projectId: string,
    input: SaveInfraConfigInput,
  ): Promise<InfraEnvironmentDto> {
    return apiFetch<InfraEnvironmentDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/config`,
      { method: 'PUT', body: input },
    );
  },

  requestInfraPlan(
    projectId: string,
    input: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return apiFetch<InfraOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/plan`,
      { method: 'POST', body: input },
    );
  },

  requestInfraDriftCheck(
    projectId: string,
    input: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return apiFetch<InfraOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/drift-check`,
      { method: 'POST', body: input },
    );
  },

  requestInfraReconcilePlan(
    projectId: string,
    input: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return apiFetch<InfraOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/reconcile-plan`,
      { method: 'POST', body: input },
    );
  },

  requestInfraDestroyPlan(
    projectId: string,
    input: QueueInfraOperationInput,
  ): Promise<InfraOperationResponseDto> {
    return apiFetch<InfraOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/destroy-plan`,
      { method: 'POST', body: input },
    );
  },

  approveInfraPlan(
    projectId: string,
    planId: string,
    input: ApproveInfraPlanInput,
  ): Promise<InfraPlanDto> {
    return apiFetch<InfraPlanDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/plans/${encodeURIComponent(planId)}/approve`,
      { method: 'POST', body: input },
    );
  },

  rejectInfraPlan(
    projectId: string,
    planId: string,
    input: RejectInfraPlanInput,
  ): Promise<InfraPlanDto> {
    return apiFetch<InfraPlanDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/plans/${encodeURIComponent(planId)}/reject`,
      { method: 'POST', body: input },
    );
  },

  executeInfraPlan(
    projectId: string,
    planId: string,
    input: ExecuteInfraPlanInput,
  ): Promise<InfraOperationResponseDto> {
    return apiFetch<InfraOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/plans/${encodeURIComponent(planId)}/execute`,
      { method: 'POST', body: input },
    );
  },

  cancelInfraOperation(
    projectId: string,
    opId: string,
  ): Promise<InfraOperationDto> {
    return apiFetch<InfraOperationDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/operations/${encodeURIComponent(opId)}/cancel`,
      { method: 'POST', body: {} },
    );
  },

  getInfraStreamUrl(projectId: string, afterSeq?: number): string {
    const base = `${API_BASE_URL}/projects/${encodeURIComponent(projectId)}/infrastructure/events/stream`;
    if (afterSeq && afterSeq > 0) {
      return `${base}?afterSeq=${encodeURIComponent(String(afterSeq))}`;
    }
    return base;
  },

  linkPendingAwsDeploy(
    projectId: string,
    input: LinkPendingAwsDeployInput,
  ): Promise<PendingAwsDeploymentDto> {
    return apiFetch<PendingAwsDeploymentDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/pending-deploy`,
      { method: 'POST', body: input },
    );
  },

  cancelPendingAwsDeploy(
    projectId: string,
    pendingId: string,
  ): Promise<PendingAwsDeploymentDto> {
    return apiFetch<PendingAwsDeploymentDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/pending-deploy/${encodeURIComponent(pendingId)}/cancel`,
      { method: 'POST', body: {} },
    );
  },

  getEcrImages(projectId: string): Promise<EcrImageInventoryResponseDto> {
    return apiFetch<EcrImageInventoryResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/ecr-images`,
    );
  },

  deleteEcrImages(
    projectId: string,
    input: DeleteEcrImagesInput,
  ): Promise<{ deletedDigests: string[]; inventory: EcrImageInventoryResponseDto }> {
    return apiFetch<{ deletedDigests: string[]; inventory: EcrImageInventoryResponseDto }>(
      `/projects/${encodeURIComponent(projectId)}/infrastructure/ecr-images/delete`,
      { method: 'POST', body: input },
    );
  },

  listProjectReleases(
    projectId: string,
    target: DeployTarget = 'LOCAL',
    cursor?: string,
  ): Promise<ReleaseHistoryResponseDto> {
    const qs = new URLSearchParams({ target });
    if (cursor) qs.set('cursor', cursor);
    return apiFetch<ReleaseHistoryResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/releases?${qs.toString()}`,
    );
  },

  rollbackRelease(
    projectId: string,
    releaseId: string,
    input: RollbackReleaseInput,
  ): Promise<RuntimeOperationResponseDto> {
    return apiFetch<RuntimeOperationResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/releases/${encodeURIComponent(releaseId)}/rollback`,
      { method: 'POST', body: input },
    );
  },

  retireRelease(
    projectId: string,
    releaseId: string,
    input: RetireReleaseInput,
  ): Promise<DeploymentReleaseDto> {
    return apiFetch<DeploymentReleaseDto>(
      `/projects/${encodeURIComponent(projectId)}/releases/${encodeURIComponent(releaseId)}/retire`,
      { method: 'POST', body: input },
    );
  },

  getProjectAutomation(projectId: string): Promise<ProjectAutomationDetailResponseDto> {
    return apiFetch<ProjectAutomationDetailResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/automation`,
    );
  },

  updateProjectAutomation(
    projectId: string,
    input: UpdateAutomationRuleInput,
  ): Promise<ProjectAutomationRuleDto> {
    return apiFetch<ProjectAutomationRuleDto>(
      `/projects/${encodeURIComponent(projectId)}/automation`,
      { method: 'POST', body: input },
    );
  },

  resumeProjectAutomation(
    projectId: string,
    input: ResumeAutomationRuleInput,
  ): Promise<ProjectAutomationRuleDto> {
    return apiFetch<ProjectAutomationRuleDto>(
      `/projects/${encodeURIComponent(projectId)}/automation/resume`,
      { method: 'POST', body: input },
    );
  },

  listNotifications(options?: {
    unreadOnly?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<NotificationListResponseDto> {
    const qs = new URLSearchParams();
    if (options?.unreadOnly) qs.set('unreadOnly', 'true');
    if (options?.cursor) qs.set('cursor', options.cursor);
    if (options?.limit) qs.set('limit', String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<NotificationListResponseDto>(`/notifications${suffix}`);
  },

  markNotificationRead(notificationId: string): Promise<UserNotificationDto> {
    return apiFetch<UserNotificationDto>(
      `/notifications/${encodeURIComponent(notificationId)}/read`,
      { method: 'POST', body: {} },
    );
  },

  markAllNotificationsRead(): Promise<{ updatedCount: number }> {
    return apiFetch<{ updatedCount: number }>('/notifications/read-all', {
      method: 'POST',
      body: {},
    });
  },

  getNotificationStreamUrl(): string {
    return `${API_BASE_URL}/notifications/stream`;
  },

  getProjectMonitoring(
    projectId: string,
    target: DeployTarget = 'LOCAL',
    range: MonitoringTimeRange = '1h',
  ): Promise<ProjectMonitoringResponseDto> {
    const qs = new URLSearchParams({ target, range });
    return apiFetch<ProjectMonitoringResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/monitoring?${qs.toString()}`,
    );
  },

  updateProjectCloudWatchPreferences(
    projectId: string,
    input: UpdateMonitoringPreferencesInput,
  ): Promise<CloudWatchMonitoringStatusDto> {
    return apiFetch<CloudWatchMonitoringStatusDto>(
      `/projects/${encodeURIComponent(projectId)}/monitoring/cloudwatch`,
      { method: 'POST', body: input },
    );
  },

  listProjectActivity(
    projectId: string,
    options?: { action?: string; outcome?: AuditOutcome; cursor?: string; limit?: number },
  ): Promise<AuditLogListResponseDto> {
    const qs = new URLSearchParams();
    if (options?.action) qs.set('action', options.action);
    if (options?.outcome) qs.set('outcome', options.outcome);
    if (options?.cursor) qs.set('cursor', options.cursor);
    if (options?.limit) qs.set('limit', String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<AuditLogListResponseDto>(
      `/projects/${encodeURIComponent(projectId)}/activity${suffix}`,
    );
  },

  getOperatorOverview(range: MonitoringTimeRange = '1h'): Promise<OperatorOverviewResponseDto> {
    return apiFetch<OperatorOverviewResponseDto>(
      `/operator/overview?range=${encodeURIComponent(range)}`,
    );
  },

  listPlatformAudit(options?: {
    projectId?: string;
    action?: string;
    outcome?: AuditOutcome;
    target?: DeployTarget;
    cursor?: string;
    limit?: number;
  }): Promise<AuditLogListResponseDto> {
    const qs = new URLSearchParams();
    if (options?.projectId) qs.set('projectId', options.projectId);
    if (options?.action) qs.set('action', options.action);
    if (options?.outcome) qs.set('outcome', options.outcome);
    if (options?.target) qs.set('target', options.target);
    if (options?.cursor) qs.set('cursor', options.cursor);
    if (options?.limit) qs.set('limit', String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<AuditLogListResponseDto>(`/operator/audit${suffix}`);
  },
};
