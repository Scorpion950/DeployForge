# DeployForge Architecture

DeployForge is a five-tier self-service application delivery platform where authorized developers connect their own trusted GitHub repositories and deploy containerized applications locally or on AWS.

## Five-Tier Platform Architecture

1. **Tier 1 — Accounts, Sessions & Project Workspace (Implemented in Brick 1)**
   - **Web UI (`apps/web`)**: React, TypeScript, Vite, Tailwind CSS, and TanStack Query behind the Nginx reverse proxy (`gateway`), providing public onboarding, authentication, project management, and account settings.
   - **API Control Plane (`apps/api`)**: NestJS + TypeScript exposing versioned REST endpoints under `/api/v1`, OpenAPI documentation, Argon2id password hashing, opaque HttpOnly cookie sessions (stored as HMAC-SHA256 digests), CSRF verification, and per-IP rate limiting on authentication routes.
   - **Durable State (`packages/database`)**: PostgreSQL 16 managed with checked-in Prisma migrations (`User`, `Session`, `Project`).

2. **Tier 2 — Trusted GitHub Repository Connection & Application Config (Implemented in Brick 2)**
   - Connects user-owned projects to authorized GitHub App repositories using single-use, session-bound OAuth state + PKCE (`http://localhost:8081/api/v1/integrations/github/callback`), short-lived read-only installation credentials, branch/SHA resolution, framework-specific configuration (`REACT_VITE`, `NODE_SERVICE`, `DOCKERFILE`), AES-256-GCM encrypted write-only variables, and immutable `PreparedDeployment` snapshots (`PREPARED` status).

3. **Tier 3 — Queued Preflight Validation, Outbox Dispatch & Live Run Timeline (Implemented in Brick 3)**
   - **Transactional Outbox & BullMQ Relay (`apps/api`)**: Queueing or retrying an immutable `PreparedDeployment` writes the `DeploymentRun`, initial `DeploymentEvent` (`RUN_QUEUED`), and `DeploymentOutbox` record in one PostgreSQL transaction, enforcing idempotency (`projectId, idempotencyKey`) and at most one active run (`QUEUED` or `VALIDATING`) per `(projectId, target)` via a partial unique index. The `OutboxRelayService` publishes identifier-only payloads (`{ deploymentRunId, projectId, preparedDeploymentId, target }`) to Redis/BullMQ (`deployforge-deployments`) using deterministic `jobId` deduplication and survives Redis outages by dispatching once Redis recovers.
   - **Separate Execution Worker (`apps/worker`)**: Compose service `worker` runs in an isolated process separate from `api`, waiting for `migrate` (`service_completed_successfully`), `postgres`, and `redis`. It executes real preflight transitions (`QUEUED` -> `VALIDATING` -> `READY_FOR_BUILD`, `FAILED`, or `CANCELLED`), verifying snapshot integrity, framework config, versioned secret references (decryptability verified without emitting plaintext), and GitHub installation + repository + exact commit SHA access (even if the branch tip has moved). It distinguishes permanent vs temporary errors with bounded retries (`maxAttempts = 3`), recovers from worker interruption via lease expiration (`claimToken` / `leaseExpiresAt`), ignores duplicate deliveries, and supports deterministic cooperative cancellation.
   - **Ready for Build Handoff & Authenticated SSE**: Runs passing preflight transition to `READY_FOR_BUILD` with a durable `handoffSummary` for future Jenkins integration (Brick 4). Persisted `DeploymentEvent`s (with monotonic `seq` IDs) stream through Nginx (`proxy_buffering off`) via authenticated SSE (`/api/v1/projects/:id/runs/:runId/events/stream`) with `Last-Event-ID` replay and client-side deduplication.

4. **Tier 4 — Jenkins Build & AWS Infrastructure Provisioning (Future: Brick 4)**
   - Consumes `READY_FOR_BUILD` run handoffs to run builds and provision AWS/local target environments (`terraform/` foundation) without exposing cloud credentials to the frontend or public request path.

5. **Tier 5 — Automated Delivery & Verification (Future: Brick 5)**
   - Coordinates container rollouts and automated post-deploy health verification.

## Deployment Run State Vocabulary

| State (`DeploymentRunStatus`) | UI Label | Description |
| --- | --- | --- |
| `QUEUED` | `Queued` | Run persisted in PostgreSQL and waiting in BullMQ / outbox for worker claim (holds active slot). |
| `VALIDATING` | `Validating` | Worker holds active claim lease and is running preflight checks (holds active slot). |
| `READY_FOR_BUILD` | `Ready for build` | All preflight checks passed; durable handoff recorded for Brick 4 (releases active slot). |
| `FAILED` | `Failed` | Permanent error or exhausted temporary retries; retryable via linked retry run (releases active slot). |
| `CANCELLED` | `Cancelled` | Cancelled while queued or cooperatively during validation (releases active slot). |

## API and Worker Privilege Boundary

DeployForge separates **control-plane request handling** (`apps/api`) from **worker execution** (`apps/worker`):

- **API Control Plane (`apps/api`)**:
  - Runs as a non-root container (`node`) with **no Docker socket mount**, **no host filesystem write access**, and **no cloud provisioning credentials**.
  - Validates caller identity via revocable DB-backed sessions, enforces project ownership (`ownerId`), and records sanitized job identifiers onto the PostgreSQL outbox / BullMQ.
- **Preflight & Execution Worker (`apps/worker`)**:
  - Runs as a separate non-root container (`node`) consuming BullMQ jobs asynchronously.
  - Brick 3 preflight performs zero customer code execution; it verifies metadata, encrypted secret envelope integrity (without logging or storing secret values), and read-only GitHub installation/commit access.

## Existing Standalone Fixture

The root `app/`, `nginx/default.conf`, `compose.yaml`, `Jenkinsfile`, and `terraform/` directories remain intact as the standalone Node.js + Nginx + Terraform + Jenkins deployment fixture (served on port `8080` locally). The platform dev stack uses `compose.dev.yaml` (`deployforge-platform-dev`) bound to `127.0.0.1:8081` with isolated Docker volumes (`deployforge_dev_pgdata`, `deployforge_dev_redisdata`).
