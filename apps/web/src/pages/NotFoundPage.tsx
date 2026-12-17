import { Link } from 'react-router-dom';
import { useSessionQuery } from '../lib/queries';
import { ArchMark } from '../components/ArchMark';
import { Card } from '../components/ui/Primitives';

export function NotFoundPage() {
  const sessionQuery = useSessionQuery();
  const isSignedIn = Boolean(sessionQuery.data?.user);

  return (
    <div className="mx-auto max-w-lg px-6 py-16">
      <Card className="p-8 text-center space-y-4">
        <ArchMark className="mx-auto h-11 w-11" />
        <h1 className="text-2xl font-semibold tracking-tight text-ink">Page not found</h1>
        <p className="text-sm text-ink-secondary">
          The route you requested does not exist or may have moved.
        </p>
        <div className="pt-2">
          <Link
            to={isSignedIn ? '/workspace' : '/'}
            className="df-pressable inline-flex items-center justify-center rounded-token bg-accent px-4 py-2 text-sm font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
          >
            {isSignedIn ? 'Return to projects' : 'Return home'}
          </Link>
        </div>
      </Card>
    </div>
  );
}
