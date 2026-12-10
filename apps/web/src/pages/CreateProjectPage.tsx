import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CreateProjectSchema } from '@deployforge/contracts';
import {
  Alert,
  Button,
  Card,
  InputField,
  TextareaField,
} from '../components/ui/Primitives';
import { ApiClientError } from '../lib/api';
import { useCreateProjectMutation } from '../lib/queries';

export function CreateProjectPage() {
  const navigate = useNavigate();
  const createMutation = useCreateProjectMutation();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);

    const parsed = CreateProjectSchema.safeParse({ name, description });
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
      const created = await createMutation.mutateAsync(parsed.data);
      navigate(`/projects/${created.id}`, { replace: true });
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
        setFormError('Unable to create project. Please try again.');
      }
    }
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="mb-4">
        <Link to="/workspace" className="text-sm font-medium text-accent hover:underline">
          ← Back to workspace
        </Link>
      </div>

      <Card className="p-6 sm:p-8">
        <h1 className="text-xl font-bold text-ink">Create project</h1>
        <p className="mt-1 text-sm text-ink-muted">
          Register a project record in your workspace. Repository linking and deployments will
          attach to this project in upcoming bricks.
        </p>

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-6 space-y-4">
          {formError ? <Alert message={formError} /> : null}

          <InputField
            name="name"
            label="Project name"
            type="text"
            required
            placeholder="Sample Node Service"
            value={name}
            onChange={(event) => setName(event.target.value)}
            error={fieldErrors.name}
          />

          <TextareaField
            name="description"
            label="Description"
            rows={4}
            placeholder="Describe what this service does or how it will be deployed."
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            error={fieldErrors.description}
          />

          <div className="flex flex-wrap items-center gap-3 pt-2">
            <Button type="submit" disabled={createMutation.isPending}>
              {createMutation.isPending ? 'Creating project...' : 'Create project'}
            </Button>
            <Link
              to="/workspace"
              className="inline-flex items-center justify-center rounded-token border border-border bg-surface px-4 py-2 text-sm font-medium text-ink hover:bg-surface-muted"
            >
              Cancel
            </Link>
          </div>
        </form>
      </Card>
    </div>
  );
}
