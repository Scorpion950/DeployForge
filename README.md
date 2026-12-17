# DeployForge

DeployForge is a self-service application delivery platform for authorized developers and trusted GitHub repositories. It builds pinned commits through Jenkins and rootless BuildKit, enforces Trivy vulnerability policies and isolated container smoke checks, performs blue-green cutovers with Nginx marker verification and automatic recovery, supports local Docker execution alongside opt-in AWS EC2/ECR/SSM/CloudWatch operations, and ships with a dedicated Jenkins platform release pipeline (`DeployForge-Platform-Release`).

## Five-Tier Architecture & Trust Boundaries

```mermaid
flowchart TB
  subgraph Client["Tier 1: Web UI & Gateway"]
    Web["React 19 + TypeScript + Vite + Tailwind (apps/web)"]
    Gw["Nginx Gateway (nginx/dev.conf, :8081 / :9081) + CSP & SSE"]
    AppGw["Nginx App Gateway (nginx/app-gateway.conf, :8083 / :9083)"]
  end

  subgraph Control["Tier 2: Control Plane API"]
    Api["NestJS API (apps/api /api/v1): Cookie Auth, CSRF, Quotas, Audit, Notifications"]
  end

  subgraph Data["Tier 3: Durable State & Queues"]
    Pg[("PostgreSQL 16 (Prisma): Releases, Outbox, Encrypted Vars, Audit, Metrics")]
    Rd[("Redis 7 + BullMQ: Leases, Rate Limits, Heartbeats, Pub/Sub")]
  end

  subgraph Exec["Tier 4: Isolated Build & Runtime Execution"]
    Wk["Deployment & Runtime Worker (apps/worker)"]
    Jk["Jenkins Controller (:8082) + Build Agent + Platform Agent"]
    Bk["Rootless BuildKit + Trivy + Local OCI Registry (:5050)"]
    Rr["Scoped Runtime Runner & Smoke Runner (docker socket boundary)"]
  end

  subgraph Aws["Tier 5: Opt-In Cloud & Staging Release (Disabled by Default)"]
    Inf["Infra Worker (Terraform -> ap-south-1)"]
    AwsRt["AWS Runtime Worker (Skopeo -> ECR -> SSM -> CloudWatch)"]
    Stg["Restricted Staging Deployer (:4030 -> compose.staging.yaml)"]
  end

  Web --> Gw --> Api
  Api <--> Pg
  Api <--> Rd
  Rd --> Wk
  Wk --> Jk --> Bk
  Wk --> Rr --> AppGw
  Rd -. opt-in .-> Inf
  Rd -. opt-in .-> AwsRt
  Jk -. "approved manifest" .-> Stg
```

- **Control vs execution**: `apps/web` and `apps/api` never mount `/var/run/docker.sock` or hold AWS credentials. Customer application repositories must match `BUILD_ALLOWED_REPOS` or an administrator-approved `trusted_repositories` row and **never** supply privileged Jenkins pipelines.
- **Serving vs latest attempt**: `application_runtimes` tracks the currently serving release (`servingReleaseId`, `activeGeneration`, `activeSlot`, verified `X-DeployForge-Release` gateway header) separately from the latest deployment attempt (`deployment_runs`) so a failed candidate or build never marks a healthy serving app offline.

## Deployment Lifecycle & Failure Recovery

```text
PreparedDeployment (pinned SHA + config vN + encrypted var refs)
  -> QUEUED -> VALIDATING -> BUILDING (Jenkins + BuildKit) -> SCANNING (Trivy) -> IMAGE_READY
  -> STARTING candidate slot (BLUE/GREEN) -> HEALTH_CHECKING -> ROUTING (nginx -t + marker check)
  -> STABILIZING -> RUNNING (supersedes prior slot to RETAINED, ELIGIBLE for rebuild-free rollback)
     |- Fail before switch  -> remove candidate, keep active release healthy + notify
     |- Fail after switch   -> AUTO_RECOVER prior healthy container on fresh generation + pause push rule
```

## Supported Application Frameworks

| Framework | Requirements & Behavior | Runtime Model |
| --- | --- | --- |
| `REACT_VITE` | Runs lockfile install/test/build (`dist`), serves via unprivileged `nginx` with SPA fallback (`:8080`) | No runtime secrets injected into static bundles |
| `NODE_SERVICE` | Runs install/test/build + configured `startCommand` as non-root `node` on `containerPort` | Decrypts target variables into ephemeral mode-`0600` env delivery just-in-time |
| `DOCKERFILE` | Validates `repoRoot` and `dockerfilePath` against traversal and builds `linux/amd64` inside BuildKit | Isolated container with cap-drop, PID/CPU/memory limits |

> Root `app/`, `compose.yaml`, `Jenkinsfile`, `nginx/default.conf`, and `terraform/` remain untouched as an independent legacy demo stack (`:8080`).

