import { Link } from 'react-router-dom';
import { Alert, Button, Card } from '../components/ui/Primitives';
import { formatDateTime } from '../lib/format';
import { useProjectsQuery, useSessionQuery } from '../lib/queries';

export function WorkspacePage() {
  const sessionQuery = useSessionQuery();
  const isAuthenticated = Boolean(sessionQuery.data);
  const projectsQuery = useProjectsQuery(isAuthenticated);
  const projects = projectsQuery.data?.projects ?? [];

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-ink">Projects</h1>
          <p className="mt-1 text-sm text-ink-muted">
            Manage the applications owned by your developer account.
          </p>
        </div>

        <Link
          to="/projects/new"
          className="inline-flex items-center justify-center rounded-token bg-accent px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-accent-hover"
        >
          Create project
        </Link>
      </div>

      <div className="mt-6">
        {projectsQuery.isLoading ? (
          <Card className="p-6">
            <p className="text-sm text-ink-muted">Loading projects...</p>
          </Card>
        ) : projectsQuery.isError ? (
          <Alert
            title="Could not load projects"
            message={
              projectsQuery.error instanceof Error
                ? projectsQuery.error.message
                : 'An unexpected error occurred while fetching your projects.'
            }
            action={
              <Button variant="secondary" onClick={() => void projectsQuery.refetch()}>
                Retry
              </Button>
            }
          />
        ) : projects.length === 0 ? (
          <Card className="p-8 text-center">
            <h2 className="text-lg font-semibold text-ink">No projects yet</h2>
            <p className="mx-auto mt-2 max-w-md text-sm text-ink-secondary">
              Create your first project to organize a service you plan to connect and deploy.
            </p>
            <div className="mt-6">
              <Link
                to="/projects/new"
                className="inline-flex items-center justify-center rounded-token bg-accent px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-accent-hover"
              >
                Create project
              </Link>
            </div>
          </Card>
        ) : (
          <ul className="space-y-3">
            {projects.map((project) => (
              <li key={project.id}>
                <Card className="p-5 transition-colors hover:border-border-strong">
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-base font-semibold text-ink">{project.name}</h2>
                        <span className="font-mono text-xs text-ink-muted">
                          {project.slug}
                        </span>
                      </div>
                      <p className="text-sm text-ink-secondary">
                        {project.description || 'No description provided.'}
                      </p>
                      <p className="text-xs text-ink-muted">
                        Last updated {formatDateTime(project.updatedAt)}
                      </p>
                    </div>

                    <div className="shrink-0">
                      <Link
                        to={`/projects/${project.id}`}
                        className="inline-flex items-center justify-center rounded-token border border-border bg-surface px-3.5 py-1.5 text-sm font-medium text-ink hover:bg-surface-muted"
                      >
                        Open project
                      </Link>
                    </div>
                  </div>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
