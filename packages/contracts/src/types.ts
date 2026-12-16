import type {
  AppFramework,
  DeploymentEventLevel,
  DeploymentRunStatus,
  DeployTarget,
  PreparedDeploymentStatus,
  Role,
} from './constants.js';

export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionResponseDto {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
}

export interface CsrfResponseDto {
  csrfToken: string;
}

export interface MessageResponseDto {
  message: string;
}

export interface ProjectDto {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectListResponseDto {
  projects: ProjectDto[];
}

export interface ApiFieldErrorDto {
  field: string;
  message: string;
}

export interface ApiErrorResponseDto {
  statusCode: number;
  code: string;
  message: string;
  errors?: ApiFieldErrorDto[];
  details?: Record<string, unknown>;
  timestamp: string;
  path: string;
}

export interface HealthLiveResponseDto {
  status: 'ok';
  service: string;
  timestamp: string;
}

export interface HealthReadyResponseDto {
  status: 'ready' | 'not_ready';
  service: string;
  timestamp: string;
  checks: {
    postgres: 'up' | 'down';
    redis: 'up' | 'down';
    queue: 'up' | 'down';
  };
}

export interface GitHubIntegrationStatusDto {
  configured: boolean;
  missing: string[];
  callbackUrl: string;
  userConnected: boolean;
  githubLogin: string | null;
}

export interface GitHubAuthorizeResponseDto {
  authorizeUrl: string;
}

export interface GitHubRepositorySummaryDto {
  installationId: string;
  githubRepoId: string;
  ownerLogin: string;
  repoName: string;
  fullName: string;
  htmlUrl: string;
  isPrivate: boolean;
  defaultBranch: string;
}

export interface GitHubRepositoryListResponseDto {
  repositories: GitHubRepositorySummaryDto[];
}

export interface GitHubBranchDto {
  name: string;
  commitSha: string;
  protected: boolean;
}

export interface GitHubBranchListResponseDto {
  branches: GitHubBranchDto[];
}

export interface ProjectRepositoryDto {
  id: string;
  projectId: string;
  installationId: string;
  githubRepoId: string;
  ownerLogin: string;
  repoName: string;
  fullName: string;
  htmlUrl: string;
  isPrivate: boolean;
  defaultBranch: string;
  selectedBranch: string;
  resolvedCommitSha: string;
  shaResolvedAt: string;
  updatedAt: string;
}

export interface ApplicationConfigDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  version: number;
  framework: AppFramework;
  repoRoot: string;
  buildCommand: string | null;
  outputDirectory: string | null;
  startCommand: string | null;
  containerPort: number | null;
  dockerfilePath: string | null;
  healthCheckPath: string | null;
  updatedAt: string;
}

export interface ProjectVariableDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  key: string;
  isSecret: boolean;
  value: string | null;
  maskedValue: string | null;
  version: number;
  updatedAt: string;
}

export interface ProjectConfigWorkspaceDto {
  target: DeployTarget;
  config: ApplicationConfigDto | null;
  variables: ProjectVariableDto[];
}

export interface PreparedVariableRefDto {
  key: string;
  isSecret: boolean;
  version: number;
}

export interface PreparedConfigSnapshotDto {
  framework: AppFramework;
  repoRoot: string;
  buildCommand: string | null;
  outputDirectory: string | null;
  startCommand: string | null;
  containerPort: number | null;
  dockerfilePath: string | null;
  healthCheckPath: string | null;
}

export interface PreparedDeploymentDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  status: PreparedDeploymentStatus;
  githubRepoId: string;
  repoFullName: string;
  branch: string;
  commitSha: string;
  configVersion: number;
  configSnapshot: PreparedConfigSnapshotDto;
  variableRefs: PreparedVariableRefDto[];
  createdAt: string;
}

export interface PreparedDeploymentListResponseDto {
  deployments: PreparedDeploymentDto[];
}

export interface DeploymentHandoffSummaryDto {
  handoffStatus: 'READY_FOR_BUILD';
  target: DeployTarget;
  framework: AppFramework;
  repoFullName: string;
  branch: string;
  commitSha: string;
  configVersion: number;
  variableCount: number;
  secretRefCount: number;
  installationVerified: boolean;
  commitVerified: boolean;
  validatedAt: string;
}

export interface DeploymentRunDto {
  id: string;
  projectId: string;
  preparedDeploymentId: string;
  retryOfRunId: string | null;
  target: DeployTarget;
  status: DeploymentRunStatus;
  githubRepoId: string;
  repoFullName: string;
  branch: string;
  commitSha: string;
  configVersion: number;
  configSnapshot: PreparedConfigSnapshotDto;
  variableRefs: PreparedVariableRefDto[];
  attemptNumber: number;
  maxAttempts: number;
  cancelRequestedAt: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  failureRetryable: boolean | null;
  handoffSummary: DeploymentHandoffSummaryDto | null;
  queuedAt: string;
  startedAt: string | null;
  readyForBuildAt: string | null;
  finishedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentEventDto {
  id: string;
  seq: number;
  deploymentRunId: string;
  type: string;
  level: DeploymentEventLevel;
  status: DeploymentRunStatus;
  attemptNumber: number;
  message: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface DeploymentRunListResponseDto {
  runs: DeploymentRunDto[];
}

export interface DeploymentRunDetailResponseDto {
  run: DeploymentRunDto;
  events: DeploymentEventDto[];
}