## Prerequisites & Local Quick Start

- **Required locally**: Docker Desktop, Windows PowerShell 5.1+ / `pwsh`
- **Host dev/test tooling**: Node.js `>= 22`, `pnpm@12.29.0` (`package.json`)

```powershell
Set-Location -LiteralPath 'E:\My Projects\DeployForge'
powershell -ExecutionPolicy Bypass -File scripts/setup/dev.ps1
```

Idempotently creates missing `.local-secrets/` credentials, `.env.dev` from [`.env.example`](.env.example), and `.env.staging` from [`.env.staging.example`](.env.staging.example) without overwriting existing data, then waits for readiness.

### Local Endpoints & Safe Configuration Keys

- **Dashboard & API Gateway (`gateway`)**: `http://localhost:8081` (`http://localhost:8081/api/v1/health/ready`)
- **Local App Gateway (`app-gateway`)**: `http://<project-slug>-<id>.localhost:8083`
- **Jenkins Controller**: `http://localhost:8082` (`df_admin`, password in `.local-secrets/jenkins/admin_password`)
- **Isolated Local Staging (when promoted)**: `http://localhost:9081` / `http://<slug>-<id>.localhost:9083`
- **Key non-secret settings** (see [`.env.example`](.env.example)): `APP_ORIGIN`, `BUILD_ALLOWED_REPOS`, `INFRA_OPERATOR_EMAILS`, `OWNER_MAX_CONCURRENT_RUNS`, `TELEMETRY_COLLECTION_INTERVAL_MS`, `INFRA_AWS_ENABLED=false`, `AWS_RUNTIME_ENABLED=false`, `CLOUDWATCH_METRICS_ENABLED=false`, `CLOUDWATCH_LOGS_ENABLED=false`, blank `GITHUB_WEBHOOK_SECRET`.

### Safe Windows Local Upgrade

Inspect pending migrations and active work read-only, then run verified backup + migration + targeted recreate:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup/upgrade-local.ps1 -Mode Preflight
powershell -ExecutionPolicy Bypass -File scripts/setup/upgrade-local.ps1 -Mode Apply
```

## Platform CI vs Application Builds

- **`DeployForge-Application-Build`** ([application-build.groovy](jenkins/controller/pipelines/application-build.groovy)) builds authorized user repositories on `deployforge-build-agent`.
- **`DeployForge-Platform-Release`** ([platform-release.groovy](jenkins/controller/pipelines/platform-release.groovy)) verifies exact Git SHA, runs `lint`/`typecheck`/unit tests, builds all first-party `linux/amd64` images (`migrate`, `api`, `worker`, `web`, `runtime-runner`, `smoke-runner`, plus optional AWS workers) into quarantine (`df-platform-quarantine/*`), enforces Trivy gates, promotes digests via `skopeo` only after `df_admin` approval, and promotes to isolated [`compose.staging.yaml`](compose.staging.yaml) via [`staging-deployer/server.mjs`](staging-deployer/server.mjs) (started on host via [`scripts/release/start-staging-deployer.ps1`](scripts/release/start-staging-deployer.ps1)). See [Jenkins Operations](docs/jenkins-builds.md).

## Optional AWS Infrastructure & CloudWatch

AWS provisioning, ECR publishing, EC2 Systems Manager deployment, and CloudWatch telemetry stay **off by default** and require explicit AWS operator sign-in (`scripts/aws/login.ps1`), reviewed Terraform plan approval (`infra/terraform/environments/aws-demo/`), explicit egress IPv4 `/32` rules (`CLOSED_INGRESS` by default), and explicit CloudWatch opt-ins (`CLOUDWATCH_METRICS_ENABLED`, `CLOUDWATCH_LOGS_ENABLED`, `enable_cloudwatch_logs`). See [AWS Infrastructure Runbook](docs/aws-infrastructure.md).

## Acceptance Suites & Reproducible Benchmarks

```powershell
# Default safe isolated LocalAutomated acceptance suite (disposable Postgres + Redis)
powershell -ExecutionPolicy Bypass -File scripts/acceptance/run-acceptance.ps1 -Group LocalAutomated

# Opt-in reproducible readiness/probe benchmark (writes JSON under .local-secrets/benchmarks/)
node scripts/benchmarks/run-benchmarks.mjs --mode sample
```

## Known Limitations

- Local Mode executes inside Docker Desktop with rootless BuildKit (`--oci-worker-no-process-sandbox`); multi-tenant hosted production would require per-job ephemeral VMs and network egress policies.
- User application stdout/stderr cannot be sanitized for secrets unknown to DeployForge if application code explicitly logs its own runtime configuration.
- Live AWS provisioning, CloudWatch ingestion, and public GitHub push webhooks depend on operator credentials and an external HTTPS ingress forwarding `POST /api/v1/webhooks/github` and remain gated off until explicitly enabled.
