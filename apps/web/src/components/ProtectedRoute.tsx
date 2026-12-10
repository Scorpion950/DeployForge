import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useSessionQuery } from '../lib/queries';
import { Alert, Button } from './ui/Primitives';

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const location = useLocation();
  const sessionQuery = useSessionQuery();

  if (sessionQuery.isLoading) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-12">
        <p className="text-sm text-ink-muted">Checking session...</p>
      </div>
    );
  }

  if (sessionQuery.isError) {
    return (
      <div className="mx-auto max-w-xl px-4 py-12">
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
