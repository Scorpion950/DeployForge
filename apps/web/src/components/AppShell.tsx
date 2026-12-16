import type { ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { APP_NAME } from '../lib/api';
import { useLogoutMutation, useSessionQuery } from '../lib/queries';
import { Button } from './ui/Primitives';

export function AppShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const sessionQuery = useSessionQuery();
  const logoutMutation = useLogoutMutation();
  const user = sessionQuery.data?.user ?? null;

  async function handleSignOut() {
    await logoutMutation.mutateAsync();
    navigate('/login', { replace: true });
  }

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `rounded-token px-3 py-1.5 text-sm font-medium transition-colors duration-150 ease-out ${
      isActive
        ? 'bg-accent-soft text-accent'
        : 'text-ink-secondary hover:bg-surface-muted hover:text-ink'
    }`;

  return (
    <div className="flex min-h-screen flex-col bg-bg text-ink">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-5xl items-center px-4 py-3.5 sm:px-6">
          <Link
            to={user ? '/workspace' : '/'}
            className="font-semibold tracking-tight text-ink"
          >
            {APP_NAME}
          </Link>
        </div>
      </header>

      <main className="flex-1">
        {user ? (
          <div className="border-b border-border bg-surface">
            <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
              <nav aria-label="Workspace navigation" className="flex flex-wrap items-center gap-1">
                <NavLink to="/workspace" className={navLinkClass}>
                  Projects
                </NavLink>
                <NavLink to="/account" className={navLinkClass}>
                  Account settings
                </NavLink>
              </nav>

              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm text-ink-secondary">{user.displayName}</span>
                <Button
                  variant="secondary"
                  className="px-3 py-1.5"
                  onClick={() => void handleSignOut()}
                  disabled={logoutMutation.isPending}
                >
                  {logoutMutation.isPending ? 'Signing out...' : 'Sign out'}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {children}
      </main>
    </div>
  );
}
