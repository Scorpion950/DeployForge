# DeployForge

DeployForge is a self-service application delivery platform where developers connect trusted GitHub repositories, validate commits, execute isolated container builds in Jenkins and rootless BuildKit, scan images with Trivy, deploy isolated local runtimes behind Nginx, and review Terraform-planned AWS infrastructure with explicit human approvals.

## Architecture Overview

- **Web UI (`apps/web`)**: React, TypeScript, Vite, Tailwind CSS, and TanStack Query behind the platform Nginx gateway (`gateway`, `:8081`).
- **API Control Plane (`apps/api`)**: NestJS + TypeScript exposing versioned REST routes (`/api/v1`), OpenAPI Swagger docs (`/api/v1/docs`), Argon2id passwords, HMAC-SHA256 HttpOnly cookie sessions, CSRF checks, auth rate limiting, and authenticated SSE streams.
- **Database (`packages/database`) & Shared Contracts (`packages/contracts`)**: PostgreSQL 16 managed with Prisma migrations, encrypted project variables (AES-256-GCM), immutable `PreparedDeployment` snapshots, transactional outbox records, and infrastructure audit logs.
- **Deployment & Runtime Worker (`apps/worker`) + Services**: BullMQ workers driving preflight validation, Jenkins pipeline execution (`DeployForge-Application-Build` on `jenkins-agent` + rootless `buildkit` for `linux/amd64`), Trivy vulnerability scanning, private OCI registry verification (`registry:5000`), ephemeral `smoke-runner` checks on internal `smoke_net`, and isolated Docker application execution via `runtime-runner` and `app-gateway` (`:8083`).
- **Opt-In Infrastructure & AWS Runtime Workers (`apps/infra-worker`, `apps/aws-runtime-worker`)**: Isolated Terraform execution (`aws-infra` Compose profile, disabled by default) with single-use operator plan approval, encrypted `.tfplan` artifacts, native S3 state locking (`use_lockfile = true`), and dedicated opt-in AWS application deployment (`aws-runtime` Compose profile, `AWS_RUNTIME_ENABLED=false` by default) that publishes verified artifacts via `skopeo` to private ECR and runs containers on EC2 through an audited AWS Systems Manager document and host Nginx.

> The root `app/`, `compose.yaml`, `Jenkinsfile`, `nginx/default.conf`, and `terraform/` directories remain intact as a standalone deployment fixture (`:8080`).

## Prerequisites

- Docker Desktop (recommended ~7.4 GB RAM) and PowerShell (`powershell.exe` or `pwsh`)
- Optional for host development and tests: Node.js >= 22 and pnpm >= 10

## Quick Start (Local Stack)

Run from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup/dev.ps1
```

On startup, `scripts/setup/dev.ps1` checks Docker Desktop, idempotently creates `.local-secrets/` runtime and Jenkins credentials if missing, initializes `.env.dev` from `.env.example`, starts `compose.dev.yaml` (`deployforge-platform-dev`), applies Prisma migrations, and waits for `http://127.0.0.1:8081/api/v1/health/ready`.

To rebuild images explicitly or inspect Jenkins:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup/dev.ps1 -Build
Get-Content .local-secrets\jenkins\admin_password
```

## GitHub App Setup (Local Development)

To connect GitHub repositories in Local Mode:

1. Create a GitHub App with **Homepage URL** `http://localhost:8081` and **Callback URL** `http://localhost:8081/api/v1/integrations/github/callback`.
2. Grant read-only **Contents** and **Metadata** repository permissions and enable OAuth authorization during installation.
3. Download the generated private key to `.local-secrets/github-app.pem` (mounted read-only into `api` at `/run/secrets/deployforge-github-app.pem`).
4. Populate `GITHUB_APP_ID`, `GITHUB_CLIENT_ID`, and `GITHUB_CLIENT_SECRET` in `.env.dev`, install the App on target repositories, and recreate `api` (`docker compose --env-file .env.dev -f compose.dev.yaml up -d --no-deps api`).

Repository visibility alone does not authorize Jenkins execution; add allowed repositories via `BUILD_ALLOWED_REPOS` in `.env.dev` or the admin trusted-repositories endpoint.

## Local Endpoints

- **Dashboard & API Gateway (`gateway`)**: `http://localhost:8081`
- **Deployed App Gateway (`app-gateway`)**: `http://<project-slug>-<shortId>.localhost:8083`
- **Jenkins Controller (loopback only)**: `http://localhost:8082` (`df_admin`)
- **Local Private OCI Registry**: `http://127.0.0.1:5050`
- **OpenAPI Swagger UI / JSON**: `http://localhost:8081/api/v1/docs` / `http://localhost:8081/api/v1/docs-json`
- **Health Probes (`live` / `ready`)**: `http://localhost:8081/api/v1/health/live` and `http://localhost:8081/api/v1/health/ready`

## Operations, Tests & Verification

```powershell
# Stop containers cleanly without removing database, Jenkins, or registry volumes
docker compose --env-file .env.dev -f compose.dev.yaml down

# Workspace static checks and build
pnpm lint
pnpm typecheck
pnpm build
```

For full `api` and `worker` integration tests against an isolated disposable PostgreSQL + Redis instance (never `deployforge_dev`):

```powershell
$env:DATABASE_URL="postgresql://df_test:df_test_pw@127.0.0.1:55432/deployforge_test"
$env:REDIS_URL="redis://127.0.0.1:56379"
pnpm --filter @deployforge/database exec prisma migrate deploy --schema=./prisma/schema.prisma
pnpm --filter @deployforge/api test
pnpm --filter @deployforge/worker test
```

## Detailed Documentation

- [Application Build Architecture & Jenkins Operations](docs/jenkins-builds.md)
- [AWS Infrastructure Runbook](docs/aws-infrastructure.md)
