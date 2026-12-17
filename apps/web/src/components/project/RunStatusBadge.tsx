import {
  APP_RUNTIME_STATE_LABELS,
  type AppRuntimeState,
  DEPLOYMENT_RUN_STATUS_LABELS,
  type DeploymentRunStatus,
  INFRA_ENVIRONMENT_STATUS_LABELS,
  type InfraEnvironmentStatus,
} from '@deployforge/contracts';
import { Badge } from '../ui/Primitives';

const STATUS_TONE: Record<
  DeploymentRunStatus,
  'neutral' | 'accent' | 'success' | 'warning' | 'danger'
> = {
  QUEUED: 'neutral',
  VALIDATING: 'accent',
  READY_FOR_BUILD: 'accent',
  BUILD_QUEUED: 'accent',
  BUILDING: 'accent',
  SCANNING: 'accent',
  IMAGE_READY: 'success',
  STARTING: 'accent',
  HEALTH_CHECKING: 'accent',
  ROUTING: 'accent',
  RUNNING: 'success',
  FAILED: 'danger',
  CANCELLED: 'warning',
  TIMED_OUT: 'danger',
};

const RUNTIME_TONE: Record<
  AppRuntimeState,
  'neutral' | 'accent' | 'success' | 'warning' | 'danger'
> = {
  NOT_DEPLOYED: 'neutral',
  DEPLOYING: 'accent',
  STARTING: 'accent',
  HEALTH_CHECKING: 'accent',
  ROUTING: 'accent',
  RUNNING: 'success',
  STOPPED: 'neutral',
  UNHEALTHY: 'warning',
  FAILED: 'danger',
  REMOVED: 'neutral',
  RECOVERING: 'warning',
};

function StatusIcon({ status }: { status: DeploymentRunStatus }) {
  switch (status) {
    case 'QUEUED':
    case 'BUILD_QUEUED':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          className="h-3.5 w-3.5 shrink-0"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path strokeLinecap="round" d="M8 5v3.2l2 1.2" />
        </svg>
      );
    case 'VALIDATING':
    case 'READY_FOR_BUILD':
    case 'SCANNING':
    case 'HEALTH_CHECKING':
    case 'ROUTING':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          className="h-3.5 w-3.5 shrink-0"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M8 2.2l4.8 2v3.6c0 3-2 5.2-4.8 6-2.8-.8-4.8-3-4.8-6V4.2L8 2.2z"
          />
          <path strokeLinecap="round" strokeLinejoin="round" d="M6.2 8l1.2 1.2 2.4-2.4" />
        </svg>
      );
    case 'BUILDING':
    case 'STARTING':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          className="h-3.5 w-3.5 shrink-0"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M3.2 5.2L8 2.5l4.8 2.7v5.6L8 13.5l-4.8-2.7V5.2z"
          />
          <path strokeLinecap="round" d="M8 2.5v11M3.2 5.2L8 8l4.8-2.8" />
        </svg>
      );
    case 'IMAGE_READY':
    case 'RUNNING':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          className="h-3.5 w-3.5 shrink-0"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M5.6 8.2l1.6 1.6 3.2-3.4" />
        </svg>
      );
    case 'FAILED':
    case 'TIMED_OUT':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          className="h-3.5 w-3.5 shrink-0"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path strokeLinecap="round" d="M6 6l4 4M10 6l-4 4" />
        </svg>
      );
    case 'CANCELLED':
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          className="h-3.5 w-3.5 shrink-0"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path strokeLinecap="round" d="M5.5 8h5" />
        </svg>
      );
  }
}

export function RunStatusBadge({ status }: { status: DeploymentRunStatus }) {
  return (
    <Badge tone={STATUS_TONE[status]}>
      <StatusIcon status={status} />
      <span>{DEPLOYMENT_RUN_STATUS_LABELS[status]}</span>
    </Badge>
  );
}

export function RuntimeStateBadge({ state }: { state: AppRuntimeState }) {
  return (
    <Badge tone={RUNTIME_TONE[state]}>
      <span>{APP_RUNTIME_STATE_LABELS[state]}</span>
    </Badge>
  );
}

const INFRA_TONE: Record<
  InfraEnvironmentStatus,
  'neutral' | 'accent' | 'success' | 'warning' | 'danger'
> = {
  NOT_CONFIGURED: 'neutral',
  VALIDATING: 'accent',
  PLANNING: 'accent',
  AWAITING_APPROVAL: 'accent',
  APPLYING: 'accent',
  VERIFYING: 'accent',
  READY: 'success',
  DRIFTED: 'warning',
  DESTROYING: 'warning',
  DESTROYED: 'neutral',
  FAILED: 'danger',
  NEEDS_RECONCILIATION: 'danger',
};

export function InfraEnvironmentStatusBadge({ status }: { status: InfraEnvironmentStatus }) {
  return (
    <Badge tone={INFRA_TONE[status]}>
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        className="h-3.5 w-3.5 shrink-0"
      >
        {status === 'READY' ? (
          <>
            <circle cx="8" cy="8" r="5.5" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M5.6 8.1l1.7 1.7 3.2-3.3" />
          </>
        ) : status === 'DRIFTED' || status === 'NEEDS_RECONCILIATION' ? (
          <>
            <path strokeLinecap="round" strokeLinejoin="round" d="M8 2.4l5.6 10.2H2.4L8 2.4z" />
            <path strokeLinecap="round" d="M8 6.2v3M8 11h.01" />
          </>
        ) : status === 'FAILED' ? (
          <>
            <circle cx="8" cy="8" r="5.5" />
            <path strokeLinecap="round" d="M6 6l4 4M10 6l-4 4" />
          </>
        ) : (
          <>
            <circle cx="8" cy="8" r="5.5" />
            <path strokeLinecap="round" d="M8 5v3l2 1.2" />
          </>
        )}
      </svg>
      <span>{INFRA_ENVIRONMENT_STATUS_LABELS[status]}</span>
    </Badge>
  );
}
