import { useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { APP_NAME } from '../lib/api';
import { useLogoutMutation, useSessionQuery } from '../lib/queries';
import { Badge, Button } from './ui/Primitives';

export function AppShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const sessionQuery = useSessionQuery();
  const logoutMutation = useLogoutMutation();
  const user = sessionQuery.data?.user ?? null;

  async function handleSignOut() {
    await logoutMutation.mutateAsync();
    setMobileMenuOpen(false);
    navigate('/login', { replace: true });
  }

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `rounded-token px-3 py-1.5 text-sm font-medium transition-colors ${
      isActive
        ? 'bg-accent-soft text-accent'
        : 'text-ink-secondary hover:bg-surface-muted hover:text-ink'
    }`;

  return (
    <div className="flex min-h-screen flex-col bg-bg text-ink">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-6">
            <Link
              to={user ? '/workspace' : '/'}
              className="flex items-center gap-2 font-semibold tracking-tight text-ink"
            >
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-token bg-accent font-mono text-xs font-bold text-white">
                DF
              </span>
              <span>{APP_NAME}</span>
            </Link>

            {user ? (
              <nav aria-label="Primary navigation" className="hidden items-center gap-1 md:flex">
                <NavLink to="/workspace" className={navLinkClass}>
                  Workspace
                </NavLink>
                <NavLink to="/account" className={navLinkClass}>
                  Account
                </NavLink>
              </nav>
            ) : null}
          </div>

          <div className="hidden items-center gap-3 md:flex">
            {user ? (
              <>
                <span className="text-sm text-ink-secondary">{user.displayName}</span>
                <Badge tone="neutral">{user.role.toLowerCase()}</Badge>
                <Button
                  variant="secondary"
                  onClick={() => void handleSignOut()}
                  disabled={logoutMutation.isPending}
                >
                  {logoutMutation.isPending ? 'Signing out...' : 'Sign out'}
                </Button>
              </>
            ) : (
              <>
                <Link
                  to="/login"
                  className="rounded-token px-3 py-1.5 text-sm font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink"
                >
                  Sign in
                </Link>
                <Link
                  to="/signup"
                  className="rounded-token bg-accent px-3.5 py-1.5 text-sm font-medium text-white hover:bg-accent-hover"
                >
                  Create account
                </Link>
              </>
            )}
          </div>

          <button
            type="button"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileMenuOpen}
            aria-controls="mobile-nav-panel"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            className="inline-flex items-center justify-center rounded-token border border-border px-2.5 py-1.5 text-sm font-medium text-ink-secondary hover:bg-surface-muted md:hidden"
          >
            {mobileMenuOpen ? 'Close' : 'Menu'}
          </button>
        </div>

        {mobileMenuOpen ? (
          <div
            id="mobile-nav-panel"
            className="border-t border-border bg-surface px-4 py-3 md:hidden"
          >
            {user ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-border pb-2">
                  <span className="text-sm font-medium text-ink">{user.displayName}</span>
                  <Badge tone="neutral">{user.role.toLowerCase()}</Badge>
                </div>
                <nav aria-label="Mobile navigation" className="flex flex-col gap-1">
                  <NavLink
                    to="/workspace"
                    className={navLinkClass}
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    Workspace
                  </NavLink>
                  <NavLink
                    to="/account"
                    className={navLinkClass}
                    onClick={() => setMobileMenuOpen(false)}
                  >
                    Account
                  </NavLink>
                </nav>
                <Button
                  variant="secondary"
                  className="w-full"
                  onClick={() => void handleSignOut()}
                  disabled={logoutMutation.isPending}
                >
                  {logoutMutation.isPending ? 'Signing out...' : 'Sign out'}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Link
                  to="/login"
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-token border border-border px-3 py-2 text-center text-sm font-medium text-ink"
                >
                  Sign in
                </Link>
                <Link
                  to="/signup"
                  onClick={() => setMobileMenuOpen(false)}
                  className="rounded-token bg-accent px-3 py-2 text-center text-sm font-medium text-white"
                >
                  Create account
                </Link>
              </div>
            )}
          </div>
        ) : null}
      </header>

      <main className="flex-1">{children}</main>
    </div>
  );
}
