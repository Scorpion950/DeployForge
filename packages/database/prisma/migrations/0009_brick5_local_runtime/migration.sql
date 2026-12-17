-- AlterTable: deployment_runs
ALTER TABLE "deployment_runs"
  ADD COLUMN "deploy_after_build" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "deploy_started_at" TIMESTAMP(3),
  ADD COLUMN "running_at" TIMESTAMP(3);

-- AlterTable: deployment_outbox
ALTER TABLE "deployment_outbox"
  ALTER COLUMN "deployment_run_id" DROP NOT NULL,
  ADD COLUMN "runtime_operation_id" UUID;

-- CreateTable: application_runtimes
CREATE TABLE "application_runtimes" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "target" "DeployTarget" NOT NULL DEFAULT 'LOCAL',
  "route_hostname" TEXT NOT NULL,
  "route_port" INTEGER NOT NULL DEFAULT 8083,
  "application_url" TEXT NOT NULL,
  "desired_state" "RuntimeDesiredState" NOT NULL DEFAULT 'STOPPED',
  "observed_state" "AppRuntimeState" NOT NULL DEFAULT 'NOT_DEPLOYED',
  "active_deployment_run_id" UUID,
  "active_artifact_id" UUID,
  "active_prepared_deployment_id" UUID,
  "active_repo_full_name" TEXT,
  "active_branch" TEXT,
  "active_commit_sha" TEXT,
  "active_framework" "AppFramework",
  "active_image_digest" TEXT,
  "active_image_reference" TEXT,
  "active_config_version" INTEGER,
  "active_generation" INTEGER NOT NULL DEFAULT 0,
  "next_generation" INTEGER NOT NULL DEFAULT 0,
  "current_container_id" TEXT,
  "current_container_name" TEXT,
  "current_network_name" TEXT,
  "internal_port" INTEGER,
  "health_check_path" TEXT,
  "health_status" "RuntimeHealthStatus" NOT NULL DEFAULT 'UNKNOWN',
  "last_health_http_status" INTEGER,
  "last_health_checked_at" TIMESTAMP(3),
  "last_health_error" TEXT,
  "last_deployed_at" TIMESTAMP(3),
  "stopped_at" TIMESTAMP(3),
  "removed_at" TIMESTAMP(3),
  "last_error_code" TEXT,
  "last_error_message" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "application_runtimes_pkey" PRIMARY KEY ("id")
);

