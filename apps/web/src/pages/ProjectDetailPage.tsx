import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { UpdateProjectSchema } from '@deployforge/contracts';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  Alert,
  Button,
  Card,
  InputField,
  TextareaField,
} from '../components/ui/Primitives';
import { ApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  useDeleteProjectMutation,
  useProjectQuery,
  useSessionQuery,
  useUpdateProjectMutation,
} from '../lib/queries';

export function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const sessionQuery = useSessionQuery();
  const projectQuery = useProjectQuery(id, Boolean(sessionQuery.data));
  const updateMutation = useUpdateProjectMutation(id || '');
  const deleteMutation = useDeleteProjectMutation(id || '');

  const [isEditing, setIsEditing] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (projectQuery.data) {
      setName(projectQuery.data.name);
      setDescription(projectQuery.data.description);
    }
  }, [projectQuery.data]);

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);
    setSaveSuccess(null);

    const parsed = UpdateProjectSchema.safeParse({ name, description });
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    try {
      await updateMutation.mutateAsync(parsed.data);
      setIsEditing(false);
      setSaveSuccess('Project changes saved.');
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.message);
        if (error.errors) {
          const serverErrors: Record<string, string> = {};
          for (const item of error.errors) {
            if (!serverErrors[item.field]) {
              serverErrors[item.field] = item.message;
            }
          }
          setFieldErrors(serverErrors);
        }
      } else {
        setFormError('Unable to save changes. Please try again.');
      }
    }
  }

  async function handleDelete() {
    setDeleteError(null);
    try {
      await deleteMutation.mutateAsync();
      setConfirmDeleteOpen(false);
      navigate('/workspace', { replace: true });
    } catch (error) {
      setDeleteError(
        error instanceof Error ? error.message : 'Unable to delete project.',
      );
    }
  }

  if (projectQuery.isLoading) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
        <Card className="p-6">
          <p className="text-sm text-ink-muted">Loading project details...</p>
        </Card>
      </div>
    );
  }

  if (projectQuery.isError) {
    const isNotFound =
      projectQuery.error instanceof ApiClientError &&
      projectQuery.error.statusCode === 404;

    return (
      <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 space-y-4">
        <Link to="/workspace" className="text-sm font-medium text-accent hover:underline">
          ← Back to workspace
        </Link>
        <Alert
          title={isNotFound ? 'Project not found' : 'Could not load project'}
          message={
            isNotFound
              ? 'This project does not exist or is not accessible with your account.'
              : projectQuery.error instanceof Error
                ? projectQuery.error.message
                : 'Unable to load project details.'
          }
          action={
            isNotFound ? undefined : (
              <Button variant="secondary" onClick={() => void projectQuery.refetch()}>
                Retry
              </Button>
            )
          }
        />
      </div>
    );
  }

  const project = projectQuery.data;
  if (!project) {
    return null;
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-10 space-y-6">
      <div>
        <Link to="/workspace" className="text-sm font-medium text-accent hover:underline">
          ← Back to workspace
        </Link>
      </div>

      {saveSuccess ? <Alert tone="success" message={saveSuccess} /> : null}

      <Card className="p-6 sm:p-8">
        {isEditing ? (
          <form onSubmit={(event) => void handleSave(event)} noValidate className="space-y-4">
            <h1 className="text-xl font-bold text-ink">Edit project</h1>
            {formError ? <Alert message={formError} /> : null}

            <InputField
              name="name"
              label="Project name"
              type="text"
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
              error={fieldErrors.name}
            />

            <TextareaField
              name="description"
              label="Description"
              rows={4}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              error={fieldErrors.description}
            />

            <div className="flex flex-wrap items-center gap-3 pt-2">
              <Button type="submit" disabled={updateMutation.isPending}>
                {updateMutation.isPending ? 'Saving...' : 'Save changes'}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setIsEditing(false);
                  setName(project.name);
                  setDescription(project.description);
                  setFieldErrors({});
                  setFormError(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-1">
                <h1 className="text-2xl font-bold text-ink">{project.name}</h1>
                <p className="font-mono text-xs text-ink-muted">Slug: {project.slug}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSaveSuccess(null);
                    setIsEditing(true);
                  }}
                >
                  Edit project
                </Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    setDeleteError(null);
                    setConfirmDeleteOpen(true);
                  }}
                >
                  Delete project
                </Button>
              </div>
            </div>

            <div className="space-y-2">
              <h2 className="text-sm font-semibold text-ink">Description</h2>
              <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink-secondary">
                {project.description || 'No description provided.'}
              </p>
            </div>

            <dl className="grid gap-4 border-t border-border pt-5 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Project ID
                </dt>
                <dd className="mt-1 font-mono text-xs text-ink-secondary">{project.id}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Last updated
                </dt>
                <dd className="mt-1 text-ink-secondary">
                  {formatDateTime(project.updatedAt)}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                  Created
                </dt>
                <dd className="mt-1 text-ink-secondary">
                  {formatDateTime(project.createdAt)}
                </dd>
              </div>
            </dl>
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete project"
        description={`Are you sure you want to permanently delete "${project.name}"? This action cannot be undone.`}
        confirmLabel="Delete project"
        isBusy={deleteMutation.isPending}
        errorMessage={deleteError}
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
