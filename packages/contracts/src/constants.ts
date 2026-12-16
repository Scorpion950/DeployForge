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
  'FAILED',
  'CANCELLED',
] as const;
export type DeploymentRunStatus = (typeof DEPLOYMENT_RUN_STATUS_VALUES)[number];

export const ACTIVE_DEPLOYMENT_RUN_STATUSES: readonly DeploymentRunStatus[] = [
  'QUEUED',
  'VALIDATING',
];

export const TERMINAL_DEPLOYMENT_RUN_STATUSES: readonly DeploymentRunStatus[] = [
  'READY_FOR_BUILD',
  'FAILED',
  'CANCELLED',
];

export const DEPLOYMENT_RUN_STATUS_LABELS: Record<DeploymentRunStatus, string> = {
  QUEUED: 'Queued',
  VALIDATING: 'Validating',
  READY_FOR_BUILD: 'Ready for build',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
};

export const DEPLOYMENT_EVENT_LEVEL_VALUES = ['INFO', 'WARN', 'ERROR'] as const;
export type DeploymentEventLevel = (typeof DEPLOYMENT_EVENT_LEVEL_VALUES)[number];

export const DEPLOYMENT_QUEUE_NAME = 'deployforge-deployments';
export const DEPLOYMENT_VALIDATE_JOB_NAME = 'validate-deployment';
export const DEPLOYMENT_RUN_EVENTS_CHANNEL = 'deployforge:run-events';

export function isTerminalDeploymentRunStatus(status: DeploymentRunStatus): boolean {
  return (
    status === 'READY_FOR_BUILD' ||
    status === 'FAILED' ||
    status === 'CANCELLED'
  );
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
