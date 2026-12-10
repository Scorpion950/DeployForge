import { Link } from 'react-router-dom';
import { Card } from '../components/ui/Primitives';

export function NotFoundPage() {
  return (
    <div className="mx-auto max-w-lg px-4 py-14 sm:px-6">
      <Card className="p-8 text-center space-y-4">
        <h1 className="text-2xl font-bold text-ink">Page not found</h1>
        <p className="text-sm text-ink-secondary">
          The page you requested does not exist in this workspace.
        </p>
        <div className="pt-2">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-token bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
          >
            Return home
          </Link>
        </div>
      </Card>
    </div>
  );
}
