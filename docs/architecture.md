# DeployForge Architecture

DeployForge is a five-tier self-service application delivery platform where authorized developers connect their own trusted GitHub repositories and deploy containerized applications locally or on AWS.

## Five-Tier Platform Architecture

1. **Tier 1 — Accounts, Sessions & Project Workspace (Implemented in Brick 1)**
   - **Web UI (`apps/web`)**: React, TypeScript, Vite, Tailwind CSS, and TanStack Query behind the Nginx reverse proxy (`gateway`), providing public onboarding, authentication, project management, and account settings.
   - **API Control Plane (`apps/api`)**: NestJS + TypeScript exposing versioned REST endpoints under `/api/v1`, OpenAPI documentation, Argon2id password hashing, opaque HttpOnly cookie sessions (stored as HMAC-SHA256 digests), CSRF verification, and per-IP rate limiting on authentication routes.
   - **Durable State (`packages/database`)**: PostgreSQL 16 managed with checked-in Prisma migrations (`User`, `Session`, `Project`).

2. **Tier 2 — Trusted GitHub Repository Connection (Future: Brick 2)**
   - Links developer-owned GitHub repositories and target branches to existing `Project` records with explicit ownership and repository verification.

3. **Tier 3 — Queued Container Builds & Local Deployments (Future: Brick 3)**
   - Uses Redis 7 (`--appendonly yes --maxmemory-policy noeviction`) and BullMQ (`deployforge-deployments` queue, initialized and health-checked in Brick 1) to dispatch build and deployment jobs asynchronously to dedicated execution workers.

4. **Tier 4 — AWS Infrastructure Provisioning (Future: Brick 4)**
   - Automates AWS infrastructure (`terraform/` foundation) for isolated target environments without exposing cloud credentials to the frontend or public request path.

5. **Tier 5 — Automated Delivery & Verification (Future: Brick 5)**
   - Coordinates Jenkins CI/CD (`Jenkinsfile`), container rollouts, and automated post-deploy health verification.

## API and Worker Privilege Boundary

DeployForge separates **control-plane request handling** (`apps/api`) from **privileged build/deployment execution** (future worker tier in Brick 3+):

- **API Control Plane (`apps/api`)**:
  - Runs as a non-root container (`node`) with **no Docker socket mount**, **no host filesystem write access**, and **no cloud provisioning credentials**.
  - Validates caller identity via revocable DB-backed sessions, enforces project ownership (`ownerId`), and enqueues sanitized job payloads onto Redis/BullMQ.
- **Execution Worker (Brick 3+)**:
  - Consumes jobs from BullMQ asynchronously inside an isolated execution boundary with tightly scoped credentials/tools required to clone trusted repositories, build images, or invoke deployment runners.
  - Because the API never executes arbitrary build scripts, shell commands, or Docker daemon calls inline during HTTP requests, compromise or abuse of an HTTP endpoint cannot directly execute host or container daemon commands.

## Existing Standalone Fixture

The root `app/`, `nginx/default.conf`, `compose.yaml`, `Jenkinsfile`, and `terraform/` directories remain intact as the standalone Node.js + Nginx + Terraform + Jenkins deployment fixture (served on port `8080` locally). The platform dev stack uses `compose.dev.yaml` (`deployforge-platform-dev`) bound to `127.0.0.1:8081` with isolated Docker volumes (`deployforge_dev_pgdata`, `deployforge_dev_redisdata`).
