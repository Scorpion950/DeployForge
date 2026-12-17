import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CreateProjectSchema } from '@deployforge/contracts';
import { PageHeader } from '../components/PageHeader';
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
    <div className="min-w-0">
      <PageHeader
        title="Create project"
        breadcrumbs={[
          { label: 'Projects', to: '/workspace' },
          { label: 'New project' },
        ]}
      />

      <div className="px-6 py-6 sm:px-8 lg:px-10">
        <Card className="max-w-2xl p-6 sm:p-8">
          <p className="text-sm text-ink-secondary">
            Create a project to connect a GitHub repository, configure build &amp; runtime settings, and deploy container images.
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
                className="df-pressable inline-flex items-center justify-center rounded-token border border-border bg-surface-muted px-4 py-2 text-sm font-medium text-ink hover:border-border-strong hover:bg-surface-elevated"
              >
                Cancel
              </Link>
            </div>
          </form>
        </Card>
      </div>
    </div>
  );
}
