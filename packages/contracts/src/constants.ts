export const ROLE_VALUES = ['ADMINISTRATOR', 'DEVELOPER'] as const;
export type Role = (typeof ROLE_VALUES)[number];

export const APP_FRAMEWORK_VALUES = ['REACT_VITE', 'NODE_SERVICE', 'DOCKERFILE'] as const;
export type AppFramework = (typeof APP_FRAMEWORK_VALUES)[number];

export const DEPLOY_TARGET_VALUES = ['LOCAL', 'AWS'] as const;
export type DeployTarget = (typeof DEPLOY_TARGET_VALUES)[number];

export const PREPARED_DEPLOYMENT_STATUS_VALUES = ['PREPARED'] as const;
export type PreparedDeploymentStatus = (typeof PREPARED_DEPLOYMENT_STATUS_VALUES)[number];

export const DEPLOYMENT_RUN_STATUS_VALUES = [
  'QUEUED',
  'VALIDATING',
  'READY_FOR_BUILD',
  'BUILD_QUEUED',
  'BUILDING',
  'SCANNING',
  'IMAGE_READY',
  'STARTING',
  'HEALTH_CHECKING',
  'ROUTING',
  'RUNNING',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export type DeploymentRunStatus = (typeof DEPLOYMENT_RUN_STATUS_VALUES)[number];

export const ACTIVE_DEPLOYMENT_RUN_STATUSES: readonly DeploymentRunStatus[] = [
  'QUEUED',
  'VALIDATING',
  'BUILD_QUEUED',
  'BUILDING',
  'SCANNING',
  'STARTING',
  'HEALTH_CHECKING',
  'ROUTING',
];

export const TERMINAL_DEPLOYMENT_RUN_STATUSES: readonly DeploymentRunStatus[] = [
  'IMAGE_READY',
  'RUNNING',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
];

export const DEPLOYMENT_RUN_STATUS_LABELS: Record<DeploymentRunStatus, string> = {
  QUEUED: 'Queued',
  VALIDATING: 'Validating',
  READY_FOR_BUILD: 'Ready for build',
  BUILD_QUEUED: 'Build queued',
  BUILDING: 'Building',
  SCANNING: 'Scanning',
  IMAGE_READY: 'Image ready',
  STARTING: 'Starting',
  HEALTH_CHECKING: 'Health checking',
  ROUTING: 'Routing',
  RUNNING: 'Running',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  TIMED_OUT: 'Timed out',
};

export const APP_RUNTIME_STATE_VALUES = [
  'NOT_DEPLOYED',
  'DEPLOYING',
  'STARTING',
  'HEALTH_CHECKING',
  'ROUTING',
  'RUNNING',
  'STOPPED',
  'UNHEALTHY',
  'FAILED',
  'REMOVED',
  'RECOVERING',
] as const;
export type AppRuntimeState = (typeof APP_RUNTIME_STATE_VALUES)[number];

export const APP_RUNTIME_STATE_LABELS: Record<AppRuntimeState, string> = {
  NOT_DEPLOYED: 'Not deployed',
  DEPLOYING: 'Deploying',
  STARTING: 'Starting',
  HEALTH_CHECKING: 'Health checking',
  ROUTING: 'Routing',
  RUNNING: 'Running',
  STOPPED: 'Stopped',
  UNHEALTHY: 'Unhealthy',
  FAILED: 'Failed',
  REMOVED: 'Removed',
  RECOVERING: 'Restoring previous release',
};

export const RUNTIME_SLOT_VALUES = ['BLUE', 'GREEN'] as const;
export type RuntimeSlot = (typeof RUNTIME_SLOT_VALUES)[number];

export const DEPLOYMENT_RELEASE_SOURCE_VALUES = [
  'MANUAL',
  'GITHUB_PUSH',
  'ROLLBACK',
  'AUTO_RECOVERY',
] as const;
export type DeploymentReleaseSource = (typeof DEPLOYMENT_RELEASE_SOURCE_VALUES)[number];

export const DEPLOYMENT_RELEASE_STATUS_VALUES = [
  'ACTIVE',
  'RETAINED',
  'ROLLED_BACK',
  'FAILED_BEFORE_SWITCH',
  'FAILED_AFTER_SWITCH',
  'RETIRED',
] as const;
export type DeploymentReleaseStatus = (typeof DEPLOYMENT_RELEASE_STATUS_VALUES)[number];

export const ROLLBACK_ELIGIBILITY_VALUES = [
  'ELIGIBLE',
  'RETIRED',
  'EXPIRED',
  'INCOMPATIBLE',
] as const;
export type RollbackEligibility = (typeof ROLLBACK_ELIGIBILITY_VALUES)[number];

export const WEBHOOK_DELIVERY_OUTCOME_VALUES = [
  'ACCEPTED',
  'IGNORED',
  'BLOCKED',
  'DUPLICATE',
  'SUPERSEDED',
  'FAILED',
] as const;
export type WebhookDeliveryOutcome = (typeof WEBHOOK_DELIVERY_OUTCOME_VALUES)[number];

export const AUTOMATION_TRIGGER_STATUS_VALUES = [
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'SUPERSEDED',
  'BLOCKED',
] as const;
export type AutomationTriggerStatus = (typeof AUTOMATION_TRIGGER_STATUS_VALUES)[number];

export const RUNTIME_DESIRED_STATE_VALUES = ['RUNNING', 'STOPPED', 'REMOVED'] as const;
export type RuntimeDesiredState = (typeof RUNTIME_DESIRED_STATE_VALUES)[number];

export const RUNTIME_OPERATION_TYPE_VALUES = [
  'DEPLOY',
  'START',
  'STOP',
  'RESTART',
  'REDEPLOY',
  'REMOVE',
  'REFRESH',
  'ROLLBACK',
  'AUTO_RECOVER',
] as const;
export type RuntimeOperationType = (typeof RUNTIME_OPERATION_TYPE_VALUES)[number];

export const RUNTIME_OPERATION_TYPE_LABELS: Record<RuntimeOperationType, string> = {
  DEPLOY: 'Deploy',
  START: 'Start',
  STOP: 'Stop',
  RESTART: 'Restart',
  REDEPLOY: 'Redeploy',
  REMOVE: 'Remove application',
  REFRESH: 'Refresh status',
  ROLLBACK: 'Manual rollback',
  AUTO_RECOVER: 'Automatic recovery',
};

export const RUNTIME_OPERATION_STATUS_VALUES = [
  'QUEUED',
  'IN_PROGRESS',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export type RuntimeOperationStatus = (typeof RUNTIME_OPERATION_STATUS_VALUES)[number];

export const RUNTIME_OPERATION_STATUS_LABELS: Record<RuntimeOperationStatus, string> = {
  QUEUED: 'Queued',
  IN_PROGRESS: 'In progress',
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  TIMED_OUT: 'Timed out',
};

export const RUNTIME_HEALTH_STATUS_VALUES = ['UNKNOWN', 'HEALTHY', 'UNHEALTHY'] as const;
export type RuntimeHealthStatus = (typeof RUNTIME_HEALTH_STATUS_VALUES)[number];

export const BUILD_STAGE_NAME_VALUES = [
  'SOURCE_RETRIEVAL',
  'DEPENDENCY_INSTALL',
  'TESTS',
  'APP_BUILD',
  'IMAGE_GENERATION',
  'VULNERABILITY_SCAN',
  'SMOKE_TEST',
  'ARTIFACT_REGISTRATION',
] as const;
export type BuildStageName = (typeof BUILD_STAGE_NAME_VALUES)[number];

export const BUILD_STAGE_LABELS: Record<BuildStageName, string> = {
  SOURCE_RETRIEVAL: 'Source retrieval',
  DEPENDENCY_INSTALL: 'Dependency installation',
  TESTS: 'Tests',
  APP_BUILD: 'Application build',
  IMAGE_GENERATION: 'Image generation',
  VULNERABILITY_SCAN: 'Vulnerability scanning',
  SMOKE_TEST: 'Smoke test',
  ARTIFACT_REGISTRATION: 'Artifact registration',
};

export const BUILD_STAGE_STATUS_VALUES = [
  'PENDING',
  'RUNNING',
  'SUCCEEDED',
  'SKIPPED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export type BuildStageStatus = (typeof BUILD_STAGE_STATUS_VALUES)[number];

export const BUILD_STAGE_STATUS_LABELS: Record<BuildStageStatus, string> = {
  PENDING: 'Pending',
  RUNNING: 'Running',
  SUCCEEDED: 'Succeeded',
  SKIPPED: 'Skipped',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  TIMED_OUT: 'Timed out',
};

export const VULNERABILITY_POLICY_OUTCOME_VALUES = [
  'PASSED',
  'FAILED_POLICY',
  'SCANNER_ERROR',
] as const;
export type VulnerabilityPolicyOutcome = (typeof VULNERABILITY_POLICY_OUTCOME_VALUES)[number];

export const BUILD_LOG_LEVEL_VALUES = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const;
export type BuildLogLevel = (typeof BUILD_LOG_LEVEL_VALUES)[number];

export const DEPLOYMENT_EVENT_LEVEL_VALUES = ['INFO', 'WARN', 'ERROR'] as const;
export type DeploymentEventLevel = (typeof DEPLOYMENT_EVENT_LEVEL_VALUES)[number];

export const DEPLOYMENT_QUEUE_NAME = 'deployforge-deployments';
export const INFRA_QUEUE_NAME = 'deployforge-infra';
export const AWS_RUNTIME_QUEUE_NAME = 'deployforge-aws-runtime';
export const DEPLOYMENT_VALIDATE_JOB_NAME = 'validate-deployment';
export const DEPLOYMENT_EXECUTE_BUILD_JOB_NAME = 'execute-build';
export const GITHUB_PUSH_INTENT_JOB_NAME = 'process-github-push-intent';
export const RUNTIME_OPERATION_JOB_NAME = 'runtime-operation';
export const AWS_RUNTIME_OPERATION_JOB_NAME = 'aws-runtime-operation';
export const INFRA_OPERATION_JOB_NAME = 'infra-operation';
export const AWS_RUNTIME_WORKER_HEARTBEAT_KEY = 'deployforge:aws-runtime-worker:heartbeat';
export const AWS_RUNTIME_MIN_SSM_AGENT_VERSION = '3.3.2746.0';
export const DEPLOYMENT_RUN_EVENTS_CHANNEL = 'deployforge:run-events';
export const DEPLOYMENT_RUNTIME_EVENTS_CHANNEL = 'deployforge:runtime-events';
export const INFRA_ENVIRONMENT_EVENTS_CHANNEL = 'deployforge:infra-events';
export const JENKINS_APPLICATION_BUILD_JOB_NAME = 'DeployForge-Application-Build';

export const INFRA_ENVIRONMENT_STATUS_VALUES = [
  'NOT_CONFIGURED',
  'VALIDATING',
  'PLANNING',
  'AWAITING_APPROVAL',
  'APPLYING',
  'VERIFYING',
  'READY',
  'DRIFTED',
  'DESTROYING',
  'DESTROYED',
  'FAILED',
  'NEEDS_RECONCILIATION',
] as const;
export type InfraEnvironmentStatus = (typeof INFRA_ENVIRONMENT_STATUS_VALUES)[number];

export const INFRA_ENVIRONMENT_STATUS_LABELS: Record<InfraEnvironmentStatus, string> = {
  NOT_CONFIGURED: 'Not configured',
  VALIDATING: 'Validating',
  PLANNING: 'Planning',
  AWAITING_APPROVAL: 'Awaiting approval',
  APPLYING: 'Applying',
  VERIFYING: 'Verifying',
  READY: 'Ready',
  DRIFTED: 'Drifted',
  DESTROYING: 'Destroying',
  DESTROYED: 'Destroyed',
  FAILED: 'Failed',
  NEEDS_RECONCILIATION: 'Needs reconciliation',
};

export const INFRA_OPERATION_TYPE_VALUES = [
  'PLAN',
  'APPLY',
  'DRIFT_CHECK',
  'RECONCILE_PLAN',
  'DESTROY_PLAN',
  'DESTROY_APPLY',
  'VERIFY',
] as const;
export type InfraOperationType = (typeof INFRA_OPERATION_TYPE_VALUES)[number];

export const INFRA_OPERATION_TYPE_LABELS: Record<InfraOperationType, string> = {
  PLAN: 'Terraform plan',
  APPLY: 'Apply approved plan',
  DRIFT_CHECK: 'Check drift',
  RECONCILE_PLAN: 'Reconciliation plan',
  DESTROY_PLAN: 'Destroy plan',
  DESTROY_APPLY: 'Destroy infrastructure',
  VERIFY: 'Verify AWS state',
};

export const INFRA_OPERATION_STATUS_VALUES = [
  'QUEUED',
  'IN_PROGRESS',
  'AWAITING_APPROVAL',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export type InfraOperationStatus = (typeof INFRA_OPERATION_STATUS_VALUES)[number];

export const INFRA_PLAN_INTENT_VALUES = [
  'CREATE',
  'UPDATE',
  'RECONCILE',
  'NO_OP',
  'DESTROY',
] as const;
export type InfraPlanIntent = (typeof INFRA_PLAN_INTENT_VALUES)[number];

export const INFRA_PLAN_APPROVAL_STATUS_VALUES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'SUPERSEDED',
  'CONSUMED',
  'FAILED_EXECUTION',
] as const;
export type InfraPlanApprovalStatus = (typeof INFRA_PLAN_APPROVAL_STATUS_VALUES)[number];

export function isActiveInfraOperationStatus(status: InfraOperationStatus): boolean {
  return status === 'QUEUED' || status === 'IN_PROGRESS';
}

export function isActiveInfraEnvironmentStatus(status: InfraEnvironmentStatus): boolean {
  return (
    status === 'VALIDATING' ||
    status === 'PLANNING' ||
    status === 'APPLYING' ||
    status === 'VERIFYING' ||
    status === 'READY' ||
    status === 'DRIFTED' ||
    status === 'DESTROYING' ||
    status === 'NEEDS_RECONCILIATION'
  );
}

export function buildInfraBackendKey(
  prefix: string,
  accountId: string,
  region: string,
  environmentName: string,
  stackId: string,
): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '') || 'projects';
  return `${cleanPrefix}/${accountId}/${region}/${environmentName}/${stackId}/terraform.tfstate`;
}

export function isTerminalDeploymentRunStatus(status: DeploymentRunStatus): boolean {
  return (
    status === 'IMAGE_READY' ||
    status === 'RUNNING' ||
    status === 'FAILED' ||
    status === 'CANCELLED' ||
    status === 'TIMED_OUT'
  );
}

export function isActiveDeploymentRunStatus(status: DeploymentRunStatus): boolean {
  return (
    status === 'QUEUED' ||
    status === 'VALIDATING' ||
    status === 'BUILD_QUEUED' ||
    status === 'BUILDING' ||
    status === 'SCANNING' ||
    status === 'STARTING' ||
    status === 'HEALTH_CHECKING' ||
    status === 'ROUTING'
  );
}

export function isTerminalRuntimeOperationStatus(status: RuntimeOperationStatus): boolean {
  return (
    status === 'SUCCEEDED' ||
    status === 'FAILED' ||
    status === 'CANCELLED' ||
    status === 'TIMED_OUT'
  );
}

export function isActiveRuntimeOperationStatus(status: RuntimeOperationStatus): boolean {
  return status === 'QUEUED' || status === 'IN_PROGRESS';
}

export const WORKER_HEARTBEAT_KEY = 'df:worker:heartbeat';
export const INFRA_WORKER_HEARTBEAT_KEY = 'df:infra-worker:heartbeat';
export const USER_NOTIFICATIONS_CHANNEL = 'df:user-notifications';

export const AUDIT_ACTOR_TYPE_VALUES = ['USER', 'OPERATOR', 'SYSTEM', 'GITHUB_WEBHOOK'] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPE_VALUES)[number];

