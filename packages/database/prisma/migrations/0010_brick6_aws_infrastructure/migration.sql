-- CreateEnum
CREATE TYPE "InfraProvider" AS ENUM ('AWS');

-- CreateEnum
CREATE TYPE "InfraEnvironmentStatus" AS ENUM (
  'NOT_CONFIGURED',
  'VALIDATING',
  'PLANNING',
  'AWAITING_APPROVAL',
  'APPLYING',
  'VERIFYING',
  'READY',
  'DRIFTED',
  'DESTROYING',
  'DESTROYED',
  'FAILED',
  'NEEDS_RECONCILIATION'
);

-- CreateEnum
CREATE TYPE "InfraOperationType" AS ENUM (
  'PLAN',
  'APPLY',
  'DRIFT_CHECK',
  'RECONCILE_PLAN',
  'DESTROY_PLAN',
  'DESTROY_APPLY',
  'VERIFY'
);

-- CreateEnum
CREATE TYPE "InfraOperationStatus" AS ENUM (
  'QUEUED',
  'IN_PROGRESS',
  'AWAITING_APPROVAL',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT'
);

-- CreateEnum
CREATE TYPE "InfraPlanIntent" AS ENUM (
  'CREATE',
  'UPDATE',
  'RECONCILE',
  'NO_OP',
  'DESTROY'
);

-- CreateEnum
CREATE TYPE "InfraPlanApprovalStatus" AS ENUM (
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'SUPERSEDED',
  'CONSUMED',
  'FAILED_EXECUTION'
);

-- AlterTable: deployment_outbox
ALTER TABLE "deployment_outbox"
  ADD COLUMN "infra_operation_id" UUID;

-- CreateTable: infra_environments
CREATE TABLE "infra_environments" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "provider" "InfraProvider" NOT NULL DEFAULT 'AWS',
  "environment_name" TEXT NOT NULL DEFAULT 'aws-demo',
  "stack_id" UUID NOT NULL,
  "status" "InfraEnvironmentStatus" NOT NULL DEFAULT 'NOT_CONFIGURED',
  "account_id" TEXT,
  "region" TEXT NOT NULL DEFAULT 'ap-south-1',
  "availability_zone" TEXT,
  "desired_config_version" INTEGER NOT NULL DEFAULT 0,
  "desired_config" JSONB,
  "backend_bucket" TEXT,
  "backend_key" TEXT,
  "backend_region" TEXT,
  "state_lineage" TEXT,
  "state_serial" INTEGER,
  "source_hash" TEXT,
  "lockfile_hash" TEXT,
  "verified_account_id" TEXT,
  "verified_region" TEXT,
  "verified_at" TIMESTAMP(3),
  "observed_resources" JSONB,
  "drift_detected" BOOLEAN NOT NULL DEFAULT false,
  "last_drift_checked_at" TIMESTAMP(3),
  "last_plan_at" TIMESTAMP(3),
  "last_applied_at" TIMESTAMP(3),
  "destroyed_at" TIMESTAMP(3),
  "lock_fencing_token" TEXT,
  "active_operation_id" UUID,
  "last_error_code" TEXT,
  "last_error_message" TEXT,
  "last_residual_report" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "infra_environments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: infra_plans
