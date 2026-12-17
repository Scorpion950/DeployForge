import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useSessionQuery } from '../lib/queries';
import { Alert, Button, Skeleton } from './ui/Primitives';

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const location = useLocation();
  const sessionQuery = useSessionQuery();

  if (sessionQuery.isLoading) {
    return (
      <div
        aria-label="Checking session"
        role="status"
        className="mx-auto max-w-4xl px-6 py-10 sm:px-8 lg:px-10 space-y-4"
      >
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-24 w-full rounded-token-lg" />
      </div>
    );
  }

  if (sessionQuery.isError) {
    return (
      <div className="mx-auto max-w-xl px-6 py-12 sm:px-8">
        <Alert
          title="Unable to verify session"
          message={
            sessionQuery.error instanceof Error
              ? sessionQuery.error.message
              : 'Something went wrong while checking your session.'
          }
          action={
            <Button variant="secondary" onClick={() => void sessionQuery.refetch()}>
              Retry
            </Button>
          }
        />
      </div>
    );
  }

  if (!sessionQuery.data) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  return <>{children}</>;
}
