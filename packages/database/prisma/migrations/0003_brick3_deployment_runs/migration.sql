-- CreateEnum
CREATE TYPE "DeploymentRunStatus" AS ENUM ('QUEUED', 'VALIDATING', 'READY_FOR_BUILD', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DeploymentEventLevel" AS ENUM ('INFO', 'WARN', 'ERROR');

-- CreateEnum
CREATE TYPE "DeploymentOutboxStatus" AS ENUM ('PENDING', 'PUBLISHED');

-- AlterTable (additive for existing Brick 2 snapshots)
ALTER TABLE "prepared_deployments" ADD COLUMN "installation_id" TEXT;

-- CreateTable
CREATE TABLE "project_variable_revisions" (
    "id" UUID NOT NULL,
    "variable_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "target" "DeployTarget" NOT NULL,
    "key" TEXT NOT NULL,
    "is_secret" BOOLEAN NOT NULL,
    "plain_value" TEXT,
    "encrypted_value" TEXT,
    "version" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_variable_revisions_pkey" PRIMARY KEY ("id")
);

-- Backfill existing Brick 2 variables into revisions
INSERT INTO "project_variable_revisions" (
    "id",
    "variable_id",
    "project_id",
    "target",
    "key",
    "is_secret",
    "plain_value",
    "encrypted_value",
    "version",
    "created_at"
)
SELECT
    "id",
    "id",
    "project_id",
    "target",
    "key",
    "is_secret",
    "plain_value",
    "encrypted_value",
    "version",
    "created_at"
FROM "project_variables";

-- CreateTable
CREATE TABLE "deployment_runs" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "prepared_deployment_id" UUID NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "retry_of_run_id" UUID,
    "idempotency_key" TEXT NOT NULL,
    "target" "DeployTarget" NOT NULL,
    "status" "DeploymentRunStatus" NOT NULL DEFAULT 'QUEUED',
    "installation_id" TEXT,
    "github_repo_id" TEXT NOT NULL,
    "repo_full_name" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "config_version" INTEGER NOT NULL,
    "config_snapshot" JSONB NOT NULL,
    "variable_refs" JSONB NOT NULL,
    "attempt_number" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "claim_token" TEXT,
    "lease_expires_at" TIMESTAMP(3),
    "cancel_requested_at" TIMESTAMP(3),
    "failure_code" TEXT,
    "failure_message" TEXT,
    "failure_retryable" BOOLEAN,
    "handoff_summary" JSONB,
    "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "ready_for_build_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deployment_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deployment_events" (
    "id" UUID NOT NULL,
    "seq" SERIAL NOT NULL,
    "deployment_run_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "level" "DeploymentEventLevel" NOT NULL DEFAULT 'INFO',
    "status" "DeploymentRunStatus" NOT NULL,
    "attempt_number" INTEGER NOT NULL DEFAULT 0,
    "message" TEXT NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deployment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deployment_outbox" (
    "id" UUID NOT NULL,
    "deployment_run_id" UUID NOT NULL,
    "job_id" TEXT NOT NULL,
    "job_name" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "DeploymentOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "publish_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deployment_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "project_variable_revisions_variable_id_idx" ON "project_variable_revisions"("variable_id");

-- CreateIndex
CREATE UNIQUE INDEX "project_variable_revisions_project_id_target_key_version_key" ON "project_variable_revisions"("project_id", "target", "key", "version");

-- CreateIndex
CREATE INDEX "deployment_runs_project_id_created_at_idx" ON "deployment_runs"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "deployment_runs_project_id_target_status_idx" ON "deployment_runs"("project_id", "target", "status");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_runs_project_id_idempotency_key_key" ON "deployment_runs"("project_id", "idempotency_key");

-- Enforce at most one active run per project and target across API and worker processes
CREATE UNIQUE INDEX "deployment_runs_one_active_per_project_target_idx"
ON "deployment_runs"("project_id", "target")
WHERE "status" IN ('QUEUED', 'VALIDATING');

-- CreateIndex
CREATE UNIQUE INDEX "deployment_events_seq_key" ON "deployment_events"("seq");

-- CreateIndex
CREATE INDEX "deployment_events_deployment_run_id_seq_idx" ON "deployment_events"("deployment_run_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_outbox_job_id_key" ON "deployment_outbox"("job_id");

-- CreateIndex
CREATE INDEX "deployment_outbox_status_next_attempt_at_idx" ON "deployment_outbox"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "deployment_outbox_deployment_run_id_idx" ON "deployment_outbox"("deployment_run_id");

-- AddForeignKey
ALTER TABLE "project_variable_revisions" ADD CONSTRAINT "project_variable_revisions_variable_id_fkey" FOREIGN KEY ("variable_id") REFERENCES "project_variables"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_runs" ADD CONSTRAINT "deployment_runs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_runs" ADD CONSTRAINT "deployment_runs_prepared_deployment_id_fkey" FOREIGN KEY ("prepared_deployment_id") REFERENCES "prepared_deployments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_runs" ADD CONSTRAINT "deployment_runs_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_runs" ADD CONSTRAINT "deployment_runs_retry_of_run_id_fkey" FOREIGN KEY ("retry_of_run_id") REFERENCES "deployment_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_outbox" ADD CONSTRAINT "deployment_outbox_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
