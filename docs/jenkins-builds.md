# DeployForge Application Build Architecture & Jenkins Operations

DeployForge executes customer application builds inside a reproducible local CI/CD and isolated container-build pipeline while keeping **PostgreSQL authoritative** for every deployment run, stage transition, redacted log line, immutable OCI artifact, and vulnerability scan result.

## Pipeline Separation

| Pipeline | Scope | Definition Location | Execution Model |
| --- | --- | --- | --- |
| **Platform Release (`DeployForge-Platform-Release`)** | Verifies, builds, scans, publishes immutable first-party digests, and promotes DeployForge to isolated local staging | [jenkins/controller/pipelines/platform-release.groovy](../jenkins/controller/pipelines/platform-release.groovy) provisioned by JCasC | Runs on dedicated `deployforge-platform-agent` (zero Docker socket); defaults to manual verification only (`DF_PUBLISH_IMAGES=false`, `DF_DEPLOY_STAGING=false`), requires explicit `df_admin` approvals, and calls [staging-deployer/server.mjs](../staging-deployer/server.mjs) for isolated staging (`9081`/`9083`) |
| **Application Builds (`DeployForge-Application-Build`)** | Builds submitted user application revisions (`REACT_VITE`, `NODE_SERVICE`, `DOCKERFILE`) | Trusted template [jenkins/controller/pipelines/application-build.groovy](../jenkins/controller/pipelines/application-build.groovy) provisioned by JCasC | Runs on `deployforge-build-agent`; parameterized by validated PostgreSQL/worker snapshots; **never executes a customer `Jenkinsfile`** |
| **Legacy Demo Fixture** | Standalone demo compose stack | Root [Jenkinsfile](../Jenkinsfile) | Kept separate and untouched |

### Loading JCasC Updates Into an Existing Jenkins Volume
`deployforge_dev_jenkins_home` preserves past build history across controller image upgrades. To load updated JCasC job/node definitions (`DeployForge-Platform-Release` and `deployforge-platform-agent`) without wiping `deployforge_dev_jenkins_home`:
1. Ensure `.local-secrets/jenkins/platform_agent_password` and `.local-secrets/jenkins/staging_deployer_token` exist via `powershell -ExecutionPolicy Bypass -File scripts/setup/dev.ps1` (idempotent; preserves existing `.env.dev` and passwords).
2. Rebuild/recreate the `jenkins` service (`docker compose --env-file .env.dev -f compose.dev.yaml up -d --build --no-deps jenkins`).
3. Either let JCasC reload on controller boot or trigger **Manage Jenkins -> Configuration as Code -> Reload existing configuration** (`http://localhost:8082`). Start the opt-in platform agent profile only when releasing DeployForge (`--profile platform-release`) alongside `scripts/release/start-staging-deployer.ps1`.

## Local Jenkins Infrastructure

- **Controller (`jenkins`, `http://localhost:8082`)**:
  - Built from `jenkins/jenkins:2.580.3-lts-jdk25` with pinned plugins in [jenkins/controller/plugins.txt](../jenkins/controller/plugins.txt).
  - Configured via JCasC ([jenkins/controller/jenkins.yaml](../jenkins/controller/jenkins.yaml)) with **`numExecutors: 0`** on the built-in controller node so builds never run inside the controller.
  - Binds exclusively to `127.0.0.1:8082` on the host.
  - Persistent state stored in named volume `deployforge_dev_jenkins_home` (preserved across restarts and rebuilds).
- **Local Private Registry & Quarantine**:
  - Platform releases build and scan inside `df-platform-quarantine/*` before explicit `df_admin` approval promotes matching `linux/amd64` digests via `skopeo copy` to `df-platform-release/*` and issues a sanitized `release-manifest.json`.
  - Application builds push to `registry:5000/df-<projectId>`.
- **Dedicated Bounded Agents**: `deployforge-build-agent` (`deployforge-builder`) handles customer app builds; `deployforge-platform-agent` (`deployforge-platform-release`, opt-in profile `platform-release`) handles platform CI with Node 24, pnpm 12.29, `buildctl`, `trivy` 0.77.0, and `skopeo` — neither agent mounts `/var/run/docker.sock`.
- **Credential Hygiene**:
  - `.local-secrets/jenkins/admin_password`: local Jenkins administrator login (`df_admin`)
  - `.local-secrets/jenkins/service_password`: restricted service user (`deployforge_svc`) used exclusively by `apps/worker` and `apps/api` to trigger/poll/cancel `DeployForge-Application-Build`
  - `.local-secrets/jenkins/agent_connect_password`: restricted `agent_connector` account used only by `jenkins-agent` to fetch its WebSocket agent secret
  - Generated idempotently on first setup by `scripts/setup/dev.ps1`; never overwritten on subsequent runs and excluded from Git and Docker build contexts.

## Network & Privilege Security Boundaries

DeployForge splits internal Compose networking into two networks:

