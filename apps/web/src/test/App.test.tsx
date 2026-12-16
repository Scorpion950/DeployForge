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
              name: 'Brick 2 Service',
              slug: 'brick-2-service',
              description: 'Testing Brick 2 UI',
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
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderWithRoute(['/projects/proj-1']);

    await waitFor(() => {
      expect(
        screen.getByText('GitHub App configuration is not complete on this server'),
      ).toBeInTheDocument();
    });

    // Masked secret shown without plaintext
    expect(screen.getByText('DB_PASS')).toBeInTheDocument();
    expect(screen.getByText('••••••••')).toBeInTheDocument();

    // Framework-specific fields switch cleanly
    const frameworkSelect = screen.getByLabelText('Application type');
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

  it('renders only the DeployForge wordmark in header while preserving signed-in body navigation', async () => {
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

    const header = screen.getByRole('banner');
    expect(within(header).getAllByRole('link')).toHaveLength(1);
    expect(within(header).getByRole('link', { name: 'DeployForge' })).toHaveAttribute(
      'href',
      '/workspace',
    );
    expect(within(header).queryByRole('button')).not.toBeInTheDocument();
    expect(header.textContent?.trim()).toBe('DeployForge');

    const main = screen.getByRole('main');
    expect(within(main).getByRole('link', { name: 'Projects' })).toHaveAttribute(
      'href',
      '/workspace',
    );
    expect(within(main).getByRole('link', { name: 'Account settings' })).toHaveAttribute(
      'href',
      '/account',
    );
    expect(within(main).getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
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
              name: 'Brick 3 Service',
              slug: 'brick-3-service',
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
      expect(screen.getByRole('button', { name: 'Queue deployment' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Queue deployment' }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Deployment run' })).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry run' })).not.toBeInTheDocument();
    expect(screen.getByText('Queued LOCAL run from prepared snapshot.')).toBeInTheDocument();

    const stream = FakeEventSource.instances[0];
    expect(stream).toBeDefined();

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
});
