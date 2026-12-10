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
2. Initializes git-ignored `.env.dev` from `.env.example` with generated `POSTGRES_PASSWORD` and `SESSION_SECRET` values if `.env.dev` does not yet exist (preserving existing secrets on reruns).
3. Builds and starts `compose.dev.yaml` (`deployforge-platform-dev`) and applies checked-in Prisma migrations.
4. Waits for `http://127.0.0.1:8081/api/v1/health/ready` and `http://127.0.0.1:8081/` to return healthy responses.
5. Prints the application and OpenAPI documentation URLs.

## Local HTTP Cookie Setting

- Local dev gateway traffic uses plain HTTP at `http://127.0.0.1:8081`, so `.env.dev` sets `COOKIE_SECURE=false` to allow the browser to store the `HttpOnly`, `SameSite=Lax` session cookie (`df_session`).
- In HTTPS deployments, **always** set `COOKIE_SECURE=true` (as documented in `.env.example`) so session and CSRF cookies are transmitted exclusively over TLS.

## Lifecycle & Operations Commands

Run all commands from the repository root (`E:\My Projects\DeployForge`).

### Start

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml up -d --build
```

### Stop (preserves PostgreSQL and Redis named volumes)

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml down
```

### Restart

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml restart
```

### View Logs

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml logs -f
docker compose --env-file .env.dev -f compose.dev.yaml logs --tail 100 api gateway
```

### Run Database Migrations

```powershell
docker compose --env-file .env.dev -f compose.dev.yaml run --rm migrate
```

Or on the host against a target `DATABASE_URL`:

```powershell
pnpm db:migrate:deploy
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

Full API integration tests against an isolated test database (never run against `deployforge_dev` so developer data stays untouched):

```powershell
$env:DATABASE_URL="postgresql://deployforge:<POSTGRES_PASSWORD>@127.0.0.1:<ISOLATED_TEST_PORT>/deployforge_test?schema=public"
$env:REDIS_URL="redis://127.0.0.1:<ISOLATED_REDIS_PORT>"
pnpm --filter @deployforge/api test
```

### Production Builds

```powershell
pnpm build
```

## Endpoints

- **Web App (Nginx Gateway):** `http://127.0.0.1:8081`
- **API Base:** `http://127.0.0.1:8081/api/v1`
- **OpenAPI Swagger UI:** `http://127.0.0.1:8081/api/v1/docs`
- **OpenAPI JSON Spec:** `http://127.0.0.1:8081/api/v1/docs-json`
- **Liveness Probe:** `http://127.0.0.1:8081/api/v1/health/live`
- **Readiness Probe:** `http://127.0.0.1:8081/api/v1/health/ready`