- **`platform_net`**: `postgres`, `redis`, `migrate`, `api`, `worker`, `web`, `gateway`, `jenkins`, `jenkins-agent`, `registry`, `smoke-runner`
- **`build_net`**: `buildkit` (isolated rootless OCI builder), `jenkins-agent`, `registry`
- **`smoke_net` (`internal: true`)**: `smoke-runner` and ephemeral `df-smoke-*` containers (zero egress, zero access to `postgres`, `redis`, `jenkins`, `api`, `worker`, or `buildkit`)

Key protections enforced by design:

1. **No host Docker socket**: Neither `api`, `worker`, `jenkins`, `jenkins-agent`, nor `buildkit` mounts `/var/run/docker.sock`.
2. **Non-privileged rootless BuildKit**: The `buildkit` service runs `moby/buildkit:v0.35.2-rootless` (`privileged` is **not** set; uses `--oci-worker-no-process-sandbox`, `seccomp=unconfined`, `apparmor=unconfined` with explicit memory `1536m`, CPU `2.0`, and PID `512` limits).
3. **Zero secrets in application build environments or OCI layers**:
   - Runtime secret variables stored in `project_variables` are **never** injected as Docker build arguments or written into build images.
   - `REACT_VITE` builds receive only non-secret `VITE_*` variables explicitly configured on the target.
   - GitHub App PEM private keys and installation tokens never enter `jenkins`, `jenkins-agent`, `buildkit`, or customer build workspaces.
4. **Sanitized, exact-SHA source staging**:
   - `apps/worker` resolves the `PreparedDeployment` snapshot, validates ownership + execution authorization, revalidates GitHub installation access, downloads the immutable commit tarball for the exact recorded `commitSha`, verifies root directory bounds, strips `.git`, `.env*`, `*.pem`, `*.key`, rejects path traversal (`..`), escaping symlinks, and device/FIFO entries, enforces `BUILD_MAX_SOURCE_BYTES`, injects controlled framework `Dockerfile` / `nginx.conf` templates where needed, and writes a sanitized tar archive to shared staging for Jenkins/BuildKit.
5. **Explicit execution authorization policy**:
   - GitHub repository visibility alone **never** grants code execution permission.
   - A repository may run through Jenkins only if `repoFullName` (case-insensitive) matches either the environment allowlist (`BUILD_ALLOWED_REPOS`, pre-configured with `Scorpion950/DeployForge` for local testing) or an enabled record in PostgreSQL `trusted_repositories` (manageable by `ADMINISTRATOR` users via `/api/v1/integrations/build/trusted-repositories`).

### Honest Local Security Limitations

- Local Docker Desktop runs `buildkit` with `--oci-worker-no-process-sandbox` so nested rootless OCI execution succeeds cleanly without `--privileged` inside WSL2/Docker Desktop. In multi-tenant production environments, builds must use dedicated ephemeral VM/Firecracker or Kubernetes Kata/rootless-namespace workers with egress firewalling rather than shared Docker Desktop networks.
- Customer-selected `npm install` / `npm run build` / `DOCKERFILE` build steps still require registry network access inside `build_net` to fetch npm/base packages locally unless an offline mirror proxy is configured.

## Supported Application Frameworks

