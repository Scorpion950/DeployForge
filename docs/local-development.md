# DeployForge Local Development Guide

This guide documents how to run, operate, and verify the **DeployForge Platform** local development stack (`compose.dev.yaml`, bound to `http://127.0.0.1:8081`).

> **Note:** The standalone sample fixture (`compose.yaml`, `app/`, `nginx/default.conf`) continues to run independently on port `8080` and is unaffected by the platform dev stack.

## Prerequisites

- **Docker Desktop** (sufficient for the standard setup path—dependencies and builds run inside containers)
- **PowerShell** (`powershell.exe` or `pwsh`)
- Optional for host-side development/testing: **Node.js >= 22** and **pnpm >= 10**

## Quick Start (Reproducible Setup)

Run from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup/dev.ps1
```

What this script does safely on first launch and reruns:
1. Checks that Docker Desktop is running.
2. Initializes git-ignored `.env.dev` from `.env.example` with generated `POSTGRES_PASSWORD`, `SESSION_SECRET`, and 32-byte `APP_ENCRYPTION_KEY` (64-char hex) values if `.env.dev` does not yet exist (preserving existing secrets on reruns and upgrading legacy single-origin `APP_ORIGIN` to include both `http://localhost:8081` and `http://127.0.0.1:8081`).
3. Builds and starts `compose.dev.yaml` (`deployforge-platform-dev`) — services: `postgres`, `redis`, `migrate`, `api`, `worker`, `web`, and `gateway` — applying checked-in Prisma migrations before `api` and `worker` start.
4. Waits for `http://127.0.0.1:8081/api/v1/health/ready` and `http://127.0.0.1:8081/` to return healthy responses.
5. Prints the application and OpenAPI documentation URLs.

## Local HTTP Cookie & Origin Settings

- Local dev gateway traffic uses plain HTTP at `http://localhost:8081` and `http://127.0.0.1:8081`, so `.env.dev` sets `COOKIE_SECURE=false` and `APP_ORIGIN=http://localhost:8081,http://127.0.0.1:8081`.
- For GitHub App OAuth flows, use `http://localhost:8081` consistently so the `SameSite=Lax` session cookie matches `GITHUB_CALLBACK_URL=http://localhost:8081/api/v1/integrations/github/callback`.
- See [docs/github-setup.md](github-setup.md) for creating a GitHub App and placing `.local-secrets/github-app.pem` (mounted read-only at `/run/secrets/deployforge-github-app.pem` in both `api` and `worker`).
- In HTTPS deployments, **always** set `COOKIE_SECURE=true` and an explicit HTTPS `APP_ORIGIN` so session and CSRF cookies are transmitted exclusively over TLS.

## Lifecycle & Operations Commands

Run all commands from the repository root (`E:\My Projects\DeployForge`).

### Start / Rebuild

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml up --build -d
```

### Stop (preserves PostgreSQL and Redis named volumes)

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml down
```

### Restart

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml restart
```

### View Logs (`api`, `worker`, `gateway`, `migrate`)

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml logs -f
docker compose --env-file .env.dev -f compose.dev.yaml logs --tail 100 api worker gateway
```

### Worker & Outbox Recovery Operations

Stop or start only the `worker` service (useful for observing queued state and recovery):

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml stop worker
docker compose --env-file .env.dev -f compose.dev.yaml start worker
```

Check migration status or apply migrations manually:

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml run --rm migrate
```

Inspect pending outbox rows or active runs (read-only):

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml exec -T postgres psql -U deployforge -d deployforge_dev -c "SELECT id, status, attempt_number, target, created_at FROM deployment_runs ORDER BY created_at DESC LIMIT 10;"
docker compose --env-file .env.dev -f compose.dev.yaml exec -T postgres psql -U deployforge -d deployforge_dev -c "SELECT id, deployment_run_id, status, publish_attempts, last_error FROM deployment_outbox WHERE status = 'PENDING';"
```

## Code Quality, Test & Build Commands

Run from the repository root:

### Lint

```powershell
pnpm lint
```

### Typecheck

```powershell
pnpm typecheck
```

### Automated Tests

Unit & web component tests:

```powershell
pnpm test
```

Full API & Worker integration tests against an isolated test database and Redis (never run against `deployforge_dev` so developer data stays untouched):

```powershell
$env:DATABASE_URL="postgresql://deployforge:<POSTGRES_PASSWORD>@127.0.0.1:<ISOLATED_TEST_PORT>/deployforge_test?schema=public"
$env:REDIS_URL="redis://127.0.0.1:<ISOLATED_REDIS_PORT>"
pnpm --filter @deployforge/api test
pnpm --filter @deployforge/worker test
```

### Production Builds

```powershell
pnpm build
```

## Endpoints

- **Web App (Nginx Gateway):** `http://localhost:8081` (or `http://127.0.0.1:8081`)
- **API Base:** `http://localhost:8081/api/v1`
- **SSE Run Events Stream:** `http://localhost:8081/api/v1/projects/:id/runs/:runId/events/stream`
- **OpenAPI Swagger UI:** `http://localhost:8081/api/v1/docs`
- **OpenAPI JSON Spec:** `http://localhost:8081/api/v1/docs-json`
- **Liveness Probe:** `http://localhost:8081/api/v1/health/live`
- **Readiness Probe:** `http://localhost:8081/api/v1/health/ready`
