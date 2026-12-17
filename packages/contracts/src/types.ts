import type {
  AppFramework,
  AppRuntimeState,
  AuditActorType,
  AuditDecision,
  AuditOutcome,
  AutomationTriggerStatus,
  BuildLogLevel,
  BuildStageName,
  BuildStageStatus,
  DeploymentEventLevel,
  DeploymentReleaseSource,
  DeploymentReleaseStatus,
  DeploymentRunStatus,
  DeployTarget,
  InfraEnvironmentStatus,
  InfraOperationStatus,
  InfraOperationType,
  InfraPlanApprovalStatus,
  InfraPlanIntent,
  MetricScope,
  MetricSource,
  MonitoringTimeRange,
  NotificationCategory,
  NotificationSeverity,
  PreparedDeploymentStatus,
  Role,
  RollbackEligibility,
  RuntimeDesiredState,
  RuntimeHealthStatus,
  RuntimeOperationStatus,
  RuntimeOperationType,
  RuntimeSlot,
  VulnerabilityPolicyOutcome,
  WebhookDeliveryOutcome,
} from './constants.js';
import type { AwsDemoInstanceType, InfraCostEstimateDto } from './infra-pricing.js';

export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  isOperator: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionResponseDto {
  user: UserDto;
  csrfToken: string;
  csrfCookieName?: string;
  expiresAt: string;
}

export interface CsrfResponseDto {
  csrfToken: string;
  csrfCookieName?: string;
}

export interface MessageResponseDto {
  message: string;
}

export interface ProjectSummaryDto {
  activeTarget: DeployTarget | null;
  observedState: AppRuntimeState | null;
  healthStatus: RuntimeHealthStatus | null;
  servingShortSha: string | null;
  servingReleaseMarker: string | null;
  applicationUrl: string | null;
  reachabilityStatus: string | null;
  latestRunStatus: DeploymentRunStatus | null;
  latestRunId: string | null;
  latestFailureSummary: string | null;
  repoFullName: string | null;
  branch: string | null;
}