| Framework | Package Manager Detection | Test & Build Handling | Output Image |
| --- | --- | --- | --- |
| `REACT_VITE` | `pnpm-lock.yaml` -> `pnpm`, `yarn.lock` -> `yarn`, `package-lock.json` -> `npm` (`npm ci` when lockfile exists) | Runs real `scripts.test` when present (skips npm's `"no test specified"` placeholder), runs configured `buildCommand`, validates configured `outputDirectory` | Multi-stage unprivileged `USER nginx` `nginx:stable-alpine` with SPA fallback routing (`try_files $uri $uri/ /index.html;`), port `8080` |
| `NODE_SERVICE` | Lockfile-based (`pnpm`, `yarn`, `npm`) or skips install for dependency-free projects | Runs configured `test` when defined, runs `buildCommand` when configured, runs `startCommand` under non-root user (`node`) exposing `containerPort` | Two-stage `node:24-alpine` runtime image executing under non-root `node` UID/GID |
| `DOCKERFILE` | Repository-controlled `Dockerfile` | Validates `dockerfilePath` and `repoRoot` against path traversal and builds inside isolated BuildKit | Produces OCI manifest digest pushed to local private registry |

## Deployment State Machine & Stage Tracking

Build orchestration extends `DeploymentRunStatus` while keeping the single-active-slot partial unique index active from `QUEUED` through `SCANNING`:

```
(PreparedDeployment PREPARED)
        |
        v [POST /deployments/queue]
     QUEUED  ----------------------------+
        |                                | [Cancel]
        v [Worker preflight]             |
   VALIDATING ---------------------------+---> CANCELLED
        |                                |
        +--> (Permanent / max retries) --------> FAILED
        |
        +--> [autoStartBuild=false] --> READY_FOR_BUILD --+
        |                                  | [POST /build] |
        +--> [autoStartBuild=true + auth] -v               |
                                     BUILD_QUEUED ---------+---> CANCELLED
                                           |               |
                                           v [Jenkins starts]
                                        BUILDING ----------+---> FAILED / TIMED_OUT
                                           |
                                           v [Trivy image scan]
                                        SCANNING ----------+---> FAILED / TIMED_OUT
                                           |
                                           v [Digest & scan verified]
                                      IMAGE_READY
```

Every `BuildAttempt` records ordered `BuildStage` rows for:
1. `SOURCE_RETRIEVAL`
2. `DEPENDENCY_INSTALL`
3. `TESTS`
4. `APP_BUILD`
5. `IMAGE_GENERATION`
6. `VULNERABILITY_SCAN`
7. `SMOKE_TEST`
8. `ARTIFACT_REGISTRATION`

## Artifact Lifecycle, Smoke Verification & Immutability (`ArtifactRegistry` & `SmokeRunner`)

- Built images push to the internal local OCI registry (`registry:5000`, bound on host to `127.0.0.1:5050` for Local Mode runtime consumption).
- `LocalOciRegistryClient` verifies manifest availability via Registry v2 GET request using the immutable `sha256:...` digest (`repository@sha256:...`), rejecting mutable-tag-only artifacts and recording `localImageId` from the Docker daemon alongside manifest `sizeBytes`.
- `HttpSmokeRunner` (`smoke-runner:4010`) pulls the exact verified registry digest onto isolated `smoke_net` (`internal: true`), runs an ephemeral `df-smoke-*` container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, `256m` memory, `0.5` CPU, `128` PIDs, zero bind mounts/secrets), checks its configured `healthCheckPath` & `containerPort` for `HTTP 200..399`, and **always removes the temporary container via `docker rm -f`** in `finally`.
- `BuildArtifact` persists project/run/attempt links, commit SHA, framework, immutable `imageReference`, registry manifest `imageDigest`, `localImageId`, source `archiveChecksum`, `sizeBytes`, `smokeTestStatus` / `smokeTestHttpStatus` / `smokeTestCheckedAt` / `smokeTestSummary`, Jenkins build number, build duration, `verifiedAt`, and `retained = true` for local runtime consumption (`STARTING` -> `HEALTH_CHECKING` -> `ROUTING` -> `RUNNING`).
- Temporary tar contexts in shared staging are deleted immediately after build completion (`finally` cleanup in worker + Jenkins `deleteDir()`), while `build-attempt` logs and `IMAGE_READY` artifact records remain persisted.

## Vulnerability Scanning & Policy (`Trivy`)

- After BuildKit pushes the image, Pipeline B invokes `trivy image --format json` (against a persistent volume cache `deployforge_dev_trivy_cache` and timeout cap) directly inside the controlled build pipeline.
- Both counts (`critical`, `high`, `medium`, `low`, `unknown`), `scannerVersion`, `scannedAt`, summary findings (capped cleanly), and `VulnerabilityPolicyOutcome` (`PASSED`, `FAILED_POLICY`, `SCANNER_ERROR`) are persisted to `vulnerability_scan_results`.
- **Policy defaults** (configurable via `.env`):
  - `BUILD_TRIVY_FAIL_ON_CRITICAL=true` (blocks `IMAGE_READY` -> `FAILED` with code `VULNERABILITY_POLICY_FAILED`)
  - `BUILD_TRIVY_MAX_HIGH=-1` (negative disables High threshold; `>= 0` enforces cap)
  - Scanner unavailability or timeout records `SCANNER_ERROR` and fails the run (`VULNERABILITY_SCANNER_ERROR`) — **a failed or unavailable scan is never treated as clean**.

## Automated GitHub Push Webhooks (Optional)

- Configure server-only `GITHUB_WEBHOOK_SECRET` in `.env.dev` (passed only to the API container) when enabling owner-approved **Deploy on GitHub push** rules per project/branch/target.
- Unsigned, invalid, duplicate, and paused-target deliveries are rejected or audited cleanly without invoking Jenkins.


## Build Failure Handling, Redaction & Reconciliation

- **Redaction across split chunks**: `apps/worker` maintains a trailing tail buffer across incremental Jenkins console log chunks (`redactSensitiveText` + `stripTerminalEscapes`), stripping ANSI escape sequences and masking encrypted secret values, GitHub tokens, PEM blocks, Bearer/Basic auth headers, and database/Jenkins credentials before PostgreSQL persistence and SSE emission.
- **Structured execution logging**: Worker and API emit structured JSON logs (`timestamp`, `deploymentId`, `runId`, `projectId`, `attemptNumber`, `stage`, `severity`, `message`, `correlationId`).
- **Execution timeouts**: Preflight (`WORKER_PREFLIGHT_TIMEOUT_MS`) and Jenkins/BuildKit builds (`BUILD_TIMEOUT_MS`) transition stale/exceeded executions deterministically to `TIMED_OUT`, release the active slot, preserve partial stage/log history, and stop the Jenkins build if still running.
- **Worker crash recovery**: On restart or lease recovery, `JenkinsBuildProvider.findBuildByCorrelationId(...)` scans the Jenkins queue and recent `DeployForge-Application-Build` builds matching `DF_CORRELATION_ID` before considering any new submission, preventing duplicate Jenkins builds after worker crashes or transient HTTP drops.
