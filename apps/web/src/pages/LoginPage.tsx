import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { LoginSchema } from '@deployforge/contracts';
import { AuthSplitLayout } from '../components/auth/AuthSplitLayout';
import { Alert, Button, Card, InputField, PasswordField } from '../components/ui/Primitives';
import { ApiClientError } from '../lib/api';
import { useLoginMutation, useSessionQuery } from '../lib/queries';

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const sessionQuery = useSessionQuery();
  const loginMutation = useLoginMutation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const redirectTo =
    (location.state as { from?: string } | null)?.from || '/workspace';

  if (sessionQuery.data) {
    return <Navigate to={redirectTo} replace />;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);

    const parsed = LoginSchema.safeParse({ email, password });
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
      await loginMutation.mutateAsync(parsed.data);
      navigate(redirectTo, { replace: true });
    } catch (error) {
      if (error instanceof ApiClientError) {
        setFormError(error.message);
      } else {
        setFormError('Unable to sign in right now. Please try again.');
      }
    }
  }

  return (
    <AuthSplitLayout
      eyebrow="Developer Workspace"
      headline="Pick up right where your build left off."
      summary="Connect repositories, pin exact commits, watch real Jenkins output, and manage local deployments."
    >
      <Card className="border-border-strong bg-surface p-6 sm:p-8 shadow-2xl shadow-black/40">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Sign in to DeployForge</h1>
          <p className="text-sm text-ink-secondary">
            Access your projects, prepared revisions, and local runtimes.
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-6 space-y-4">
          {formError ? <Alert message={formError} /> : null}

          <InputField
            name="email"
            label="Email address"
            type="email"
            autoComplete="email"
            required
            placeholder="asha@example.com"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: '' }));
            }}
            error={fieldErrors.email || undefined}
          />

          <PasswordField
            name="password"
            label="Password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: '' }));
            }}
            error={fieldErrors.password || undefined}
          />

          <Button type="submit" className="w-full" disabled={loginMutation.isPending}>
            {loginMutation.isPending ? 'Signing in...' : 'Sign in'}
          </Button>
        </form>

        <p className="mt-6 border-t border-border pt-5 text-center text-sm text-ink-muted">
          Need an account?{' '}
          <Link
            to="/signup"
            className="font-medium text-accent transition-colors hover:text-accent-hover hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
          >
            Create account
          </Link>
        </p>
      </Card>
    </AuthSplitLayout>
  );
}