export const AUDIT_DECISION_VALUES = ['ALLOW', 'DENY', 'SYSTEM'] as const;
export type AuditDecision = (typeof AUDIT_DECISION_VALUES)[number];

export const AUDIT_OUTCOME_VALUES = ['SUCCEEDED', 'FAILED', 'BLOCKED', 'CANCELLED'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOME_VALUES)[number];

export const NOTIFICATION_SEVERITY_VALUES = ['INFO', 'WARNING', 'CRITICAL'] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITY_VALUES)[number];

export const NOTIFICATION_CATEGORY_VALUES = [
  'DEPLOYMENT_FAILED',
  'ROLLBACK_RESTORED',
  'ROLLBACK_FAILED',
  'APP_UNHEALTHY',
  'APP_RECOVERED',
  'APPROVAL_NEEDED',
  'INFRA_FAILED',
  'WORKER_OFFLINE',
  'MONITORING_ISSUE',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORY_VALUES)[number];

export const METRIC_SOURCE_VALUES = ['RUNTIME_RUNNER', 'CLOUDWATCH_EC2'] as const;
export type MetricSource = (typeof METRIC_SOURCE_VALUES)[number];

export const METRIC_SCOPE_VALUES = ['CONTAINER', 'EC2_HOST'] as const;
export type MetricScope = (typeof METRIC_SCOPE_VALUES)[number];

