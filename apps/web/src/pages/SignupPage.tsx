import { useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { SignupSchema } from '@deployforge/contracts';
import { AuthSplitLayout } from '../components/auth/AuthSplitLayout';
import { Alert, Button, Card, InputField, PasswordField } from '../components/ui/Primitives';
import { ApiClientError } from '../lib/api';
import { useSessionQuery, useSignupMutation } from '../lib/queries';

export function SignupPage() {
  const navigate = useNavigate();
  const sessionQuery = useSessionQuery();
  const signupMutation = useSignupMutation();

  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  if (sessionQuery.data) {
    return <Navigate to="/workspace" replace />;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);

    const parsed = SignupSchema.safeParse({ displayName, email, password });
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
      await signupMutation.mutateAsync(parsed.data);
      navigate('/workspace', { replace: true });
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
        setFormError('Unable to create account right now. Please try again.');
      }
    }
  }

  return (
    <AuthSplitLayout
      eyebrow="Private Developer Account"
      headline="Build every revision with a verifiable trail."
      summary="Create an isolated workspace to configure Node.js, Vite, or Dockerfile builds and run containers locally."
    >
      <Card className="border-border-strong bg-surface p-6 sm:p-8 shadow-2xl shadow-black/40">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            Create your developer account
          </h1>
          <p className="text-sm text-ink-secondary">
            New accounts start with the developer role and a private workspace.
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-6 space-y-4">
          {formError ? <Alert message={formError} /> : null}

          <InputField
            name="displayName"
            label="Display name"
            type="text"
            autoComplete="name"
            required
            placeholder="Asha Rao"
            value={displayName}
            onChange={(event) => {
              setDisplayName(event.target.value);
              if (fieldErrors.displayName) setFieldErrors((prev) => ({ ...prev, displayName: '' }));
            }}
            error={fieldErrors.displayName || undefined}
          />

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
            autoComplete="new-password"
            required
            hint="Use at least 8 characters."
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: '' }));
            }}
            error={fieldErrors.password || undefined}
          />

          <Button type="submit" className="w-full" disabled={signupMutation.isPending}>
            {signupMutation.isPending ? 'Creating account...' : 'Create account'}
          </Button>
        </form>

        <p className="mt-6 border-t border-border pt-5 text-center text-sm text-ink-muted">
          Already have an account?{' '}
          <Link
            to="/login"
            className="font-medium text-accent transition-colors hover:text-accent-hover hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
          >
            Sign in
          </Link>
        </p>
      </Card>
    </AuthSplitLayout>
  );
}
