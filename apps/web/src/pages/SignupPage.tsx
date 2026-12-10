import { useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { SignupSchema } from '@deployforge/contracts';
import { Alert, Button, Card, InputField } from '../components/ui/Primitives';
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
    <div className="mx-auto max-w-md px-4 py-12 sm:px-6">
      <Card className="p-6 sm:p-8">
        <div className="space-y-1">
          <h1 className="text-xl font-bold text-ink">Create your developer account</h1>
          <p className="text-sm text-ink-muted">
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
            onChange={(event) => setDisplayName(event.target.value)}
            error={fieldErrors.displayName}
          />

          <InputField
            name="email"
            label="Email address"
            type="email"
            autoComplete="email"
            required
            placeholder="asha@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            error={fieldErrors.email}
          />

          <InputField
            name="password"
            label="Password"
            type="password"
            autoComplete="new-password"
            required
            hint="Use at least 8 characters."
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            error={fieldErrors.password}
          />

          <Button type="submit" className="w-full" disabled={signupMutation.isPending}>
            {signupMutation.isPending ? 'Creating account...' : 'Create account'}
          </Button>
        </form>

        <p className="mt-5 text-center text-sm text-ink-muted">
          Already have an account?{' '}
          <Link to="/login" className="font-medium text-accent hover:underline">
            Sign in
          </Link>
        </p>
      </Card>
    </div>
  );
}