export const MONITORING_TIME_RANGE_VALUES = ['1h', '24h'] as const;
export type MonitoringTimeRange = (typeof MONITORING_TIME_RANGE_VALUES)[number];

export const CLOUDWATCH_ALLOWED_RETENTION_DAYS = [1, 3, 5, 7, 14, 30] as const;

export function buildLocalRuntimeHostname(slug: string, projectId: string): string {
  const cleanedSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'app';
  const shortId = projectId.replace(/[^a-f0-9]/gi, '').slice(0, 8).toLowerCase() || '00000000';
  return `${cleanedSlug}-${shortId}.localhost`;
}

export function buildLocalRuntimeUrl(hostname: string, gatewayPort = 8083): string {
  return `http://${hostname}:${gatewayPort}`;
}

export const CSRF_HEADER_NAME = 'x-csrf-token';
export const DEFAULT_API_BASE_URL = '/api/v1';

export const ENV_VAR_KEY_REGEX = /^[A-Z_][A-Z0-9_]{0,63}$/;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function slugifyProjectName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'project';
}

export function normalizeRepoRelativePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  return trimmed === '' ? '.' : trimmed;
}

export function isSafeRepoRelativePath(rawPath: string, allowDotRoot: boolean): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 260) {
    return false;
  }
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    return false;
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  if (trimmed === '.' || trimmed === './') {
    return allowDotRoot;
  }
  const normalized = normalizeRepoRelativePath(trimmed);
  if (normalized === '.') {
    return allowDotRoot;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false;
  }
  return true;
}

