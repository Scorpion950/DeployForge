import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { UpdateAccountSchema } from '@deployforge/contracts';
import { PageHeader } from '../components/PageHeader';
import { Alert, Badge, Button, Card, InputField } from '../components/ui/Primitives';
import { useToast } from '../components/ui/Toast';
import { ApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import {
  useLogoutMutation,
  useSessionQuery,
  useUpdateAccountMutation,
} from '../lib/queries';

export function AccountPage() {
  const navigate = useNavigate();
  const { pushToast } = useToast();
  const sessionQuery = useSessionQuery();
  const updateAccountMutation = useUpdateAccountMutation();
  const logoutMutation = useLogoutMutation();
  const user = sessionQuery.data?.user;

  const [displayName, setDisplayName] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      setDisplayName(user.displayName);
    }
  }, [user]);

  if (!user) {
    return null;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldError(undefined);
    setFormError(null);
    setSuccessMessage(null);

    const parsed = UpdateAccountSchema.safeParse({ displayName });
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]?.message || 'Invalid display name.');
      return;
    }

    try {
      await updateAccountMutation.mutateAsync(parsed.data);
      setSuccessMessage('Display name updated.');
      pushToast({ tone: 'success', message: 'Account settings saved' });
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.message);
      } else {
        setFormError('Unable to update account settings.');
      }
    }
  }

  async function handleSignOut() {
    await logoutMutation.mutateAsync();
    navigate('/login', { replace: true });
  }

  return (
    <div className="min-w-0">
      <PageHeader
        title="Account settings"
        breadcrumbs={[
          { label: 'Projects', to: '/workspace' },
          { label: 'Account settings' },
        ]}
      />

      <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-6">
        <Card className="max-w-2xl p-6 sm:p-8 space-y-6">
          <dl className="grid gap-4 border-b border-border pb-6 text-sm sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Email address
              </dt>
              <dd className="mt-1 truncate font-mono text-xs text-ink">{user.email}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Role
              </dt>
              <dd className="mt-1">
                <Badge tone="accent">{user.role}</Badge>
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Account created
              </dt>
              <dd className="mt-1 font-mono text-xs tabular-nums text-ink-secondary">
                {formatDateTime(user.createdAt)}
              </dd>
            </div>
          </dl>

          <form onSubmit={(event) => void handleSubmit(event)} noValidate className="space-y-4">
            {successMessage ? <Alert tone="success" message={successMessage} /> : null}
            {formError ? <Alert message={formError} /> : null}

            <InputField
              name="displayName"
              label="Display name"
              type="text"
              required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              error={fieldError}
            />

            <Button type="submit" disabled={updateAccountMutation.isPending}>
              {updateAccountMutation.isPending ? 'Saving...' : 'Save display name'}
            </Button>
          </form>
        </Card>

        <Card className="max-w-2xl p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-ink">Current session</h2>
              <p className="text-sm text-ink-muted">
                Signing out immediately revokes this browser session on the server.
              </p>
            </div>
            <Button
              variant="secondary"
              onClick={() => void handleSignOut()}
              disabled={logoutMutation.isPending}
            >
              {logoutMutation.isPending ? 'Signing out...' : 'Sign out'}
            </Button>
          </div>
        </Card>
      </div>
    </div>
  );
}
