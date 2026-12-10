import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';

function renderWithRoute(initialEntries: string[]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={initialEntries}>
        <AppRoutes />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('DeployForge web UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders landing page with product explanation and signup/login links', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            statusCode: 401,
            code: 'SESSION_MISSING',
            message: 'Authentication is required.',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    renderWithRoute(['/']);

    expect(
      screen.getByRole('heading', {
        name: /DeployForge organizes your path from trusted repository to running service/i,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Create account' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Sign in' }).length).toBeGreaterThan(0);
  });

  it('shows intentional empty state with Create project CTA for a new authenticated user', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/auth/session')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: {
                id: 'user-1',
                email: 'asha@example.com',
                displayName: 'Asha Rao',
                role: 'DEVELOPER',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
              csrfToken: 'csrf-token-123456',
              expiresAt: '2026-12-11T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }

      if (url.endsWith('/projects')) {
        return Promise.resolve(
          new Response(JSON.stringify({ projects: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }

      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/workspace']);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    });
    expect(screen.getAllByRole('link', { name: 'Create project' }).length).toBeGreaterThan(0);
  });

  it('surfaces server-side validation or duplicate email errors on signup', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/auth/session')) {
        return Promise.resolve(new Response('{}', { status: 401 }));
      }
      if (url.endsWith('/auth/csrf')) {
        return Promise.resolve(
          new Response(JSON.stringify({ csrfToken: 'csrf-token-123456' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/auth/signup')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              statusCode: 409,
              code: 'EMAIL_ALREADY_EXISTS',
              message: 'An account with that email address already exists.',
              timestamp: '2026-12-10T10:00:00.000Z',
              path: '/api/v1/auth/signup',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/signup']);

    await user.type(screen.getByLabelText('Display name'), 'Asha Rao');
    await user.type(screen.getByLabelText('Email address'), 'asha@example.com');
    await user.type(screen.getByLabelText('Password'), 'super-secure-pass');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() => {
      expect(
        screen.getByText('An account with that email address already exists.'),
      ).toBeInTheDocument();
    });
  });

  it('requires explicit confirmation before deleting a project', async () => {
    const user = userEvent.setup();
    let deleted = false;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/session')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: {
                id: 'user-1',
                email: 'asha@example.com',
                displayName: 'Asha Rao',
                role: 'DEVELOPER',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
              csrfToken: 'csrf-token-123456',
              expiresAt: '2026-12-11T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1') && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'Sample Service',
              slug: 'sample-service',
              description: 'Demo service',
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-10T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1') && init?.method === 'DELETE') {
        deleted = true;
        return Promise.resolve(
          new Response(JSON.stringify({ message: 'Project deleted.' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects')) {
        return Promise.resolve(
          new Response(JSON.stringify({ projects: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/proj-1']);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Sample Service' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(deleted).toBe(false);

    const dialogButtons = screen.getAllByRole('button', { name: 'Delete project' });
    await user.click(dialogButtons[dialogButtons.length - 1]);

    await waitFor(() => {
      expect(deleted).toBe(true);
    });
  });
});