export function isSafeHealthCheckPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/') || trimmed.length > 256) {
    return false;
  }
  if (/[\s\0]/.test(trimmed) || trimmed.includes('..')) {
    return false;
  }
  return true;
}

export function isSafeCommandString(rawCommand: string): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.length > 500) {
    return false;
  }
  return !/[\r\n\0]/.test(trimmed);
}

export function isPublicUnicastIpv4Address(rawIp: string): boolean {
  const trimmed = rawIp.trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (!match) return false;
  const octets = match.slice(1).map((v) => Number(v));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return false;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && b === 0 && (octets[2] === 0 || octets[2] === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  return true;
}

export function isPublicUnicastIpv4Cidr(rawCidr: string): boolean {
  const trimmed = rawCidr.trim();
  if (!trimmed.endsWith('/32')) return false;
  return isPublicUnicastIpv4Address(trimmed.slice(0, -3));
}

// Strip ANSI escape sequences and unsafe terminal control characters while preserving printable text.
export function stripTerminalEscapes(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    // ESC (0x1B)
    if (code === 0x1b) {
      const next = raw[i + 1];
      if (next === '[') {
        // CSI sequence: ESC [ ... final byte (0x40..0x7E)
        i += 2;
        while (i < raw.length) {
          const ch = raw.charCodeAt(i);
          i += 1;
          if (ch >= 0x40 && ch <= 0x7e) {
            break;
          }
        }
        continue;
      }
      if (next === ']') {
        // OSC sequence: ESC ] ... BEL or ST (ESC \)
        i += 2;
        while (i < raw.length) {
          if (raw.charCodeAt(i) === 0x07) {
            i += 1;
            break;
          }
          if (raw.charCodeAt(i) === 0x1b && raw[i + 1] === '\\') {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += 2;
      continue;
    }
    // Control chars other than tab (0x09)
    if (code < 0x20 && code !== 0x09) {
      i += 1;
      continue;
    }
    if (code === 0x7f) {
      i += 1;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

export function redactSensitiveText(
  raw: string,
  extraSecrets: readonly string[] = [],
): string {
  let sanitized = stripTerminalEscapes(raw)
    .replace(/gh[pousr]_[A-Za-z0-9_]{8,}/g, '[redacted-github-token]')
    .replace(/github_pat_[A-Za-z0-9_]{12,}/g, '[redacted-github-pat]')
    .replace(/(AKIA|ASIA)[0-9A-Z]{16}/g, '[redacted-aws-key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [redacted]')
    .replace(/x-access-token:[^\s@]+@/gi, 'x-access-token:[redacted]@')
    .replace(/(postgres(?:ql)?|redis):\/\/[^:\s/@]+:[^@\s/@]+@/gi, '$1://[redacted]:[redacted]@')
    .replace(
      /((?:cookie|set-cookie|authorization|x-csrf-token|x-hub-signature-256|x-deployforge-runner-token|aws_secret_access_key|aws_session_token|secretaccesskey|sessiontoken)\s*[:=]\s*)([^\r\n;]+)/gi,
      '$1[redacted]',
    )
    .replace(
      /([?&](?:code|state|token|secret|password|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)([^&\s#]+)/gi,
      '$1[redacted]',
    )
    .replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, '[redacted-private-key]');

  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      sanitized = sanitized.split(secret).join('[redacted-secret]');
    }
  }
  return sanitized;
}

const SENSITIVE_META_KEY_RE =
  /(secret|token|password|passwd|cookie|authorization|signature|private.?key|cipher|encrypted|session|credential|raw.?payload|raw.?command)/i;

export function redactMetadataJson(
  value: unknown,
  extraSecrets: readonly string[] = [],
  depth = 0,
): unknown {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactSensitiveText(value, extraSecrets).slice(0, 500);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactMetadataJson(item, extraSecrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (SENSITIVE_META_KEY_RE.test(k)) {
        out[k] = '[redacted]';
      } else {
        out[k] = redactMetadataJson(v, extraSecrets, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export interface StructuredLogEntry {
  timestamp: string;
  deploymentId: string;
  runId: string;
  projectId: string;
  attemptNumber: number;
  stage: string;
  severity: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  message: string;
  correlationId: string;
}

export function formatStructuredLog(
  entry: Omit<StructuredLogEntry, 'timestamp' | 'message'> & {
    message: string;
    timestamp?: string;
    extraSecrets?: readonly string[];
  },
): StructuredLogEntry {
  return {
    timestamp: entry.timestamp ?? new Date().toISOString(),
    deploymentId: entry.deploymentId,
    runId: entry.runId,
    projectId: entry.projectId,
    attemptNumber: entry.attemptNumber,
    stage: entry.stage,
    severity: entry.severity,
    message: redactSensitiveText(entry.message, entry.extraSecrets).slice(0, 1000),
    correlationId: entry.correlationId,
  };
}
