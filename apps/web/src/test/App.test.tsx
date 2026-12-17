import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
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

  it('renders dark architectural landing page with interactive example build, product preview tabs, and auth links', async () => {
    const user = userEvent.setup();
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
        name: /From code to container\./i,
      }),
    ).toBeInTheDocument();
    const header = screen.getByRole('banner');
    expect(within(header).getByRole('link', { name: 'DeployForge' })).toHaveAttribute('href', '/');
    expect(header.textContent?.trim()).toBe('DeployForge');
    expect(screen.getAllByRole('link', { name: 'Get started' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Sign in' }).length).toBeGreaterThan(0);
    expect(screen.getByText('Example')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replay demo' })).toBeInTheDocument();
    expect(screen.queryByText('Upcoming')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Live logs' }));
    expect(screen.getByPlaceholderText('Search logs...')).toBeInTheDocument();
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
      if (url.endsWith('/integrations/github/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              configured: false,
              missing: ['GITHUB_APP_ID', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_PRIVATE_KEY_PATH'],
              callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
              userConnected: false,
              githubLogin: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/repository')) {
        return Promise.resolve(
          new Response('null', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/projects/proj-1/config')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ target: 'LOCAL', config: null, variables: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments')) {
        return Promise.resolve(
          new Response(JSON.stringify({ deployments: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/runs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ runs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/build-status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jenkinsConfigured: true,
              jenkinsAvailable: true,
              jenkinsMessage: 'Jenkins build controller connected.',
              registryAvailable: true,
              buildkitConfigured: true,
              trustedRepositories: ['Scorpion950/DeployForge'],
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

    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(deleted).toBe(false);

    const dialogButtons = screen.getAllByRole('button', { name: 'Delete project' });
    await user.click(dialogButtons[dialogButtons.length - 1]);

    await waitFor(() => {
      expect(deleted).toBe(true);
    });
  });

  it('toggles password visibility on signup and login without losing value or submitting', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/signup']);
    const signupPassword = screen.getByLabelText('Password') as HTMLInputElement;
    expect(signupPassword.type).toBe('password');
    expect(signupPassword.autocomplete).toBe('new-password');

    await user.type(signupPassword, 'MySecretPass9');
    const toggleBtn = screen.getByRole('button', { name: 'Show password' });
    toggleBtn.focus();
    await user.keyboard('{Enter}');

    expect(signupPassword.type).toBe('text');
    expect(signupPassword.value).toBe('MySecretPass9');
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // Ensure toggling did not submit signup
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining('/auth/signup'),
      expect.anything(),
    );

    cleanup();
    renderWithRoute(['/login']);
    const loginPassword = screen.getByLabelText('Password') as HTMLInputElement;
    expect(loginPassword.type).toBe('password');
    expect(loginPassword.autocomplete).toBe('current-password');
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(loginPassword.type).toBe('text');
  });

  it('shows actionable GitHub setup message, framework-specific fields, and masked secrets on project detail', async () => {
    const user = userEvent.setup();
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
      if (url.endsWith('/projects/proj-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'GitHub Demo Service',
              slug: 'github-demo-service',
              description: 'Testing repository connection UI',
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-10T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/integrations/github/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              configured: false,
              missing: ['GITHUB_APP_ID', 'GITHUB_PRIVATE_KEY_PATH'],
              callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
              userConnected: false,
              githubLogin: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/repository')) {
        return Promise.resolve(
          new Response('null', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/projects/proj-1/config')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              target: 'LOCAL',
              config: null,
              variables: [
                {
                  id: 'v1',
                  projectId: 'proj-1',
                  target: 'LOCAL',
                  key: 'DB_PASS',
                  isSecret: true,
                  value: null,
                  maskedValue: '••••••••',
                  version: 1,
                  updatedAt: '2026-12-10T10:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments')) {
        return Promise.resolve(
          new Response(JSON.stringify({ deployments: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/runs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ runs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/build-status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jenkinsConfigured: true,
              jenkinsAvailable: true,
              jenkinsMessage: 'Jenkins build controller connected.',
              registryAvailable: true,
              buildkitConfigured: true,
              trustedRepositories: ['Scorpion950/DeployForge'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/proj-1']);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'GitHub Demo Service' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: 'Repository' }));
    await waitFor(() => {
      expect(
        screen.getByText('GitHub App configuration is not complete on this server'),
      ).toBeInTheDocument();
    });

    // Masked secret shown without plaintext in Environment tab
    await user.click(screen.getByRole('tab', { name: 'Environment' }));
    await waitFor(() => {
      expect(screen.getByText('DB_PASS')).toBeInTheDocument();
    });
    expect(screen.getByText('••••••••')).toBeInTheDocument();

    // Framework-specific fields switch cleanly in Configuration tab
    await user.click(screen.getByRole('tab', { name: 'Configuration' }));
    const frameworkSelect = await screen.findByLabelText('Application type');
    expect(screen.getByLabelText('Start command')).toBeInTheDocument();
    expect(screen.queryByLabelText('Static output directory')).not.toBeInTheDocument();

    await user.selectOptions(frameworkSelect, 'REACT_VITE');
    expect(screen.getByLabelText('Static output directory')).toBeInTheDocument();
    expect(screen.queryByLabelText('Start command')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Dockerfile path')).not.toBeInTheDocument();

    await user.selectOptions(frameworkSelect, 'DOCKERFILE');
    expect(screen.getByLabelText('Dockerfile path')).toBeInTheDocument();
    expect(screen.queryByLabelText('Static output directory')).not.toBeInTheDocument();
  });

  it('renders dedicated full-viewport workspace shell with sidebar brand, account menu, and brand-only public header', async () => {
    const user = userEvent.setup();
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

    // No global public banner strip above the workspace
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();

    const sidebar = screen.getByRole('complementary', { name: 'Workspace sidebar' });
    expect(within(sidebar).getByRole('link', { name: 'DeployForge' })).toHaveAttribute(
      'href',
      '/workspace',
    );

    const sidebarNav = within(sidebar).getByRole('navigation', { name: 'Workspace navigation' });
    expect(within(sidebarNav).getByRole('link', { name: 'Projects' })).toHaveAttribute(
      'href',
      '/workspace',
    );
    expect(within(sidebarNav).getByRole('link', { name: 'Account settings' })).toHaveAttribute(
      'href',
      '/account',
    );
    expect(within(sidebarNav).queryByRole('link', { name: 'New project' })).not.toBeInTheDocument();

    // Compact bottom account menu holds Product home, Account settings, and Sign out
    const accountTrigger = within(sidebar).getByRole('button', {
      name: 'Account menu for Asha Rao',
    });
    await user.click(accountTrigger);
    const menu = await screen.findByRole('menu', { name: 'Account menu' });
    expect(within(menu).getByRole('menuitem', { name: 'Product home' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Account settings' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Workspace menu' })).toBeInTheDocument();
  });

  it('queues a prepared snapshot, opens the live run page, deduplicates SSE events, and shows contextual Cancel/Retry actions', async () => {
    const user = userEvent.setup();

    class FakeEventSource {
      static instances: FakeEventSource[] = [];
      static CLOSED = 2;
      url: string;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private listeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();

      constructor(url: string) {
        this.url = url;
        FakeEventSource.instances.push(this);
        queueMicrotask(() => {
          this.onopen?.();
        });
      }

      addEventListener(type: string, cb: (ev: MessageEvent<string>) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }

      emit(type: string, data: unknown) {
        const event = { data: JSON.stringify(data) } as MessageEvent<string>;
        for (const cb of this.listeners.get(type) ?? []) {
          cb(event);
        }
      }

      close() {
        this.readyState = FakeEventSource.CLOSED;
      }
    }

    vi.stubGlobal('EventSource', FakeEventSource);

    const prepared = {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'proj-1',
      target: 'LOCAL',
      status: 'PREPARED',
      githubRepoId: '55501',
      repoFullName: 'asha-gh/private-service',
      branch: 'main',
      commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
      configVersion: 1,
      configSnapshot: {
        framework: 'NODE_SERVICE',
        repoRoot: 'app',
        buildCommand: 'npm run build',
        outputDirectory: null,
        startCommand: 'npm start',
        containerPort: 3000,
        dockerfilePath: null,
        healthCheckPath: '/health',
      },
      variableRefs: [{ key: 'DB_PASS', isSecret: true, version: 1 }],
      createdAt: '2026-12-16T10:00:00.000Z',
    };

    const queuedRun = {
      id: '22222222-2222-4222-8222-222222222222',
      projectId: 'proj-1',
      preparedDeploymentId: prepared.id,
      retryOfRunId: null,
      target: 'LOCAL',
      status: 'QUEUED',
      githubRepoId: '55501',
      repoFullName: 'asha-gh/private-service',
      branch: 'main',
      commitSha: prepared.commitSha,
      configVersion: 1,
      configSnapshot: prepared.configSnapshot,
      variableRefs: prepared.variableRefs,
      attemptNumber: 0,
      maxAttempts: 3,
      cancelRequestedAt: null,
      failureCode: null,
      failureMessage: null,
      failureRetryable: null,
      handoffSummary: null,
      queuedAt: '2026-12-16T10:01:00.000Z',
      startedAt: null,
      readyForBuildAt: null,
      finishedAt: null,
      cancelledAt: null,
      createdAt: '2026-12-16T10:01:00.000Z',
      updatedAt: '2026-12-16T10:01:00.000Z',
    };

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
      if (url.endsWith('/auth/csrf')) {
        return Promise.resolve(
          new Response(JSON.stringify({ csrfToken: 'csrf-token-123456' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'Queue Demo Service',
              slug: 'queue-demo-service',
              description: 'Run queue test',
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-10T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/integrations/github/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              configured: true,
              missing: [],
              callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
              userConnected: true,
              githubLogin: 'asha-gh',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/repository')) {
        return Promise.resolve(new Response('null', { status: 200 }));
      }
      if (url.includes('/projects/proj-1/config')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ target: 'LOCAL', config: null, variables: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments')) {
        return Promise.resolve(
          new Response(JSON.stringify({ deployments: [prepared] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/runs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ runs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/build-status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jenkinsConfigured: true,
              jenkinsAvailable: true,
              jenkinsMessage: 'Jenkins build controller connected.',
              registryAvailable: true,
              buildkitConfigured: true,
              trustedRepositories: ['Scorpion950/DeployForge'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments/queue') && init?.method === 'POST') {
        return Promise.resolve(
          new Response(JSON.stringify(queuedRun), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith(`/projects/proj-1/runs/${queuedRun.id}`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              run: queuedRun,
              events: [
                {
                  id: 'ev-1',
                  seq: 1,
                  deploymentRunId: queuedRun.id,
                  type: 'RUN_QUEUED',
                  level: 'INFO',
                  status: 'QUEUED',
                  attemptNumber: 0,
                  message: 'Queued LOCAL run from prepared snapshot.',
                  metadata: null,
                  createdAt: '2026-12-16T10:01:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/proj-1']);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Queue Demo Service' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: 'Builds' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Build image' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Build image' }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Deployment run' })).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry run' })).not.toBeInTheDocument();
    expect(screen.getByText('Queued LOCAL run from prepared snapshot.')).toBeInTheDocument();

    const stream = FakeEventSource.instances.find((inst) =>
      inst.url.includes(`/runs/${queuedRun.id}/events/stream`),
    );
    expect(stream).toBeDefined();
    if (!stream) throw new Error('Expected run events SSE subscription.');

    // Replayed duplicate seq=1 event must be deduplicated; new seq=2 & terminal state update UI
    await act(async () => {
      stream.emit('deployment-event', {
        id: 'ev-1',
        seq: 1,
        deploymentRunId: queuedRun.id,
        type: 'RUN_QUEUED',
        level: 'INFO',
        status: 'QUEUED',
        attemptNumber: 0,
        message: 'Queued LOCAL run from prepared snapshot.',
        metadata: null,
        createdAt: '2026-12-16T10:01:00.000Z',
      });
      stream.emit('deployment-event', {
        id: 'ev-2',
        seq: 2,
        deploymentRunId: queuedRun.id,
        type: 'RUN_READY_FOR_BUILD',
        level: 'INFO',
        status: 'READY_FOR_BUILD',
        attemptNumber: 1,
        message: 'Preflight checks passed. Run is Ready for build.',
        metadata: null,
        createdAt: '2026-12-16T10:01:05.000Z',
      });
      stream.emit('run-terminal', {
        ...queuedRun,
        status: 'READY_FOR_BUILD',
        attemptNumber: 1,
        readyForBuildAt: '2026-12-16T10:01:05.000Z',
        finishedAt: '2026-12-16T10:01:05.000Z',
      });
    });

    await waitFor(() => {
      expect(screen.getByText('Preflight checks passed. Run is Ready for build.')).toBeInTheDocument();
    });

    expect(screen.getAllByText('Queued LOCAL run from prepared snapshot.')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry run' })).not.toBeInTheDocument();
  });

  it('renders build stages, live log viewer with search/group controls, artifact digest, and Trivy scan summary on Image ready run', async () => {
    const user = userEvent.setup();
    const runId = '33333333-3333-4333-8333-333333333333';
    const digest =
      'sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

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
      if (url.endsWith('/projects/proj-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'Build Sample App',
              slug: 'build-sample-app',
              description: 'Node app',
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-10T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/build-status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jenkinsConfigured: true,
              jenkinsAvailable: true,
              jenkinsMessage: 'Jenkins build controller connected.',
              registryAvailable: true,
              buildkitConfigured: true,
              executionAuthorizedForRepo: true,
              trustedRepositories: ['Scorpion950/DeployForge'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith(`/projects/proj-1/runs/${runId}`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              run: {
                id: runId,
                projectId: 'proj-1',
                preparedDeploymentId: '11111111-1111-4111-8111-111111111111',
                retryOfRunId: null,
                correlationId: 'corr-1',
                autoStartBuild: true,
                target: 'LOCAL',
                status: 'IMAGE_READY',
                githubRepoId: '55501',
                repoFullName: 'Scorpion950/DeployForge',
                branch: 'main',
                commitSha: 'fd75f81000000000000000000000000000000000',
                configVersion: 1,
                configSnapshot: {
                  framework: 'NODE_SERVICE',
                  repoRoot: 'app',
                  buildCommand: null,
                  outputDirectory: null,
                  startCommand: 'npm start',
                  containerPort: 3000,
                  dockerfilePath: null,
                  healthCheckPath: '/',
                },
                variableRefs: [],
                attemptNumber: 1,
                buildAttemptNumber: 1,
                maxAttempts: 3,
                cancelRequestedAt: null,
                failureCode: null,
                failureMessage: null,
                failureRetryable: null,
                handoffSummary: null,
                jenkinsJobName: 'DeployForge-Application-Build',
                jenkinsQueueId: '10',
                jenkinsBuildNumber: 5,
                jenkinsBuildUrl: null,
                queuedAt: '2026-12-16T12:00:00.000Z',
                startedAt: '2026-12-16T12:00:01.000Z',
                readyForBuildAt: '2026-12-16T12:00:02.000Z',
                buildStartedAt: '2026-12-16T12:00:03.000Z',
                buildFinishedAt: '2026-12-16T12:00:18.000Z',
                imageReadyAt: '2026-12-16T12:00:18.000Z',
                timedOutAt: null,
                finishedAt: '2026-12-16T12:00:18.000Z',
                cancelledAt: null,
                createdAt: '2026-12-16T12:00:00.000Z',
                updatedAt: '2026-12-16T12:00:18.000Z',
              },
              events: [],
              stages: [
                {
                  id: 'st-1',
                  deploymentRunId: runId,
                  buildAttemptId: 'att-1',
                  stage: 'IMAGE_GENERATION',
                  orderIndex: 5,
                  status: 'SUCCEEDED',
                  summary: 'Pushed immutable digest.',
                  startedAt: '2026-12-16T12:00:05.000Z',
                  finishedAt: '2026-12-16T12:00:12.000Z',
                  durationMs: 7000,
                },
              ],
              buildAttempts: [],
              latestArtifact: {
                id: 'art-1',
                projectId: 'proj-1',
                deploymentRunId: runId,
                buildAttemptId: 'att-1',
                preparedDeploymentId: '11111111-1111-4111-8111-111111111111',
                githubRepoId: '55501',
                repoFullName: 'Scorpion950/DeployForge',
                commitSha: 'fd75f81000000000000000000000000000000000',
                buildAttemptNumber: 1,
                framework: 'NODE_SERVICE',
                registryType: 'LOCAL_REGISTRY',
                imageRepository: 'df-proj-1',
                imageTag: 'run-33333333-fd75f81-a1',
                imageReference: `localhost:5050/df-proj-1@${digest}`,
                imageDigest: digest,
                localImageId: 'sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
                archiveChecksum: 'sha256:fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321',
                sizeBytes: 52428800,
                jenkinsBuildNumber: 5,
                buildDurationMs: 7000,
                smokeTestStatus: 'PASSED',
                smokeTestHttpStatus: 200,
                smokeTestCheckedAt: '2026-12-16T12:00:17.000Z',
                smokeTestSummary: 'Smoke container responded HTTP 200 on / (port 3000) in 120ms and was removed.',
                verifiedAt: '2026-12-16T12:00:18.000Z',
                retained: true,
                createdAt: '2026-12-16T12:00:18.000Z',
              },
              latestScan: {
                id: 'scan-1',
                deploymentRunId: runId,
                buildAttemptId: 'att-1',
                artifactId: 'art-1',
                scannerName: 'trivy',
                scannerVersion: 'Version: 0.60.0',
                scannedAt: '2026-12-16T12:00:16.000Z',
                criticalCount: 0,
                highCount: 1,
                mediumCount: 2,
                lowCount: 4,
                unknownCount: 0,
                policyOutcome: 'PASSED',
                policySummary: 'Trivy scan passed policy (CRITICAL=0, HIGH=1, MEDIUM=2, LOW=4, UNKNOWN=0).',
                findings: [
                  {
                    vulnerabilityId: 'CVE-2026-1001',
                    packageName: 'busybox',
                    severity: 'HIGH',
                    installedVersion: '1.36.0',
                    fixedVersion: '1.36.1',
                    title: 'Sample CVE',
                  },
                ],
                infrastructureError: null,
                createdAt: '2026-12-16T12:00:16.000Z',
              },
              logs: [
                {
                  id: 'log-1',
                  seq: 1,
                  deploymentRunId: runId,
                  buildAttemptId: 'att-1',
                  stage: 'IMAGE_GENERATION',
                  level: 'INFO',
                  lineNumber: 1,
                  source: 'JENKINS',
                  message: 'BuildKit finished pushing immutable image.',
                  createdAt: '2026-12-16T12:00:12.000Z',
                },
                {
                  id: 'log-2',
                  seq: 2,
                  deploymentRunId: runId,
                  buildAttemptId: 'att-1',
                  stage: 'VULNERABILITY_SCAN',
                  level: 'WARN',
                  lineNumber: 2,
                  source: 'JENKINS',
                  message: 'Found 1 HIGH severity package advisory.',
                  createdAt: '2026-12-16T12:00:16.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute([`/projects/proj-1/runs/${runId}`]);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Immutable OCI artifact' })).toBeInTheDocument();
    });

    expect(screen.getByText(`localhost:5050/df-proj-1@${digest}`)).toBeInTheDocument();
    expect(screen.getByText('Smoke test passed (HTTP 200)')).toBeInTheDocument();
    expect(screen.getByText('50.0 MiB · Built in 7.0 s (Jenkins #5)')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Vulnerability scan' })).toBeInTheDocument();
    expect(screen.getByText('Policy passed')).toBeInTheDocument();
    expect(screen.getByText('BuildKit finished pushing immutable image.')).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText('Search logs...'), 'advisory');
    expect(screen.queryByText('BuildKit finished pushing immutable image.')).not.toBeInTheDocument();
    expect(screen.getByText('Found 1 HIGH severity package advisory.')).toBeInTheDocument();
  });

  it('displays local runtime state, review-before-deploy modal, Open app link, and runtime logs', async () => {
    const user = userEvent.setup();
    const runId = '33333333-3333-4333-8333-333333333333';
    const digest = `sha256:${'b'.repeat(64)}`;
    let deployTriggered = false;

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
      if (url.endsWith('/projects/proj-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'Demo Runtime App',
              slug: 'demo-runtime-app',
              description: 'Testing local deploy UI',
              createdAt: '2026-12-16T10:00:00.000Z',
              updatedAt: '2026-12-16T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/integrations/github/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              configured: true,
              missing: [],
              callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
              userConnected: true,
              githubLogin: 'Scorpion950',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/repository')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'repo-1',
              projectId: 'proj-1',
              installationId: '999',
              githubRepoId: '888',
              ownerLogin: 'Scorpion950',
              repoName: 'DeployForge',
              fullName: 'Scorpion950/DeployForge',
              htmlUrl: 'https://github.com/Scorpion950/DeployForge',
              isPrivate: false,
              defaultBranch: 'main',
              selectedBranch: 'main',
              resolvedCommitSha: 'a'.repeat(40),
              shaResolvedAt: '2026-12-16T10:00:00.000Z',
              updatedAt: '2026-12-16T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.includes('/projects/proj-1/config')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              target: 'LOCAL',
              config: {
                id: 'cfg-1',
                projectId: 'proj-1',
                target: 'LOCAL',
                version: 1,
                framework: 'NODE_SERVICE',
                repoRoot: 'app',
                buildCommand: null,
                outputDirectory: null,
                startCommand: 'npm start',
                containerPort: 3000,
                dockerfilePath: null,
                healthCheckPath: '/',
                updatedAt: '2026-12-16T10:00:00.000Z',
              },
              variables: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              deployments: [
                {
                  id: '22222222-2222-4222-8222-222222222222',
                  projectId: 'proj-1',
                  target: 'LOCAL',
                  status: 'PREPARED',
                  githubRepoId: '888',
                  repoFullName: 'Scorpion950/DeployForge',
                  branch: 'main',
                  commitSha: 'a'.repeat(40),
                  configVersion: 1,
                  configSnapshot: {
                    framework: 'NODE_SERVICE',
                    repoRoot: 'app',
                    buildCommand: null,
                    outputDirectory: null,
                    startCommand: 'npm start',
                    containerPort: 3000,
                    dockerfilePath: null,
                    healthCheckPath: '/',
                  },
                  variableRefs: [{ key: 'API_KEY', isSecret: true, version: 1 }],
                  createdAt: '2026-12-16T10:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments/deploy') && init?.method === 'POST') {
        deployTriggered = true;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              run: {
                id: runId,
                projectId: 'proj-1',
                preparedDeploymentId: '22222222-2222-4222-8222-222222222222',
                retryOfRunId: null,
                correlationId: 'corr-1',
                autoStartBuild: true,
                deployAfterBuild: true,
                target: 'LOCAL',
                status: 'QUEUED',
                githubRepoId: '888',
                repoFullName: 'Scorpion950/DeployForge',
                branch: 'main',
                commitSha: 'a'.repeat(40),
                configVersion: 1,
                configSnapshot: {
                  framework: 'NODE_SERVICE',
                  repoRoot: 'app',
                  buildCommand: null,
                  outputDirectory: null,
                  startCommand: 'npm start',
                  containerPort: 3000,
                  dockerfilePath: null,
                  healthCheckPath: '/',
                },
                variableRefs: [],
                attemptNumber: 0,
                buildAttemptNumber: 0,
                maxAttempts: 3,
                cancelRequestedAt: null,
                failureCode: null,
                failureMessage: null,
                failureRetryable: null,
                handoffSummary: null,
                jenkinsJobName: null,
                jenkinsQueueId: null,
                jenkinsBuildNumber: null,
                jenkinsBuildUrl: null,
                queuedAt: '2026-12-16T10:01:00.000Z',
                startedAt: null,
                readyForBuildAt: null,
                buildStartedAt: null,
                buildFinishedAt: null,
                imageReadyAt: null,
                timedOutAt: null,
                finishedAt: null,
                cancelledAt: null,
                createdAt: '2026-12-16T10:01:00.000Z',
                updatedAt: '2026-12-16T10:01:00.000Z',
              },
              operation: {
                id: 'op-1',
                runtimeId: 'rt-1',
                projectId: 'proj-1',
                target: 'LOCAL',
                type: 'DEPLOY',
                status: 'IN_PROGRESS',
                correlationId: 'corr-1',
                preparedDeploymentId: '22222222-2222-4222-8222-222222222222',
                deploymentRunId: runId,
                artifactId: null,
                targetGeneration: 1,
                phase: 'QUEUED',
                cancelRequestedAt: null,
                failureCode: null,
                failureMessage: null,
                queuedAt: '2026-12-16T10:01:00.000Z',
                startedAt: '2026-12-16T10:01:00.000Z',
                finishedAt: null,
                createdAt: '2026-12-16T10:01:00.000Z',
                updatedAt: '2026-12-16T10:01:00.000Z',
              },
              runtime: {
                id: 'rt-1',
                projectId: 'proj-1',
                target: 'LOCAL',
                routeHostname: 'demo-runtime-app-12345678.localhost',
                routePort: 8083,
                applicationUrl: 'http://demo-runtime-app-12345678.localhost:8083',
                desiredState: 'RUNNING',
                observedState: 'RUNNING',
                activeDeploymentRunId: runId,
                activeArtifactId: 'art-1',
                activePreparedDeploymentId: '22222222-2222-4222-8222-222222222222',
                activeRepoFullName: 'Scorpion950/DeployForge',
                activeBranch: 'main',
                activeCommitSha: 'a'.repeat(40),
                activeFramework: 'NODE_SERVICE',
                activeImageDigest: digest,
                activeImageReference: `localhost:5050/df-proj-1@${digest}`,
                activeConfigVersion: 1,
                activeGeneration: 1,
                nextGeneration: 1,
                currentContainerId: 'ctr-1',
                currentContainerName: 'df-app-proj1-g1',
                currentNetworkName: 'df-net-proj1',
                internalPort: 3000,
                healthCheckPath: '/',
                healthStatus: 'HEALTHY',
                lastHealthHttpStatus: 200,
                lastHealthCheckedAt: '2026-12-16T10:02:00.000Z',
                lastHealthError: null,
                lastDeployedAt: '2026-12-16T10:02:00.000Z',
                stoppedAt: null,
                removedAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
                createdAt: '2026-12-16T10:00:00.000Z',
                updatedAt: '2026-12-16T10:02:00.000Z',
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/runtime')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              runtime: {
                id: 'rt-1',
                projectId: 'proj-1',
                target: 'LOCAL',
                routeHostname: 'demo-runtime-app-12345678.localhost',
                routePort: 8083,
                applicationUrl: 'http://demo-runtime-app-12345678.localhost:8083',
                desiredState: 'RUNNING',
                observedState: 'RUNNING',
                activeDeploymentRunId: runId,
                activeArtifactId: 'art-1',
                activePreparedDeploymentId: '22222222-2222-4222-8222-222222222222',
                activeRepoFullName: 'Scorpion950/DeployForge',
                activeBranch: 'main',
                activeCommitSha: 'a'.repeat(40),
                activeFramework: 'NODE_SERVICE',
                activeImageDigest: digest,
                activeImageReference: `localhost:5050/df-proj-1@${digest}`,
                activeConfigVersion: 1,
                activeGeneration: 1,
                nextGeneration: 1,
                currentContainerId: 'ctr-1',
                currentContainerName: 'df-app-proj1-g1',
                currentNetworkName: 'df-net-proj1',
                internalPort: 3000,
                healthCheckPath: '/',
                healthStatus: 'HEALTHY',
                lastHealthHttpStatus: 200,
                lastHealthCheckedAt: '2026-12-16T10:02:00.000Z',
                lastHealthError: null,
                lastDeployedAt: '2026-12-16T10:02:00.000Z',
                stoppedAt: null,
                removedAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
                createdAt: '2026-12-16T10:00:00.000Z',
                updatedAt: '2026-12-16T10:02:00.000Z',
              },
              activeOperation: null,
              recentOperations: [],
              events: [],
              logs: [
                {
                  id: 'rlog-1',
                  seq: 1,
                  runtimeId: 'rt-1',
                  generation: 1,
                  containerName: 'df-app-proj1-g1',
                  stream: 'stdout',
                  lineNumber: 1,
                  message: 'DeployForge is running at http://localhost:3000',
                  loggedAt: '2026-12-16T10:02:01.000Z',
                  createdAt: '2026-12-16T10:02:01.000Z',
                },
              ],
              runtimeRunnerAvailable: true,
              appGatewayAvailable: true,
              appGatewayPort: 8083,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/runs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ runs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith(`/projects/proj-1/runs/${runId}`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              run: {
                id: runId,
                projectId: 'proj-1',
                preparedDeploymentId: '22222222-2222-4222-8222-222222222222',
                retryOfRunId: null,
                correlationId: 'corr-1',
                autoStartBuild: true,
                deployAfterBuild: true,
                target: 'LOCAL',
                status: 'QUEUED',
                githubRepoId: '888',
                repoFullName: 'Scorpion950/DeployForge',
                branch: 'main',
                commitSha: 'a'.repeat(40),
                configVersion: 1,
                configSnapshot: {
                  framework: 'NODE_SERVICE',
                  repoRoot: 'app',
                  buildCommand: null,
                  outputDirectory: null,
                  startCommand: 'npm start',
                  containerPort: 3000,
                  dockerfilePath: null,
                  healthCheckPath: '/',
                },
                variableRefs: [],
                attemptNumber: 0,
                buildAttemptNumber: 0,
                maxAttempts: 3,
                cancelRequestedAt: null,
                failureCode: null,
                failureMessage: null,
                failureRetryable: null,
                handoffSummary: null,
                jenkinsJobName: null,
                jenkinsQueueId: null,
                jenkinsBuildNumber: null,
                jenkinsBuildUrl: null,
                queuedAt: '2026-12-16T10:01:00.000Z',
                startedAt: null,
                readyForBuildAt: null,
                buildStartedAt: null,
                buildFinishedAt: null,
                imageReadyAt: null,
                timedOutAt: null,
                finishedAt: null,
                cancelledAt: null,
                createdAt: '2026-12-16T10:01:00.000Z',
                updatedAt: '2026-12-16T10:01:00.000Z',
              },
              events: [],
              stages: [],
              buildAttempts: [],
              latestArtifact: null,
              latestScan: null,
              logs: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/build-status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jenkinsConfigured: true,
              jenkinsAvailable: true,
              jenkinsMessage: 'Jenkins build controller connected.',
              registryAvailable: true,
              buildkitConfigured: true,
              executionAuthorizedForRepo: true,
              trustedRepositories: ['Scorpion950/DeployForge'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/proj-1?tab=builds']);

    await waitFor(() => {
      expect(screen.getByText('http://demo-runtime-app-12345678.localhost:8083')).toBeInTheDocument();
    });

    const openLink = screen.getByRole('link', { name: /Open app/i });
    expect(openLink).toHaveAttribute('href', 'http://demo-runtime-app-12345678.localhost:8083');
    expect(openLink).toHaveAttribute('target', '_blank');
    expect(openLink).toHaveAttribute('rel', 'noopener noreferrer');

    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove application' })).toBeInTheDocument();
    expect(screen.getByText('DeployForge is running at http://localhost:3000')).toBeInTheDocument();

    // Open read-only review dialog before triggering Deploy
    await user.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('API_KEY (secret)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm & Deploy' }));

    await waitFor(() => {
      expect(deployTriggered).toBe(true);
    });
  });

  it('persists desktop sidebar collapse across remounts and survives 10 rapid toggles without clearing inputs', async () => {
    window.localStorage.removeItem('df.sidebarCollapsed');
    delete document.documentElement.dataset.sidebarCollapsed;
    const user = userEvent.setup();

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
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/new']);
    const nameInput = (await screen.findByLabelText('Project name')) as HTMLInputElement;
    await user.type(nameInput, 'Unfinished Service');

    // 9 rapid clicks (odd -> collapsed)
    for (let i = 0; i < 9; i++) {
      const btn = screen.getByRole('button', {
        name: i % 2 === 0 ? 'Collapse sidebar' : 'Expand sidebar',
      });
      await user.click(btn);
    }

    expect(window.localStorage.getItem('df.sidebarCollapsed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(nameInput.value).toBe('Unfinished Service');

    // One more click (10th -> expanded), then collapse once and remount to verify persistence
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(window.localStorage.getItem('df.sidebarCollapsed')).toBe('false');
    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    expect(window.localStorage.getItem('df.sidebarCollapsed')).toBe('true');

    cleanup();
    renderWithRoute(['/projects/new']);
    const restoredBtn = await screen.findByRole('button', { name: 'Expand sidebar' });
    expect(restoredBtn).toHaveAttribute('aria-expanded', 'false');
    window.localStorage.removeItem('df.sidebarCollapsed');
    delete document.documentElement.dataset.sidebarCollapsed;
  });

  it('handles mobile drawer focus, Escape dismissal, and route navigation cleanly', async () => {
    const user = userEvent.setup();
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
    const menuBtn = await screen.findByRole('button', { name: 'Workspace menu' });
    await user.click(menuBtn);

    const drawer = await screen.findByRole('dialog', { name: 'Workspace navigation' });
    expect(drawer).toBeInTheDocument();
    expect(document.getElementById('df-app-root')).toHaveProperty('inert', true);

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Workspace navigation' })).not.toBeInTheDocument();
    });
    expect(document.getElementById('df-app-root')).toHaveProperty('inert', false);
    expect(document.activeElement).toBe(menuBtn);

    // Reopen and navigate to Account settings -> closes drawer automatically
    await user.click(menuBtn);
    const mobileNav = await screen.findByRole('navigation', { name: 'Mobile workspace navigation' });
    await user.click(within(mobileNav).getByRole('link', { name: 'Account settings' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Account settings' })).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Workspace navigation' })).not.toBeInTheDocument();
    });
  });

  it('points global brand link to /workspace when signed in on landing and navigates via Product home', async () => {
    const user = userEvent.setup();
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

    renderWithRoute(['/']);
    const header = await screen.findByRole('banner');
    await waitFor(() => {
      expect(within(header).getByRole('link', { name: 'DeployForge' })).toHaveAttribute(
        'href',
        '/workspace',
      );
    });
    expect(screen.getAllByRole('link', { name: 'Open workspace' })[0]).toHaveAttribute(
      'href',
      '/workspace',
    );

    await user.click(within(header).getByRole('link', { name: 'DeployForge' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'No projects yet' })).toBeInTheDocument();
    });

    await user.click(
      screen.getAllByRole('button', { name: 'Account menu for Asha Rao' })[0],
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Product home' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /From code to container\./i })).toBeInTheDocument();
    });
  });

  it('preserves unsaved configuration edits across tab changes and handles workspace search/filters', async () => {
    const user = userEvent.setup();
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
          new Response(
            JSON.stringify({
              projects: [
                {
                  id: 'proj-1',
                  ownerId: 'user-1',
                  name: 'Alpha API',
                  slug: 'alpha-api',
                  description: 'Primary service',
                  createdAt: '2026-12-10T10:00:00.000Z',
                  updatedAt: '2026-12-16T10:00:00.000Z',
                },
                {
                  id: 'proj-2',
                  ownerId: 'user-1',
                  name: 'Beta Web',
                  slug: 'beta-web',
                  description: 'Frontend app',
                  createdAt: '2026-12-10T10:00:00.000Z',
                  updatedAt: '2026-12-15T10:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'Alpha API',
              slug: 'alpha-api',
              description: 'Primary service',
              createdAt: '2026-12-10T10:00:00.000Z',
              updatedAt: '2026-12-16T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/integrations/github/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              configured: true,
              missing: [],
              callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
              userConnected: false,
              githubLogin: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/repository')) {
        return Promise.resolve(new Response('null', { status: 200 }));
      }
      if (url.includes('/projects/proj-1/config')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              target: 'LOCAL',
              config: {
                id: 'cfg-1',
                projectId: 'proj-1',
                target: 'LOCAL',
                version: 1,
                framework: 'NODE_SERVICE',
                repoRoot: 'app',
                buildCommand: null,
                outputDirectory: null,
                startCommand: 'npm start',
                containerPort: 3000,
                dockerfilePath: null,
                healthCheckPath: '/health',
                updatedAt: '2026-12-16T10:00:00.000Z',
              },
              variables: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/runs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ runs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/runtime')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              runtime: null,
              activeOperation: null,
              recentOperations: [],
              events: [],
              logs: [],
              runtimeRunnerAvailable: true,
              appGatewayAvailable: true,
              appGatewayPort: 8083,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/workspace']);
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Alpha API' })).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: 'Beta Web' })).toBeInTheDocument();

    // Filter with no matches -> Clear filters restores
    const searchInput = screen.getByPlaceholderText('Filter by name or repository...');
    await user.type(searchInput, 'nonexistent');
    expect(screen.getByText('No projects match your current filters')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('link', { name: 'Alpha API' })).toBeInTheDocument();

    // Open Alpha API -> edit Configuration -> switch tabs -> verify draft preserved
    await user.click(screen.getByRole('link', { name: 'Alpha API' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Alpha API' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: 'Configuration' }));
    const repoRootInput = (await screen.findByLabelText('Repository root')) as HTMLInputElement;
    await user.clear(repoRootInput);
    await user.type(repoRootInput, 'services/api');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Environment' }));
    expect(await screen.findByText('No variables saved for the LOCAL target yet.')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Configuration' }));
    const preservedInput = (await screen.findByLabelText('Repository root')) as HTMLInputElement;
    expect(preservedInput.value).toBe('services/api');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('shows immediate pending state and real server error on runtime lifecycle actions', async () => {
    const user = userEvent.setup();
    let resolveStop!: (value: Response) => void;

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
      if (url.endsWith('/auth/csrf')) {
        return Promise.resolve(
          new Response(JSON.stringify({ csrfToken: 'csrf-token-123456' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'proj-1',
              ownerId: 'user-1',
              name: 'Lifecycle App',
              slug: 'lifecycle-app',
              description: 'Testing lifecycle error',
              createdAt: '2026-12-16T10:00:00.000Z',
              updatedAt: '2026-12-16T10:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/integrations/github/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              configured: true,
              missing: [],
              callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
              userConnected: false,
              githubLogin: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/repository')) {
        return Promise.resolve(new Response('null', { status: 200 }));
      }
      if (url.includes('/projects/proj-1/config')) {
        return Promise.resolve(
          new Response(JSON.stringify({ target: 'LOCAL', config: null, variables: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/deployments')) {
        return Promise.resolve(
          new Response(JSON.stringify({ deployments: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/runs')) {
        return Promise.resolve(
          new Response(JSON.stringify({ runs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/projects/proj-1/build-status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              jenkinsConfigured: true,
              jenkinsAvailable: true,
              jenkinsMessage: 'OK',
              registryAvailable: true,
              buildkitConfigured: true,
              trustedRepositories: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/runtime')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              runtime: {
                id: 'rt-1',
                projectId: 'proj-1',
                target: 'LOCAL',
                routeHostname: 'lifecycle-app-12345678.localhost',
                routePort: 8083,
                applicationUrl: 'http://lifecycle-app-12345678.localhost:8083',
                desiredState: 'RUNNING',
                observedState: 'RUNNING',
                activeDeploymentRunId: null,
                activeArtifactId: 'art-1',
                activePreparedDeploymentId: null,
                activeRepoFullName: 'Scorpion950/DeployForge',
                activeBranch: 'main',
                activeCommitSha: 'a'.repeat(40),
                activeFramework: 'NODE_SERVICE',
                activeImageDigest: `sha256:${'b'.repeat(64)}`,
                activeImageReference: null,
                activeConfigVersion: 1,
                activeGeneration: 1,
                nextGeneration: 1,
                currentContainerId: 'ctr-1',
                currentContainerName: 'df-app-proj1-g1',
                currentNetworkName: 'df-net-proj1',
                internalPort: 3000,
                healthCheckPath: '/',
                healthStatus: 'HEALTHY',
                lastHealthHttpStatus: 200,
                lastHealthCheckedAt: '2026-12-16T10:02:00.000Z',
                lastHealthError: null,
                lastDeployedAt: '2026-12-16T10:02:00.000Z',
                stoppedAt: null,
                removedAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
                createdAt: '2026-12-16T10:00:00.000Z',
                updatedAt: '2026-12-16T10:02:00.000Z',
              },
              activeOperation: null,
              recentOperations: [],
              events: [],
              logs: [],
              runtimeRunnerAvailable: true,
              appGatewayAvailable: true,
              appGatewayPort: 8083,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/projects/proj-1/runtime/stop') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveStop = resolve;
        });
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/proj-1?tab=builds']);
    const stopBtn = await screen.findByRole('button', { name: 'Stop' });
    await user.click(stopBtn);

    expect(screen.getByRole('button', { name: 'Stopping...' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeDisabled();

    resolveStop(
      new Response(
        JSON.stringify({
          statusCode: 503,
          code: 'RUNNER_UNAVAILABLE',
          message: 'runtime-runner rejected stop request.',
          timestamp: '2026-12-16T10:03:00.000Z',
          path: '/api/v1/projects/proj-1/runtime/stop',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByText('runtime-runner rejected stop request.')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  });

  it('shows disabled AWS setup checklist cleanly and renders plan diffs, RBAC gate, and destroy confirmation', async () => {
    const user = userEvent.setup();
    const { calculateAwsDemoCostEstimate } = await import('@deployforge/contracts');
    const planCost = calculateAwsDemoCostEstimate({
      instanceType: 't3.micro',
      rootVolumeSizeGb: 30,
      assignPublicIp: true,
      enableEcr: true,
      demoHours: 4,
    });

    let infraMode: 'disabled' | 'pending_plan_non_operator' | 'approved_destroy_operator' =
      'disabled';
    let destroyExecCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/auth/session')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                user: {
                  id: 'u1',
                  email: 'dev@example.com',
                  displayName: 'Dev User',
                  role: infraMode === 'approved_destroy_operator' ? 'ADMINISTRATOR' : 'DEVELOPER',
                  createdAt: '2026-12-16T10:00:00.000Z',
                },
                csrfToken: 'csrf-tok-infra',
                expiresAt: '2026-12-17T10:00:00.000Z',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-1')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'proj-1',
                name: 'Cloud Readiness App',
                slug: 'cloud-readiness-app',
                description: 'Infrastructure UI test',
                createdAt: '2026-12-16T10:00:00.000Z',
                updatedAt: '2026-12-16T10:00:00.000Z',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/integrations/github/status')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                configured: false,
                missing: ['GITHUB_APP_ID'],
                callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
                userConnected: false,
                githubLogin: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-1/repository')) {
          return Promise.resolve(new Response('null', { status: 200 }));
        }
        if (url.includes('/projects/proj-1/config')) {
          return Promise.resolve(
            new Response(JSON.stringify({ target: 'LOCAL', config: null, variables: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.endsWith('/projects/proj-1/runs') || url.endsWith('/projects/proj-1/deployments')) {
          return Promise.resolve(
            new Response(JSON.stringify({ runs: [], deployments: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.endsWith('/projects/proj-1/runtime')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runtime: null,
                activeOperation: null,
                recentOperations: [],
                events: [],
                logs: [],
                runtimeRunnerAvailable: true,
                appGatewayAvailable: true,
                appGatewayPort: 8083,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (
          url.endsWith('/projects/proj-1/infrastructure/plans/plan-destroy/execute') &&
          init?.method === 'POST'
        ) {
          destroyExecCalls += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                environment: {
                  id: 'env-1',
                  projectId: 'proj-1',
                  provider: 'AWS',
                  environmentName: 'aws-demo',
                  stackId: '11111111-1111-4111-8111-111111111111',
                  status: 'DESTROYING',
                  accountIdMasked: '********4921',
                  region: 'ap-south-1',
                  availabilityZone: 'ap-south-1a',
                  desiredConfigVersion: 1,
                  desiredConfig: null,
                  backendBucketMasked: 'df-sta***demo',
                  backendKey: 'projects/key/terraform.tfstate',
                  backendRegion: 'ap-south-1',
                  stateLineage: null,
                  stateSerial: 1,
                  sourceHash: null,
                  lockfileHash: null,
                  verifiedAccountIdMasked: '********4921',
                  verifiedRegion: 'ap-south-1',
                  verifiedAt: null,
                  observedResources: null,
                  driftDetected: false,
                  lastDriftCheckedAt: null,
                  lastPlanAt: null,
                  lastAppliedAt: null,
                  destroyedAt: null,
                  lastErrorCode: null,
                  lastErrorMessage: null,
                  lastResidualReport: null,
                  createdAt: '2026-12-16T10:00:00.000Z',
                  updatedAt: '2026-12-16T10:05:00.000Z',
                },
                operation: {
                  id: 'op-d1',
                  environmentId: 'env-1',
                  projectId: 'proj-1',
                  planId: 'plan-destroy',
                  type: 'DESTROY_APPLY',
                  status: 'QUEUED',
                  correlationId: 'corr-1',
                  phase: 'QUEUED',
                  attemptNumber: 1,
                  cancelRequestedAt: null,
                  failureCode: null,
                  failureMessage: null,
                  queuedAt: '2026-12-16T10:05:00.000Z',
                  startedAt: null,
                  finishedAt: null,
                  createdAt: '2026-12-16T10:05:00.000Z',
                  updatedAt: '2026-12-16T10:05:00.000Z',
                },
              }),
              { status: 202, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-1/infrastructure')) {
          if (infraMode === 'disabled') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  capability: {
                    awsEnabled: false,
                    defaultRegion: 'ap-south-1',
                    allowedRegions: ['ap-south-1'],
                    activeEnvironmentCap: 1,
                    activeEnvironmentCount: 0,
                    backendConfigured: false,
                    stateBucketMasked: null,
                    planProfileConfigured: false,
                    applyProfileConfigured: false,
                    canRequestPlan: false,
                    canApprove: false,
                    operatorPolicySummary: 'Requires operator approval.',
                    setupRequirements: [
                      'Enable opt-in AWS mode in .env.dev (INFRA_AWS_ENABLED=true) and start the isolated aws-infra Compose profile.',
                    ],
                    pricingRetrievedDate: '2026-12-16',
                  },
                  environment: null,
                  activeOperation: null,
                  pendingPlan: null,
                  recentPlans: [],
                  recentOperations: [],
                  events: [],
                  previewCostEstimate: planCost,
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              ),
            );
          }

          const isDestroy = infraMode === 'approved_destroy_operator';
          return Promise.resolve(
            new Response(
              JSON.stringify({
                capability: {
                  awsEnabled: true,
                  defaultRegion: 'ap-south-1',
                  allowedRegions: ['ap-south-1'],
                  activeEnvironmentCap: 1,
                  activeEnvironmentCount: 1,
                  backendConfigured: true,
                  stateBucketMasked: 'df-sta***demo',
                  planProfileConfigured: true,
                  applyProfileConfigured: true,
                  canRequestPlan: true,
                  canApprove: isDestroy,
                  operatorPolicySummary: isDestroy
                    ? 'Authorized operator.'
                    : 'Project owners can request read-only plans only.',
                  setupRequirements: [],
                  pricingRetrievedDate: '2026-12-16',
                },
                environment: {
                  id: 'env-1',
                  projectId: 'proj-1',
                  provider: 'AWS',
                  environmentName: 'aws-demo',
                  stackId: '11111111-1111-4111-8111-111111111111',
                  status: isDestroy ? 'READY' : 'AWAITING_APPROVAL',
                  accountIdMasked: '********4921',
                  region: 'ap-south-1',
                  availabilityZone: 'ap-south-1a',
                  desiredConfigVersion: 1,
                  desiredConfig: null,
                  backendBucketMasked: 'df-sta***demo',
                  backendKey: 'projects/key/terraform.tfstate',
                  backendRegion: 'ap-south-1',
                  stateLineage: null,
                  stateSerial: 1,
                  sourceHash: null,
                  lockfileHash: null,
                  verifiedAccountIdMasked: '********4921',
                  verifiedRegion: 'ap-south-1',
                  verifiedAt: null,
                  observedResources: null,
                  driftDetected: false,
                  lastDriftCheckedAt: null,
                  lastPlanAt: null,
                  lastAppliedAt: null,
                  destroyedAt: null,
                  lastErrorCode: null,
                  lastErrorMessage: null,
                  lastResidualReport: null,
                  createdAt: '2026-12-16T10:00:00.000Z',
                  updatedAt: '2026-12-16T10:02:00.000Z',
                },
                activeOperation: null,
                pendingPlan: {
                  id: isDestroy ? 'plan-destroy' : 'plan-create',
                  environmentId: 'env-1',
                  projectId: 'proj-1',
                  intent: isDestroy ? 'DESTROY' : 'CREATE',
                  approvalStatus: isDestroy ? 'APPROVED' : 'PENDING',
                  isDestroyPlan: isDestroy,
                  accountIdMasked: '********4921',
                  region: 'ap-south-1',
                  desiredConfigVersion: 1,
                  normalizedInputs: {
                    environmentName: 'aws-demo',
                    region: 'ap-south-1',
                    availabilityZone: 'ap-south-1a',
                    instanceType: 't3.micro',
                    vpcCidr: '10.20.0.0/16',
                    publicSubnetCidr: '10.20.1.0/24',
                    rootVolumeSizeGb: 30,
                    rootVolumeDeleteOnTermination: true,
                    assignPublicIp: true,
                    enableEcr: true,
                    instanceProfileName: 'DeployForgeEC2Role',
                    pinnedAmiId: null,
                    estimatedDemoHours: 4,
                    preflightAcknowledgements: {
                      confirmedAccountAndBilling: true,
                      confirmedServiceQuotas: true,
                      acknowledgedCostAndUnknowns: true,
                      operatorNotes: '',
                    },
                  },
                  planSha256: 'abc123def456'.padEnd(64, '0'),
                  sourceHash: '1'.repeat(64),
                  lockfileHash: '2'.repeat(64),
                  terraformVersion: '1.17.3',
                  providerVersion: '~> 5.95.0',
                  stateLineage: null,
                  stateSerial: null,
                  changeSummary: {
                    counts: isDestroy
                      ? { create: 0, update: 0, replace: 0, delete: 1, read: 0, noOp: 0 }
                      : { create: 1, update: 0, replace: 0, delete: 0, read: 0, noOp: 0 },
                    resources: [
                      {
                        address: 'module.compute.aws_instance.host',
                        resourceType: 'aws_instance',
                        name: 'host',
                        action: isDestroy ? 'delete' : 'create',
                        beforeSummary: {},
                        afterSummary: isDestroy ? {} : { instance_type: 't3.micro' },
                        sensitiveKeysRedacted: [],
                        unknownAfterKeys: [],
                      },
                    ],
                    truncated: false,
                  },
                  riskFlags: [],
                  costEstimate: planCost,
                  hasChanges: true,
                  expiresAt: '2026-12-17T12:00:00.000Z',
                  approvedByUserId: isDestroy ? 'u1' : null,
                  approvedByDisplayName: isDestroy ? 'Dev User' : null,
                  approvedAt: isDestroy ? '2026-12-16T10:02:00.000Z' : null,
                  approvalNote: null,
                  rejectedByUserId: null,
                  rejectedByDisplayName: null,
                  rejectedAt: null,
                  rejectionReason: null,
                  consumedAt: null,
                  createdAt: '2026-12-16T10:01:00.000Z',
                },
                recentPlans: [],
                recentOperations: [],
                events: [],
                previewCostEstimate: planCost,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      }),
    );

    const view1 = renderWithRoute(['/projects/proj-1?tab=infrastructure']);
    expect(await screen.findByText('AWS infrastructure is disabled by default')).toBeInTheDocument();
    expect(screen.getByText('Disabled (safe default)')).toBeInTheDocument();
    expect(screen.getAllByText(/Unknown \(usage\)/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Request Terraform plan' })).toBeDisabled();
    view1.unmount();

    // Pending plan for non-operator developer shows diff inspector without Approve button
    infraMode = 'pending_plan_non_operator';
    const view2 = renderWithRoute(['/projects/proj-1?tab=infrastructure']);
    expect(await screen.findByText('Reviewed Terraform Plan (CREATE)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Inspect diff' }));
    expect(screen.getByText('instance_type')).toBeInTheDocument();
    expect(screen.getAllByText('t3.micro').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('button', { name: 'Approve plan' })).not.toBeInTheDocument();
    view2.unmount();

    // Approved destroy plan requires typing exact environment name 'aws-demo'
    infraMode = 'approved_destroy_operator';
    renderWithRoute(['/projects/proj-1?tab=infrastructure']);
    const execDestroyBtn = await screen.findByRole('button', { name: 'Authorize & destroy' });
    expect(execDestroyBtn).toBeDisabled();
    await user.type(
      screen.getByLabelText('Type environment name to confirm destroy'),
      'aws-demo',
    );
    expect(execDestroyBtn).toBeEnabled();
    await user.click(execDestroyBtn);
    await waitFor(() => expect(destroyExecCalls).toBe(1));
  });

  it('supports switching between Local Mode and AWS runtime with ECR inventory protection', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.endsWith('/auth/session')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                user: {
                  id: 'u-op',
                  email: 'op@example.com',
                  displayName: 'Ops User',
                  role: 'ADMINISTRATOR',
                  createdAt: '2026-12-10T10:00:00.000Z',
                  updatedAt: '2026-12-10T10:00:00.000Z',
                },
                csrfToken: 'csrf-token-123456',
                expiresAt: '2026-12-17T12:00:00.000Z',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-aws')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'proj-aws',
                ownerId: 'u-op',
                name: 'AWS Demo App',
                slug: 'aws-demo-app',
                description: 'Node app deployed to EC2 via SSM',
                createdAt: '2026-12-10T10:00:00.000Z',
                updatedAt: '2026-12-10T10:00:00.000Z',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/integrations/github/status')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                configured: true,
                missing: [],
                callbackUrl: 'http://localhost:8081/api/v1/integrations/github/callback',
                userConnected: true,
                githubLogin: 'opuser',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/integrations/infra/aws-runtime-status')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                awsInfraEnabled: true,
                awsRuntimeEnabled: true,
                runtimeProfileConfigured: true,
                workerAlive: true,
                workerHeartbeatAt: '2026-12-16T18:00:00.000Z',
                defaultRegion: 'ap-south-1',
                canDeployToAws: true,
                setupRequirements: [],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-aws/repository')) {
          return Promise.resolve(new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (url.includes('/projects/proj-aws/config')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ target: 'LOCAL', config: null, variables: [] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-aws/deployments')) {
          return Promise.resolve(new Response(JSON.stringify({ deployments: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (url.endsWith('/projects/proj-aws/runs')) {
          return Promise.resolve(new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        if (url.endsWith('/projects/proj-aws/build-status')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jenkinsConfigured: true,
                jenkinsAvailable: true,
                jenkinsMessage: 'OK',
                registryAvailable: true,
                buildkitConfigured: true,
                trustedRepositories: ['Scorpion950/sample-app'],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.includes('/projects/proj-aws/runtime?target=AWS')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runtime: {
                  id: 'rt-aws',
                  projectId: 'proj-aws',
                  target: 'AWS',
                  routeHostname: '203.0.113.50',
                  routePort: 80,
                  applicationUrl: 'http://203.0.113.50',
                  desiredState: 'RUNNING',
                  observedState: 'RUNNING',
                  activeDeploymentRunId: 'run-1',
                  activeArtifactId: 'art-1',
                  activePreparedDeploymentId: 'prep-1',
                  activeRepoFullName: 'Scorpion950/sample-app',
                  activeBranch: 'main',
                  activeCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
                  activeFramework: 'NODE_SERVICE',
                  activeImageDigest: 'sha256:' + 'a'.repeat(64),
                  activeImageReference: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo@sha256:' + 'a'.repeat(64),
                  activeConfigVersion: 2,
                  activeGeneration: 3,
                  nextGeneration: 3,
                  currentContainerId: 'ctr-123',
                  currentContainerName: 'df-app-3',
                  currentNetworkName: 'df_app_net',
                  internalPort: 3000,
                  healthCheckPath: '/health',
                  healthStatus: 'HEALTHY',
                  lastHealthHttpStatus: 200,
                  lastHealthCheckedAt: '2026-12-16T18:05:00.000Z',
                  lastHealthError: null,
                  lastDeployedAt: '2026-12-16T18:05:00.000Z',
                  stoppedAt: null,
                  removedAt: null,
                  lastErrorCode: null,
                  lastErrorMessage: null,
                  awsAccountIdMasked: '********3333',
                  awsRegion: 'ap-south-1',
                  ec2InstanceId: 'i-0abc123def456',
                  publicIp: '203.0.113.50',
                  ecrRepositoryUrl: '111122223333.dkr.ecr.ap-south-1.amazonaws.com/df-demo',
                  activeReleaseMarker: 'gen-3-abcdef1',
                  reachabilityStatus: 'VERIFIED',
                  reachabilityCheckedAt: '2026-12-16T18:05:00.000Z',
                  reachabilityError: null,
                  allowedIngressCidr: '198.51.100.20/32',
                  ssmDocumentName: 'df-demo-1234abcd-app-runtime',
                  lastCommandId: 'cmd-123',
                  createdAt: '2026-12-16T18:00:00.000Z',
                  updatedAt: '2026-12-16T18:05:00.000Z',
                },
                activeOperation: null,
                recentOperations: [],
                events: [],
                logs: [],
                runtimeRunnerAvailable: true,
                appGatewayAvailable: true,
                appGatewayPort: 8083,
                awsCapability: {
                  awsInfraEnabled: true,
                  awsRuntimeEnabled: true,
                  runtimeProfileConfigured: true,
                  workerAlive: true,
                  workerHeartbeatAt: '2026-12-16T18:05:00.000Z',
                  defaultRegion: 'ap-south-1',
                  canDeployToAws: true,
                  setupRequirements: [],
                },
                infraEnvironment: {
                  id: 'env-aws',
                  projectId: 'proj-aws',
                  provider: 'AWS',
                  environmentName: 'aws-demo',
                  stackId: 'stack-1234',
                  status: 'READY',
                  accountIdMasked: '********3333',
                  region: 'ap-south-1',
                  availabilityZone: 'ap-south-1a',
                  desiredConfigVersion: 1,
                  desiredConfig: null,
                  backendBucketMasked: 'df-***demo',
                  backendKey: 'projects/proj-aws/terraform.tfstate',
                  backendRegion: 'ap-south-1',
                  stateLineage: 'lin-1',
                  stateSerial: 1,
                  sourceHash: '1'.repeat(64),
                  lockfileHash: '2'.repeat(64),
                  verifiedAccountIdMasked: '********3333',
                  verifiedRegion: 'ap-south-1',
                  verifiedAt: '2026-12-16T17:50:00.000Z',
                  observedResources: null,
                  driftDetected: false,
                  lastDriftCheckedAt: null,
                  lastPlanAt: null,
                  lastAppliedAt: null,
                  destroyedAt: null,
                  lastErrorCode: null,
                  lastErrorMessage: null,
                  lastResidualReport: null,
                  createdAt: '2026-12-16T17:00:00.000Z',
                  updatedAt: '2026-12-16T17:50:00.000Z',
                },
                pendingAwsDeployment: null,
                latestAwsPublication: null,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.includes('/projects/proj-aws/runtime')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runtime: null,
                activeOperation: null,
                recentOperations: [],
                events: [],
                logs: [],
                runtimeRunnerAvailable: true,
                appGatewayAvailable: true,
                appGatewayPort: 8083,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.endsWith('/projects/proj-aws/infrastructure')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                capability: {
                  awsEnabled: true,
                  defaultRegion: 'ap-south-1',
                  allowedRegions: ['ap-south-1'],
                  activeEnvironmentCap: 1,
                  activeEnvironmentCount: 1,
                  backendConfigured: true,
                  stateBucketMasked: 'df-***demo',
                  planProfileConfigured: true,
                  applyProfileConfigured: true,
                  canRequestPlan: true,
                  canApprove: true,
                  operatorPolicySummary: 'Operator',
                  setupRequirements: [],
                  pricingRetrievedDate: '2026-12-16',
                },
                environment: null,
                activeOperation: null,
                pendingPlan: null,
                recentPlans: [],
                recentOperations: [],
                events: [],
                previewCostEstimate: {
                  currency: 'USD',
                  region: 'ap-south-1',
                  source: 'AWS Pricing',
                  retrievedDate: '2026-12-16',
                  calculatorUrl: 'https://calculator.aws/',
                  assumptionsSummary: 'Demo',
                  scenarios: {
                    shortDemo: { id: 'shortDemo', label: '4h', knownTotalUsd: 0.05, hasUnknownVariableCosts: true, items: [] },
                    monthly730h: { id: 'monthly730h', label: '730h', knownTotalUsd: 12.1, hasUnknownVariableCosts: true, items: [] },
                  },
                  lifecycleImpact: {
                    whileStoppedMonthlyUsd: 2.5,
                    whileStoppedNotes: 'EBS remains',
                    afterDestroyMonthlyEstimateNote: 'No compute',
                  },
                  exclusions: [],
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      }),
    );

    renderWithRoute(['/projects/proj-aws?tab=builds']);
    await waitFor(() => {
      expect(screen.getByText('Local application runtime')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: 'AWS' }));
    await waitFor(() => {
      expect(screen.getByText('AWS EC2 application runtime')).toBeInTheDocument();
    });
    expect(screen.getByText('Verified public Nginx endpoint')).toBeInTheDocument();
    expect(screen.getByText('http://203.0.113.50')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open app/i })).toHaveAttribute(
      'href',
      'http://203.0.113.50',
    );
  });
});