CREATE TABLE "infra_plans" (
  "id" UUID NOT NULL,
  "environment_id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "requested_by_user_id" UUID NOT NULL,
  "intent" "InfraPlanIntent" NOT NULL,
  "approval_status" "InfraPlanApprovalStatus" NOT NULL DEFAULT 'PENDING',
  "is_destroy_plan" BOOLEAN NOT NULL DEFAULT false,
  "account_id" TEXT NOT NULL,
  "region" TEXT NOT NULL,
  "desired_config_version" INTEGER NOT NULL,
  "normalized_inputs" JSONB NOT NULL,
  "plan_sha256" TEXT NOT NULL,
  "source_hash" TEXT NOT NULL,
  "lockfile_hash" TEXT NOT NULL,
  "terraform_version" TEXT NOT NULL,
  "provider_version" TEXT NOT NULL,
  "state_lineage" TEXT,
  "state_serial" INTEGER,
  "artifact_relative_path" TEXT NOT NULL,
  "artifact_hmac_sha256" TEXT NOT NULL,
  "artifact_size_bytes" INTEGER NOT NULL,
  "change_summary" JSONB NOT NULL,
  "risk_flags" JSONB NOT NULL,
  "cost_estimate" JSONB NOT NULL,
  "has_changes" BOOLEAN NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "approved_by_user_id" UUID,
  "approved_at" TIMESTAMP(3),
  "approval_note" TEXT,
  "rejected_by_user_id" UUID,
  "rejected_at" TIMESTAMP(3),
  "rejection_reason" TEXT,
  "consumed_at" TIMESTAMP(3),
  "consumed_by_operation_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "infra_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable: infra_operations
CREATE TABLE "infra_operations" (
  "id" UUID NOT NULL,
  "environment_id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "requested_by_user_id" UUID NOT NULL,
  "plan_id" UUID,
  "type" "InfraOperationType" NOT NULL,
  "status" "InfraOperationStatus" NOT NULL DEFAULT 'QUEUED',
  "idempotency_key" TEXT NOT NULL,
  "correlation_id" TEXT NOT NULL,
  "phase" TEXT,
  "attempt_number" INTEGER NOT NULL DEFAULT 1,
  "fencing_token" TEXT NOT NULL,
  "claim_token" TEXT,
  "lease_expires_at" TIMESTAMP(3),
  "heartbeat_at" TIMESTAMP(3),
  "cancel_requested_at" TIMESTAMP(3),
  "failure_code" TEXT,
  "failure_message" TEXT,
  "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at" TIMESTAMP(3),
  "finished_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "infra_operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable: infra_operation_events
CREATE TABLE "infra_operation_events" (
  "id" UUID NOT NULL,
  "seq" SERIAL NOT NULL,
  "environment_id" UUID NOT NULL,
  "operation_id" UUID,
  "actor_user_id" UUID,
  "type" TEXT NOT NULL,
  "level" "DeploymentEventLevel" NOT NULL DEFAULT 'INFO',
  "status" "InfraOperationStatus",
  "environment_status" "InfraEnvironmentStatus",
  "phase" TEXT,
  "message" TEXT NOT NULL,
  "metadata" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "infra_operation_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "infra_environments_project_id_key" ON "infra_environments"("project_id");
CREATE UNIQUE INDEX "infra_environments_stack_id_key" ON "infra_environments"("stack_id");
CREATE INDEX "infra_environments_status_idx" ON "infra_environments"("status");

CREATE INDEX "infra_plans_environment_id_created_at_idx" ON "infra_plans"("environment_id", "created_at");
CREATE INDEX "infra_plans_project_id_approval_status_idx" ON "infra_plans"("project_id", "approval_status");

CREATE UNIQUE INDEX "infra_operations_project_id_idempotency_key_key" ON "infra_operations"("project_id", "idempotency_key");
CREATE INDEX "infra_operations_environment_id_created_at_idx" ON "infra_operations"("environment_id", "created_at");
CREATE INDEX "infra_operations_project_id_status_idx" ON "infra_operations"("project_id", "status");

-- At most one active queued/in-progress operation per infra environment
CREATE UNIQUE INDEX "infra_operations_one_active_per_env_idx"
  ON "infra_operations" ("environment_id")
  WHERE "status" IN ('QUEUED', 'IN_PROGRESS');

CREATE UNIQUE INDEX "infra_operation_events_seq_key" ON "infra_operation_events"("seq");
CREATE INDEX "infra_operation_events_environment_id_seq_idx" ON "infra_operation_events"("environment_id", "seq");
CREATE INDEX "infra_operation_events_operation_id_seq_idx" ON "infra_operation_events"("operation_id", "seq");

CREATE INDEX "deployment_outbox_infra_operation_id_idx" ON "deployment_outbox"("infra_operation_id");

-- AddForeignKey
ALTER TABLE "deployment_outbox"
  ADD CONSTRAINT "deployment_outbox_infra_operation_id_fkey"
  FOREIGN KEY ("infra_operation_id") REFERENCES "infra_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_environments"
  ADD CONSTRAINT "infra_environments_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_plans"
  ADD CONSTRAINT "infra_plans_environment_id_fkey"
  FOREIGN KEY ("environment_id") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_plans"
  ADD CONSTRAINT "infra_plans_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_plans"
  ADD CONSTRAINT "infra_plans_requested_by_user_id_fkey"
  FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_plans"
  ADD CONSTRAINT "infra_plans_approved_by_user_id_fkey"
  FOREIGN KEY ("approved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "infra_plans"
  ADD CONSTRAINT "infra_plans_rejected_by_user_id_fkey"
  FOREIGN KEY ("rejected_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "infra_operations"
  ADD CONSTRAINT "infra_operations_environment_id_fkey"
  FOREIGN KEY ("environment_id") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_operations"
  ADD CONSTRAINT "infra_operations_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_operations"
  ADD CONSTRAINT "infra_operations_requested_by_user_id_fkey"
  FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_operations"
  ADD CONSTRAINT "infra_operations_plan_id_fkey"
  FOREIGN KEY ("plan_id") REFERENCES "infra_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "infra_operation_events"
  ADD CONSTRAINT "infra_operation_events_environment_id_fkey"
  FOREIGN KEY ("environment_id") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "infra_operation_events"
  ADD CONSTRAINT "infra_operation_events_operation_id_fkey"
  FOREIGN KEY ("operation_id") REFERENCES "infra_operations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "infra_operation_events"
  ADD CONSTRAINT "infra_operation_events_actor_user_id_fkey"
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