export interface ProjectDto {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  summary?: ProjectSummaryDto;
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

export interface BuildAttemptDto {
  id: string;
  deploymentRunId: string;
  attemptNumber: number;
  correlationId: string;
  status: DeploymentRunStatus;
  jenkinsJobName: string;
  jenkinsQueueId: string | null;
  jenkinsBuildNumber: number | null;
  jenkinsBuildUrl: string | null;
  stagedBuildId: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  failureCode: string | null;
  failureMessage: string | null;
}

export interface BuildStageDto {
  id: string;
  deploymentRunId: string;
  buildAttemptId: string;
  stage: BuildStageName;
  orderIndex: number;
  status: BuildStageStatus;
  summary: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface BuildLogEntryDto {
  id: string;
  seq: number;
  deploymentRunId: string;
  buildAttemptId: string | null;
  stage: BuildStageName | null;
  level: BuildLogLevel;
  lineNumber: number;
  source: string;
  message: string;
  createdAt: string;
}

export interface BuildArtifactDto {
  id: string;
  projectId: string;
  deploymentRunId: string;
  buildAttemptId: string | null;
  preparedDeploymentId: string;
  githubRepoId: string;
  repoFullName: string;
  commitSha: string;
  buildAttemptNumber: number;
  framework: AppFramework;
  registryType: string;
  imageRepository: string;
  imageTag: string;
  imageReference: string;
  imageDigest: string;
  localImageId?: string | null;
  archiveChecksum?: string | null;
  sizeBytes: number;
  jenkinsBuildNumber: number | null;
  buildDurationMs: number;
  smokeTestStatus?: 'PASSED' | 'FAILED' | 'SKIPPED' | null;
  smokeTestHttpStatus?: number | null;
  smokeTestCheckedAt?: string | null;
  smokeTestSummary?: string | null;
  verifiedAt: string;
  retained: boolean;
  createdAt: string;
}

export interface VulnerabilityFindingSummaryDto {
  vulnerabilityId: string;
  packageName: string;
  severity: string;
  installedVersion: string;
  fixedVersion: string | null;
  title: string | null;
}

export interface VulnerabilityScanResultDto {
  id: string;
  deploymentRunId: string;
  buildAttemptId: string | null;
  artifactId: string | null;
  scannerName: string;
  scannerVersion: string;
  dbUpdatedAt?: string | null;
  dbFreshness?: string | null;
  scannedAt: string;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  unknownCount: number;
  policyOutcome: VulnerabilityPolicyOutcome;
  policySummary: string;
  findings: VulnerabilityFindingSummaryDto[];
  infrastructureError: string | null;
  createdAt: string;
}

export interface BuildServiceStatusDto {
  jenkinsConfigured: boolean;
  jenkinsAvailable: boolean;
  jenkinsMessage: string;
  registryAvailable: boolean;
  buildkitConfigured: boolean;
  executionAuthorizedForRepo?: boolean;
  executionPolicyReason?: string | null;
  trustedRepositories: string[];
  runtimeRunnerAvailable?: boolean;
  appGatewayAvailable?: boolean;
  appGatewayPort?: number;
}

export interface TrustedRepositoryDto {
  id: string;
  repoFullName: string;
  githubRepoId: string | null;
  enabled: boolean;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentRunDto {
  id: string;
  projectId: string;
  preparedDeploymentId: string;
  retryOfRunId: string | null;
  correlationId: string | null;
  autoStartBuild: boolean;
  deployAfterBuild?: boolean;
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
  buildAttemptNumber: number;
  maxAttempts: number;
  cancelRequestedAt: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  failureRetryable: boolean | null;
  handoffSummary: DeploymentHandoffSummaryDto | null;
  jenkinsJobName: string | null;
  jenkinsQueueId: string | null;
  jenkinsBuildNumber: number | null;
  jenkinsBuildUrl: string | null;
  queuedAt: string;
  startedAt: string | null;
  readyForBuildAt: string | null;
  buildStartedAt: string | null;
  buildFinishedAt: string | null;
  imageReadyAt: string | null;
  deployStartedAt?: string | null;
  runningAt?: string | null;
  timedOutAt: string | null;
  finishedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestArtifact?: BuildArtifactDto | null;
  latestScan?: VulnerabilityScanResultDto | null;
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
  stages: BuildStageDto[];
  buildAttempts: BuildAttemptDto[];
  latestArtifact: BuildArtifactDto | null;
  latestScan: VulnerabilityScanResultDto | null;
  logs: BuildLogEntryDto[];
}

export interface DeploymentRunLogsResponseDto {
  logs: BuildLogEntryDto[];
}

export type AwsReachabilityStatus =
  | 'UNVERIFIED'
  | 'CLOSED_INGRESS'
  | 'UNVERIFIED_EXTERNAL'
  | 'VERIFIED'
  | 'STALE_IP'
  | 'HOST_STOPPED'
  | 'UNREACHABLE';

export interface AwsRuntimeCapabilityDto {
  awsInfraEnabled: boolean;
  awsRuntimeEnabled: boolean;
  runtimeProfileConfigured: boolean;
  workerAlive: boolean;
  workerHeartbeatAt: string | null;
  defaultRegion: string;
  canDeployToAws: boolean;
  setupRequirements: string[];
}

export interface AwsArtifactPublicationDto {
  id: string;
  projectId: string;
  artifactId: string;
  infraEnvironmentId: string;
  sourceRegistry: string;
  sourceImageRef: string;
  sourceImageDigest: string;
  ecrRegistry: string;
  ecrRepositoryName: string;
  ecrRepositoryUrl: string;
  destinationTag: string;
  destinationDigest: string;
  destinationImageRef: string;
  sourcePlatformDigest: string | null;
  configDigest: string | null;
  architecture: string;
  os: string;
  mediaType: string;
  sizeBytes: number;
  reusedExisting: boolean;
  status: string;
  verifiedAt: string;
  createdAt: string;
}

export interface PendingAwsDeploymentDto {
  id: string;
  projectId: string;
  preparedDeploymentId: string;
  infraEnvironmentId: string;
  linkedInfraPlanId: string | null;
  linkedInfraOperationId: string | null;
  desiredConfigVersion: number;
  snapshotCommitSha: string;
  snapshotConfigVersion: number;
  status: 'WAITING_FOR_INFRA' | 'RESUMED' | 'BLOCKED' | 'CANCELLED' | string;
  blockedReason: string | null;
  resumedDeploymentRunId: string | null;
  resumedRuntimeOperationId: string | null;
  resumedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type EcrImageOwnershipStatus =
  | 'ACTIVE_RUNTIME'
  | 'PRIOR_RECOVERY'
  | 'OWNED_RETAINED'
  | 'UNRECOGNIZED';

export interface EcrImageInventoryItemDto {
  imageDigest: string;
  imageTags: string[];
  pushedAt: string | null;
  imageSizeBytes: number;
  ownership: EcrImageOwnershipStatus;
  protected: boolean;
  protectionReason: string | null;
  publicationId: string | null;
  artifactId: string | null;
  commitSha: string | null;
}

export interface EcrImageInventoryResponseDto {
  repositoryName: string;
  repositoryUrl: string;
  images: EcrImageInventoryItemDto[];
  checkedAt: string;
}

export interface ApplicationRuntimeDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  routeHostname: string;
  routePort: number;
  applicationUrl: string;
  desiredState: RuntimeDesiredState;
  observedState: AppRuntimeState;
  activeDeploymentRunId: string | null;
  activeArtifactId: string | null;
  activePreparedDeploymentId: string | null;
  activeRepoFullName: string | null;
  activeBranch: string | null;
  activeCommitSha: string | null;
  activeFramework: AppFramework | null;
  activeImageDigest: string | null;
  activeImageReference: string | null;
  activeConfigVersion: number | null;
  activeGeneration: number;
  nextGeneration: number;
  activeSlot?: RuntimeSlot | null;
  servingReleaseId?: string | null;
  previousHealthyReleaseId?: string | null;
  candidateSlot?: RuntimeSlot | null;
  candidateGeneration?: number | null;
  routeGeneration?: number;
  routeVerifiedAt?: string | null;
  routeObservationStatus?: string | null;
  autoRecoveryCount?: number;
  lastRecoveryAt?: string | null;
  lastRecoveryReason?: string | null;
  lastAttemptOutcome?: string | null;
  currentContainerId: string | null;
  currentContainerName: string | null;
  currentNetworkName: string | null;
  internalPort: number | null;
  healthCheckPath: string | null;
  healthStatus: RuntimeHealthStatus;
  lastHealthHttpStatus: number | null;
  lastHealthCheckedAt: string | null;
  lastHealthError: string | null;
  lastDeployedAt: string | null;
  stoppedAt: string | null;
  removedAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  infraEnvironmentId?: string | null;
  awsAccountIdMasked?: string | null;
  awsRegion?: string | null;
  ec2InstanceId?: string | null;
  publicIp?: string | null;
  ecrRepositoryUrl?: string | null;
  activeReleaseMarker?: string | null;
  reachabilityStatus?: AwsReachabilityStatus | string | null;
  reachabilityCheckedAt?: string | null;
  reachabilityError?: string | null;
  allowedIngressCidr?: string | null;
  ssmDocumentName?: string | null;
  lastCommandId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeOperationDto {
  id: string;
  runtimeId: string;
  projectId: string;
  target: DeployTarget;
  type: RuntimeOperationType;
  status: RuntimeOperationStatus;
  correlationId: string;
  preparedDeploymentId: string | null;
  deploymentRunId: string | null;
  artifactId: string | null;
  targetGeneration: number | null;
  phase: string | null;
  slot?: RuntimeSlot | null;
  expectedGeneration?: number | null;
  sourceReleaseId?: string | null;
  targetReleaseId?: string | null;
  reason?: string | null;
  triggerSource?: DeploymentReleaseSource;
  triggeredByDeliveryId?: string | null;
  webhookIntentId?: string | null;
  recoveredByOperationId?: string | null;
  stabilizationPassed?: number;
  stabilizationFailed?: number;
  drainTimedOut?: boolean;
  cancelRequestedAt: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  infraEnvironmentId?: string | null;
  ec2InstanceId?: string | null;
  ssmDocumentName?: string | null;
  ssmCommandId?: string | null;
  ssmInvocationStatus?: string | null;
  commandDeadlineAt?: string | null;
  awsArtifactPublicationId?: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeOperationEventDto {
  id: string;
  seq: number;
  runtimeId: string;
  runtimeOperationId: string;
  type: string;
  level: DeploymentEventLevel;
  status: RuntimeOperationStatus;
  phase: string | null;
  message: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface RuntimeLogEntryDto {
  id: string;
  seq: number;
  runtimeId: string;
  generation: number;
  containerName: string;
  stream: 'stdout' | 'stderr' | string;
  lineNumber: number;
  message: string;
  loggedAt: string;
  createdAt: string;
}

export interface LocalRuntimeDetailResponseDto {
  runtime: ApplicationRuntimeDto | null;
  activeOperation: RuntimeOperationDto | null;
  recentOperations: RuntimeOperationDto[];
  events: RuntimeOperationEventDto[];
  logs: RuntimeLogEntryDto[];
  runtimeRunnerAvailable: boolean;
  appGatewayAvailable: boolean;
  appGatewayPort: number;
  awsCapability?: AwsRuntimeCapabilityDto;
  infraEnvironment?: InfraEnvironmentDto | null;
  pendingAwsDeployment?: PendingAwsDeploymentDto | null;
  latestAwsPublication?: AwsArtifactPublicationDto | null;
  servingRelease?: DeploymentReleaseDto | null;
  previousHealthyRelease?: DeploymentReleaseDto | null;
}

export interface DeploymentReleaseDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  source: DeploymentReleaseSource;
  status: DeploymentReleaseStatus;
  rollbackEligibility: RollbackEligibility;
  slot: RuntimeSlot | null;
  generation: number;
  releaseMarker: string;
  preparedDeploymentId: string | null;
  deploymentRunId: string | null;
  artifactId: string | null;
  runtimeOperationId: string | null;
  awsPublicationId: string | null;
  infraEnvironmentId: string | null;
  repoFullName: string;
  branch: string;
  commitSha: string;
  framework: AppFramework;
  configVersion: number;
  internalPort: number;
  healthCheckPath: string;
  imageRepository: string | null;
  imageDigest: string;
  imageReference: string;
  containerName: string | null;
  smokeVerified: boolean;
  scanVerified: boolean;
  parentReleaseId: string | null;
  recoveredToReleaseId: string | null;
  triggerDeliveryId: string | null;
  webhookIntentId: string | null;
  failureClassification: string | null;
  failureReason: string | null;
  lastHealthHttpStatus: number | null;
  lastHealthCheckedAt: string | null;
  activatedAt: string | null;
  supersededAt: string | null;
  durationMs: number | null;
  retiredAt: string | null;
  retiredReason: string | null;
  rollbackBlockedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReleaseHistoryResponseDto {
  servingRelease: DeploymentReleaseDto | null;
  releases: DeploymentReleaseDto[];
  nextCursor: string | null;
  totalCount: number;
}

export interface ProjectAutomationRuleDto {
  id: string;
  projectId: string;
  target: DeployTarget;
  enabled: boolean;
  paused: boolean;
  pauseReason: string | null;
  pausedAt: string | null;
  repoFullName: string | null;
  githubRepoId: string | null;
  installationId: string | null;
  branch: string;
  approvedConfigVersion: number | null;
  awsOperatorOptIn: boolean;
  consentVersion: number;
  consentedAt: string | null;
  lastDeliveryId: string | null;
  lastDeliveryOutcome: string | null;
  lastDeliveryReason: string | null;
  lastDeliveryAt: string | null;
  version: number;
  webhookConfigured: boolean;
  updatedAt: string;
}

export interface WebhookDeliveryReceiptDto {
  id: string;
  deliveryGuid: string;
  eventType: string;
  repoFullName: string | null;
  ref: string | null;
  afterSha: string | null;
  forced: boolean;
  outcome: WebhookDeliveryOutcome;
  reason: string | null;
  receivedAt: string;
  processedAt: string | null;
  intentStatus: AutomationTriggerStatus | null;
  deploymentRunId: string | null;
}

export interface ProjectAutomationDetailResponseDto {
  webhookConfigured: boolean;
  rules: ProjectAutomationRuleDto[];
  recentDeliveries: WebhookDeliveryReceiptDto[];
}

export type ProjectRuntimeDetailResponseDto = LocalRuntimeDetailResponseDto;

export interface RuntimeLogsResponseDto {
  logs: RuntimeLogEntryDto[];
}

export interface DeployFromPreparedResponseDto {
  run: DeploymentRunDto;
  operation: RuntimeOperationDto;
  runtime: ApplicationRuntimeDto;
}

export interface RuntimeOperationResponseDto {
  runtime: ApplicationRuntimeDto;
  operation: RuntimeOperationDto;
}

export type InfraPlanChangeAction = 'create' | 'update' | 'delete' | 'replace' | 'read' | 'no-op';

export interface InfraPlannedResourceChangeDto {
  address: string;
  resourceType: string;
  name: string;
  action: InfraPlanChangeAction;
  replaceOrder?: 'destroy-then-create' | 'create-then-destroy';
  beforeSummary: Record<string, string | number | boolean | null>;
  afterSummary: Record<string, string | number | boolean | null>;
  sensitiveKeysRedacted: string[];
  unknownAfterKeys: string[];
}

export interface InfraPlanChangeSummaryDto {
  counts: {
    create: number;
    update: number;
    replace: number;
    delete: number;
    read: number;
    noOp: number;
  };
  resources: InfraPlannedResourceChangeDto[];
  truncated: boolean;
}

export type InfraRiskFlagCode =
  | 'REPLACEMENT_DOWNTIME'
  | 'DESTRUCTIVE_DELETE'
  | 'PUBLIC_IPV4_EXPOSURE'
  | 'PERMISSION_EXPANSION'
  | 'UNKNOWN_CHANGE_VALUE'
  | 'RETAINED_RESOURCES';

export interface InfraRiskFlagDto {
  code: InfraRiskFlagCode;
  severity: 'INFO' | 'WARN' | 'HIGH';
  title: string;
  detail: string;
}

export interface InfraEnvironmentConfigDto {
  environmentName: 'aws-demo';
  region: 'ap-south-1';
  availabilityZone: string;
  instanceType: AwsDemoInstanceType;
  vpcCidr: string;
  publicSubnetCidr: string;
  rootVolumeSizeGb: number;
  rootVolumeDeleteOnTermination: boolean;
  assignPublicIp: boolean;
  enableEcr: boolean;
  appIngressCidr?: string | null;
  appHttpDemoAcknowledged?: boolean;
  instanceProfileName: string;
  pinnedAmiId: string | null;
  estimatedDemoHours: number;
  enableCloudWatchLogs?: boolean;
  cloudWatchLogRetentionDays?: number;
  preflightAcknowledgements: {
    confirmedAccountAndBilling: boolean;
    confirmedServiceQuotas: boolean;
    acknowledgedCostAndUnknowns: boolean;
    operatorNotes: string;
  };
}

export interface InfraObservedResourcesDto {
  accountId: string;
  region: string;
  vpcId: string | null;
  subnetId: string | null;
  availabilityZone: string | null;
  internetGatewayId: string | null;
  routeTableId: string | null;
  securityGroupId: string | null;
  securityGroupIngressCount: number | null;
  instanceId: string | null;
  instanceType: string | null;
  instanceState: string | null;
  instanceSystemStatus: string | null;
  instanceStatusCheck: string | null;
  amiId: string | null;
  privateIp: string | null;
  publicIp: string | null;
  rootVolumeId: string | null;
  rootVolumeEncrypted: boolean | null;
  instanceProfileName: string | null;
  instanceProfileArn: string | null;
  ssmPingStatus: string | null;
  ssmLastPingDateTime: string | null;
  ecrRepositoryName: string | null;
  ecrRepositoryArn: string | null;
  ecrRepositoryUrl: string | null;
  appIngressCidr?: string | null;
  ssmDocumentName?: string | null;
  bootstrapVerified?: boolean | null;
  bootstrapVersion?: string | null;
  ssmAgentVersion?: string | null;
  dockerVersion?: string | null;
  nginxVersion?: string | null;
  imdsBlockedVerified?: boolean | null;
  bootstrapError?: string | null;
  consoleLinks: {
    vpc: string | null;
    ec2Instance: string | null;
    ssmManagedNodes: string | null;
    iamRoles: string | null;
    stateBucket: string | null;
    ecrRepository: string | null;
  };
}

export type InfraResidualStatus = 'REMOVED' | 'RETAINED' | 'UNKNOWN' | 'NOT_APPLICABLE';

export interface InfraResidualItemDto {
  category: string;
  resourceIdOrName: string;
  status: InfraResidualStatus;
  billingImpact: string;
  notes: string;
}

export interface InfraCapabilityDto {
  awsEnabled: boolean;
  defaultRegion: string;
  allowedRegions: string[];
  activeEnvironmentCap: number;
  activeEnvironmentCount: number;
  backendConfigured: boolean;
  stateBucketMasked: string | null;
  planProfileConfigured: boolean;
  applyProfileConfigured: boolean;
  canRequestPlan: boolean;
  canApprove: boolean;
  operatorPolicySummary: string;
  setupRequirements: string[];
  pricingRetrievedDate: string;
}

export interface InfraEnvironmentDto {
  id: string;
  projectId: string;
  provider: 'AWS';
  environmentName: string;
  stackId: string;
  status: InfraEnvironmentStatus;
  accountIdMasked: string | null;
  region: string;
  availabilityZone: string | null;
  desiredConfigVersion: number;
  desiredConfig: InfraEnvironmentConfigDto | null;
  backendBucketMasked: string | null;
  backendKey: string | null;
  backendRegion: string | null;
  stateLineage: string | null;
  stateSerial: number | null;
  sourceHash: string | null;
  lockfileHash: string | null;
  verifiedAccountIdMasked: string | null;
  verifiedRegion: string | null;
  verifiedAt: string | null;
  observedResources: InfraObservedResourcesDto | null;
  driftDetected: boolean;
  lastDriftCheckedAt: string | null;
  lastPlanAt: string | null;
  lastAppliedAt: string | null;
  destroyedAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastResidualReport: InfraResidualItemDto[] | null;
  cloudwatchMetricsEnabled?: boolean;
  cloudwatchLogsEnabled?: boolean;
  cloudwatchLogGroupName?: string | null;
  cloudwatchLogRetentionDays?: number | null;
  cloudwatchLastExportAt?: string | null;
  cloudwatchLastExportError?: string | null;
  cloudwatchMetricsLastAt?: string | null;
  cloudwatchMetricsLastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InfraPlanDto {
  id: string;
  environmentId: string;
  projectId: string;
  intent: InfraPlanIntent;
  approvalStatus: InfraPlanApprovalStatus;
  isDestroyPlan: boolean;
  accountIdMasked: string;
  region: string;
  desiredConfigVersion: number;
  normalizedInputs: InfraEnvironmentConfigDto;
  planSha256: string;
  sourceHash: string;
  lockfileHash: string;
  terraformVersion: string;
  providerVersion: string;
  stateLineage: string | null;
  stateSerial: number | null;
  changeSummary: InfraPlanChangeSummaryDto;
  riskFlags: InfraRiskFlagDto[];
  costEstimate: InfraCostEstimateDto;
  hasChanges: boolean;
  expiresAt: string;
  approvedByUserId: string | null;
  approvedByDisplayName: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  rejectedByUserId: string | null;
  rejectedByDisplayName: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  consumedAt: string | null;
  createdAt: string;
}

export interface InfraOperationDto {
  id: string;
  environmentId: string;
  projectId: string;
  planId: string | null;
  type: InfraOperationType;
  status: InfraOperationStatus;
  correlationId: string;
  phase: string | null;
  attemptNumber: number;
  cancelRequestedAt: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InfraOperationEventDto {
  id: string;
  seq: number;
  environmentId: string;
  operationId: string | null;
  type: string;
  level: DeploymentEventLevel;
  status: InfraOperationStatus | null;
  environmentStatus: InfraEnvironmentStatus | null;
  phase: string | null;
  message: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface InfraEnvironmentDetailResponseDto {
  capability: InfraCapabilityDto;
  environment: InfraEnvironmentDto | null;
  activeOperation: InfraOperationDto | null;
  pendingPlan: InfraPlanDto | null;
  recentPlans: InfraPlanDto[];
  recentOperations: InfraOperationDto[];
  events: InfraOperationEventDto[];
  previewCostEstimate: InfraCostEstimateDto;
}

export interface InfraOperationResponseDto {
  environment: InfraEnvironmentDto;
  operation: InfraOperationDto;
}

export interface AuditLogDto {
  id: string;
  seq: number;
  occurredAt: string;
  actorUserId: string | null;
  actorType: AuditActorType;
  actorLabel: string;
  projectId: string | null;
  projectName: string | null;
  target: DeployTarget | null;
  environmentId: string | null;
  action: string;
  decision: AuditDecision;
  outcome: AuditOutcome;
  reasonCode: string | null;
  summary: string;
  correlationId: string;
  metadata: Record<string, unknown> | null;
}

export interface AuditLogListResponseDto {
  items: AuditLogDto[];
  nextCursor: string | null;
  totalCount: number;
}

export interface UserNotificationDto {
  id: string;
  userId: string;
  projectId: string | null;
  deploymentRunId: string | null;
  runtimeOperationId: string | null;
  infraOperationId: string | null;
  severity: NotificationSeverity;
  category: NotificationCategory;
  title: string;
  message: string;
  linkPath: string | null;
  readAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface NotificationListResponseDto {
  unreadCount: number;
  items: UserNotificationDto[];
  nextCursor: string | null;
}

export interface ProjectMetricSampleDto {
  id: string;
  target: DeployTarget;
  source: MetricSource;
  metricScope: MetricScope;
  generation: number | null;
  slot: RuntimeSlot | null;
  releaseMarker: string | null;
  cpuPercent: number | null;
  memoryUsedBytes: string | null;
  memoryLimitBytes: string | null;
  networkInBytes: number | null;
  networkOutBytes: number | null;
  healthOk: boolean | null;
  healthHttpStatus: number | null;
  restartCount: number | null;
  statusCheckFailed: boolean | null;
  observedAt: string;
  intervalSec: number;
}

export interface MonitoringReleaseMarkerDto {
  releaseId: string;
  generation: number;
  slot: RuntimeSlot | null;
  releaseMarker: string;
  shortSha: string;
  status: DeploymentReleaseStatus;
  source: DeploymentReleaseSource;
  occurredAt: string;
}

export interface CloudWatchMonitoringStatusDto {
  metricsOptInEnvEnabled: boolean;
  logsOptInEnvEnabled: boolean;
  environmentMetricsEnabled: boolean;
  environmentLogsEnabled: boolean;
  logGroupName: string | null;
  logRetentionDays: number | null;
  lastExportSeq: number;
  lastExportAt: string | null;
  lastExportError: string | null;
  lastMetricsAt: string | null;
  lastMetricsError: string | null;
  consoleLogsUrl: string | null;
  consoleMetricsUrl: string | null;
}

export interface ProjectMonitoringResponseDto {
  projectId: string;
  target: DeployTarget;
  range: MonitoringTimeRange;
  monitoringState: 'COLLECTING' | 'PAUSED_STOPPED' | 'NO_DATA' | 'UNAVAILABLE' | 'CLOUDWATCH_DISABLED' | 'CLOUDWATCH_ERROR';
  monitoringMessage: string;
  servingRelease: DeploymentReleaseDto | null;
  latestAttemptRun: DeploymentRunDto | null;
  runtime: ApplicationRuntimeDto | null;
  uptimeSeconds: number | null;
  consecutiveHealthFailures: number;
  restartCount: number;
  samples: ProjectMetricSampleDto[];
  releaseMarkers: MonitoringReleaseMarkerDto[];
  recentIncidents: AuditLogDto[];
  cloudwatch: CloudWatchMonitoringStatusDto;
  collectedAt: string;
}

export type WorkerHealthState = 'DISABLED' | 'NOT_CONFIGURED' | 'STARTING' | 'HEALTHY' | 'STALE' | 'OFFLINE';

export interface WorkerHealthSummaryDto {
  name: 'worker' | 'infra-worker' | 'aws-runtime-worker';
  label: string;
  enabled: boolean;
  state: WorkerHealthState;
  lastHeartbeatAt: string | null;
  ageSeconds: number | null;
  currentJobName: string | null;
  currentJobId: string | null;
  detail: string;
}

export interface QueueHealthMetricsDto {
  queueName: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  oldestWaitingAgeSeconds: number | null;
}

export interface ApiLatencyStatsDto {
  range: MonitoringTimeRange;
  sampleCount: number;
  errorCount: number;
  errorRatePercent: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  topSlowRoutes: Array<{
    routeTemplate: string;
    sampleCount: number;
    errorCount: number;
    p95Ms: number | null;
  }>;
}

export interface DeploymentPeriodStatsDto {
  range: MonitoringTimeRange;
  target: DeployTarget;
  totalAttempts: number;
  succeededCount: number;
  failedCount: number;
  cancelledCount: number;
  rolledBackOrRecoveredCount: number;
  failureRatePercent: number | null;
  avgDurationMs: number | null;
}

export interface OperatorOverviewResponseDto {
  range: MonitoringTimeRange;
  generatedAt: string;
  apiHealth: {
    status: 'ready' | 'not_ready';
    postgres: 'up' | 'down';
    redis: 'up' | 'down';
    queue: 'up' | 'down';
  };
  apiLatency: ApiLatencyStatsDto;
  workers: WorkerHealthSummaryDto[];
  queues: QueueHealthMetricsDto[];
  infrastructureSummary: {
    readyEnvironments: number;
    awaitingApprovalPlans: number;
    driftedEnvironments: number;
    activeOperations: number;
    needsReconciliation: number;
  };
  deploymentStats: DeploymentPeriodStatsDto[];
  cloudwatchSummary: {
    metricsEnvEnabled: boolean;
    logsEnvEnabled: boolean;
    environmentsExportingCount: number;
    environmentsWithErrors: number;
  };
}
