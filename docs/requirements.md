# DeployForge Platform Requirements & Verification Matrix

This document tracks implemented requirements for **Brick 1** alongside planned future bricks (**Bricks 2–5**). Only directly executed checks are marked verified.

## Brick 1 — Accounts, Sessions, and Project Management

| Brick | Requirement | Implementation Status | Verification Status | Evidence | Remaining Issue |
| --- | --- | --- | --- | --- | --- |
| Brick 1 | Branch & working-base preservation (`feat/platform-foundation`, `app/`, `compose.yaml`, `Jenkinsfile`, `nginx/default.conf`, `terraform/` intact) | Implemented | Verified | `git branch` on `feat/platform-foundation`; `git status --short` shows existing fixture files unmodified; `http://127.0.0.1:8080/` returns HTTP `200`. | None |
| Brick 1 | Separate `compose.dev.yaml` (`deployforge-platform-dev`, `127.0.0.1:8081` gateway, internal-only Postgres/Redis/API/Web, separate named volumes) | Implemented | Verified | `compose.dev.yaml` running; `docker ps` confirms only `gateway` publishes `127.0.0.1:8081->80/tcp`. | None |
| Brick 1 | pnpm workspace (`apps/web`, `apps/api`, `packages/database`, `packages/contracts`, Tailwind CSS, TanStack Query, `pnpm-lock.yaml`) | Implemented | Verified | `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm --filter @deployforge/web test` (4/4) passed. | None |
| Brick 1 | Nginx dev routing (`/` frontend + SPA fallback, `/api/` path preserved) | Implemented | Verified | Headless Chrome CDP navigated and reloaded `/projects/:id` directly (`200`); API calls resolved under `/api/v1/*`. | None |
| Brick 1 | PostgreSQL durability, Redis persistence + `noeviction`, BullMQ queue initialization, checked-in Prisma migrations (`0001_init`) | Implemented | Verified | `migrate` applied `0001_init` on empty DB; Redis `CONFIG GET` returned `appendonly=yes` and `maxmemory-policy=noeviction`; `/api/v1/health/ready` returned `queue: "up"`. | None |
| Brick 1 | `User`, `Session`, `Project` data model with normalized unique email, roles, revocable expiring sessions, owner FK, owner-scoped indexes/uniqueness | Implemented | Verified | `packages/database/prisma/schema.prisma` and `0001_init/migration.sql` applied on both dev DB and isolated `deployforge_test` DB. | None |
| Brick 1 | Signup, login, logout, session lookup, display name edit; default `DEVELOPER` role; reject `role`/`ownerId` in public inputs | Implemented | Verified | `apps/api/test/app.e2e.spec.ts` (7/7 passed against isolated Postgres + Redis) and Chrome UI flow on `http://127.0.0.1:8081`. | None |
| Brick 1 | Argon2id password hashing, opaque HttpOnly cookie token stored as HMAC digest, explicit `SameSite=Lax` & expiry, `COOKIE_SECURE` documented, CSRF protection, auth rate limiting, safe logging | Implemented | Verified | Unit + isolated e2e tests verified `$argon2id$` hash, HMAC digest, `403` without CSRF token, `401` on revoked/expired sessions, and `429` rate limit. | None |
| Brick 1 | Versioned `/api/v1` endpoints, consistent error envelope, strict cross-owner read/edit/delete isolation (`404`), `/api/v1/health/live`, `/api/v1/health/ready` (`503` on dependency failure), OpenAPI docs | Implemented | Verified | Isolated e2e tests verified `503` when Redis is down and `404` for User B read/patch/delete on User A's real project ID; `/api/v1/docs` & `/api/v1/docs-json` return HTTP `200`. | None |
| Brick 1 | Product UI (landing, signup/login, workspace empty state + project list, create/edit/detail/delete confirmation, account settings, desktop & mobile responsive layouts, keyboard forms) | Implemented | Verified | Component tests (4/4) and headless Chrome CDP E2E verified desktop (`1280x800`) and mobile (`390x844`) zero-overflow layouts, empty state, CRUD, server error display, cross-account isolation, and persistence across `compose down` + `up -d` + `restart`. | Interactive `browser` tool could not attach to host Chrome (`DevToolsActivePort` inactive), so live UI checks ran via headless Chrome CDP instead. |
| Brick 1 | Reproducible `scripts/setup/dev.ps1`, `.env.example`, git-ignored `.env.dev`, `docs/local-development.md`, `docs/architecture.md`, `docs/requirements.md` | Implemented | Verified | `scripts/setup/dev.ps1` succeeded on initial run and rerun (`ENV_DEV_PRESERVED=True`); `.env.dev` excluded by `.gitignore`. | None |

## Future Work (Planned Beyond Brick 1)

| Brick | Requirement | Implementation Status | Verification Status | Evidence | Remaining Issue |
| --- | --- | --- | --- | --- | --- |
| Brick 2 | Connect trusted GitHub repositories and branches to projects | Planned (not implemented) | Not run | — | Scheduled for Brick 2 |
| Brick 3 | BullMQ worker execution for container image builds and local deployments | Planned (not implemented; queue initialized in Brick 1) | Not run | — | Scheduled for Brick 3 |
| Brick 4 | Terraform-driven AWS environment provisioning integrated with platform projects | Planned (not implemented; standalone `terraform/` fixture preserved) | Not run | — | Scheduled for Brick 4 |
| Brick 5 | Automated CI/CD delivery, rollout verification, and production hardening | Planned (not implemented) | Not run | — | Scheduled for Brick 5 |
