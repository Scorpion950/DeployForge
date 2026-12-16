import {
  DEPLOYMENT_RUN_STATUS_LABELS,
  type DeploymentRunStatus,
} from '@deployforge/contracts';
import { Badge } from '../ui/Primitives';

const STATUS_TONE: Record<
  DeploymentRunStatus,
  'neutral' | 'accent' | 'success' | 'warning' | 'danger'
> = {
  QUEUED: 'neutral',
  VALIDATING: 'accent',
  READY_FOR_BUILD: 'success',
  FAILED: 'danger',
  CANCELLED: 'warning',
};

function StatusIcon({ status }: { status: DeploymentRunStatus }) {
  switch (status) {
    case 'QUEUED':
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
    case 'READY_FOR_BUILD':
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