-- CreateTable: runtime_operations
CREATE TABLE "runtime_operations" (
  "id" UUID NOT NULL,
  "runtime_id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "requested_by_user_id" UUID NOT NULL,
  "target" "DeployTarget" NOT NULL DEFAULT 'LOCAL',
  "type" "RuntimeOperationType" NOT NULL,
  "status" "RuntimeOperationStatus" NOT NULL DEFAULT 'QUEUED',
  "idempotency_key" TEXT NOT NULL,
  "correlation_id" TEXT NOT NULL,
  "prepared_deployment_id" UUID,
  "deployment_run_id" UUID,
  "artifact_id" UUID,
  "target_generation" INTEGER,
  "phase" TEXT,
  "claim_token" TEXT,
  "lease_expires_at" TIMESTAMP(3),
  "cancel_requested_at" TIMESTAMP(3),
  "failure_code" TEXT,
  "failure_message" TEXT,
  "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at" TIMESTAMP(3),
  "finished_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "runtime_operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable: runtime_operation_events
CREATE TABLE "runtime_operation_events" (
  "id" UUID NOT NULL,
  "seq" SERIAL NOT NULL,
  "runtime_id" UUID NOT NULL,
  "runtime_operation_id" UUID NOT NULL,
  "type" TEXT NOT NULL,
  "level" "DeploymentEventLevel" NOT NULL DEFAULT 'INFO',
  "status" "RuntimeOperationStatus" NOT NULL,
  "phase" TEXT,
  "message" TEXT NOT NULL,
  "metadata" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "runtime_operation_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable: runtime_log_entries
CREATE TABLE "runtime_log_entries" (
  "id" UUID NOT NULL,
  "seq" SERIAL NOT NULL,
  "runtime_id" UUID NOT NULL,
  "generation" INTEGER NOT NULL,
  "container_name" TEXT NOT NULL,
  "stream" TEXT NOT NULL DEFAULT 'stdout',
  "line_number" INTEGER NOT NULL,
  "message" TEXT NOT NULL,
  "logged_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "runtime_log_entries_pkey" PRIMARY KEY ("id")
);

-- Indexes & Foreign Keys
CREATE INDEX "deployment_outbox_runtime_operation_id_idx" ON "deployment_outbox"("runtime_operation_id");

CREATE UNIQUE INDEX "application_runtimes_route_hostname_key" ON "application_runtimes"("route_hostname");
CREATE UNIQUE INDEX "application_runtimes_project_id_target_key" ON "application_runtimes"("project_id", "target");
CREATE INDEX "application_runtimes_desired_state_observed_state_idx" ON "application_runtimes"("desired_state", "observed_state");

CREATE UNIQUE INDEX "runtime_operations_project_id_idempotency_key_key" ON "runtime_operations"("project_id", "idempotency_key");
CREATE INDEX "runtime_operations_runtime_id_created_at_idx" ON "runtime_operations"("runtime_id", "created_at");
CREATE INDEX "runtime_operations_project_id_status_idx" ON "runtime_operations"("project_id", "status");

CREATE UNIQUE INDEX "runtime_operation_events_seq_key" ON "runtime_operation_events"("seq");
CREATE INDEX "runtime_operation_events_runtime_id_seq_idx" ON "runtime_operation_events"("runtime_id", "seq");
CREATE INDEX "runtime_operation_events_runtime_operation_id_seq_idx" ON "runtime_operation_events"("runtime_operation_id", "seq");

CREATE UNIQUE INDEX "runtime_log_entries_seq_key" ON "runtime_log_entries"("seq");
CREATE INDEX "runtime_log_entries_runtime_id_seq_idx" ON "runtime_log_entries"("runtime_id", "seq");
CREATE INDEX "runtime_log_entries_runtime_id_generation_seq_idx" ON "runtime_log_entries"("runtime_id", "generation", "seq");

-- Partial unique index preventing concurrent active runtime operations on the same project/target
CREATE UNIQUE INDEX "runtime_operations_one_active_per_project_target_idx"
  ON "runtime_operations" ("project_id", "target")
  WHERE "status" IN ('QUEUED', 'IN_PROGRESS');

-- Extend active deployment slot lock across STARTING, HEALTH_CHECKING, and ROUTING
DROP INDEX IF EXISTS "deployment_runs_one_active_per_project_target_idx";
CREATE UNIQUE INDEX "deployment_runs_one_active_per_project_target_idx"
  ON "deployment_runs" ("project_id", "target")
  WHERE "status" IN ('QUEUED', 'VALIDATING', 'BUILD_QUEUED', 'BUILDING', 'SCANNING', 'STARTING', 'HEALTH_CHECKING', 'ROUTING');

-- Foreign Keys (preserving historical build artifacts & deployment runs when runtimes are removed)
ALTER TABLE "deployment_outbox"
  ADD CONSTRAINT "deployment_outbox_runtime_operation_id_fkey"
  FOREIGN KEY ("runtime_operation_id") REFERENCES "runtime_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "application_runtimes"
  ADD CONSTRAINT "application_runtimes_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "application_runtimes"
  ADD CONSTRAINT "application_runtimes_active_deployment_run_id_fkey"
  FOREIGN KEY ("active_deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "application_runtimes"
  ADD CONSTRAINT "application_runtimes_active_artifact_id_fkey"
  FOREIGN KEY ("active_artifact_id") REFERENCES "build_artifacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "runtime_operations"
  ADD CONSTRAINT "runtime_operations_runtime_id_fkey"
  FOREIGN KEY ("runtime_id") REFERENCES "application_runtimes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "runtime_operations"
  ADD CONSTRAINT "runtime_operations_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "runtime_operations"
  ADD CONSTRAINT "runtime_operations_requested_by_user_id_fkey"
  FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "runtime_operations"
  ADD CONSTRAINT "runtime_operations_deployment_run_id_fkey"
  FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "runtime_operations"
  ADD CONSTRAINT "runtime_operations_artifact_id_fkey"
  FOREIGN KEY ("artifact_id") REFERENCES "build_artifacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "runtime_operation_events"
  ADD CONSTRAINT "runtime_operation_events_runtime_id_fkey"
  FOREIGN KEY ("runtime_id") REFERENCES "application_runtimes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "runtime_operation_events"
  ADD CONSTRAINT "runtime_operation_events_runtime_operation_id_fkey"
  FOREIGN KEY ("runtime_operation_id") REFERENCES "runtime_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "runtime_log_entries"
  ADD CONSTRAINT "runtime_log_entries_runtime_id_fkey"
  FOREIGN KEY ("runtime_id") REFERENCES "application_runtimes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
