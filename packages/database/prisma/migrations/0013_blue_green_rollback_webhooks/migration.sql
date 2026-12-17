-- Blue-green releases, verified rollback, automatic recovery, and GitHub push webhooks

ALTER TYPE "AppRuntimeState" ADD VALUE IF NOT EXISTS 'RECOVERING';
ALTER TYPE "RuntimeOperationType" ADD VALUE IF NOT EXISTS 'ROLLBACK';
ALTER TYPE "RuntimeOperationType" ADD VALUE IF NOT EXISTS 'AUTO_RECOVER';

CREATE TYPE "RuntimeSlot" AS ENUM ('BLUE', 'GREEN');
CREATE TYPE "DeploymentReleaseSource" AS ENUM ('MANUAL', 'GITHUB_PUSH', 'ROLLBACK', 'AUTO_RECOVERY');
CREATE TYPE "DeploymentReleaseStatus" AS ENUM (
  'ACTIVE',
  'RETAINED',
  'ROLLED_BACK',
  'FAILED_BEFORE_SWITCH',
  'FAILED_AFTER_SWITCH',
  'RETIRED'
);
CREATE TYPE "RollbackEligibility" AS ENUM ('ELIGIBLE', 'RETIRED', 'EXPIRED', 'INCOMPATIBLE');
CREATE TYPE "WebhookDeliveryOutcome" AS ENUM ('ACCEPTED', 'IGNORED', 'BLOCKED', 'DUPLICATE', 'SUPERSEDED', 'FAILED');
CREATE TYPE "AutomationTriggerStatus" AS ENUM (
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'SUPERSEDED',
  'BLOCKED'
);

ALTER TABLE "prepared_deployments"
  ADD COLUMN IF NOT EXISTS "trigger_source" "DeploymentReleaseSource" NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "webhook_intent_id" UUID;

ALTER TABLE "deployment_runs"
  ADD COLUMN IF NOT EXISTS "trigger_source" "DeploymentReleaseSource" NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "webhook_intent_id" UUID;

ALTER TABLE "deployment_outbox"
  ADD COLUMN IF NOT EXISTS "webhook_intent_id" UUID;

ALTER TABLE "application_runtimes"
  ADD COLUMN IF NOT EXISTS "active_slot" "RuntimeSlot",
  ADD COLUMN IF NOT EXISTS "serving_release_id" UUID,
  ADD COLUMN IF NOT EXISTS "previous_healthy_release_id" UUID,
  ADD COLUMN IF NOT EXISTS "candidate_slot" "RuntimeSlot",
  ADD COLUMN IF NOT EXISTS "candidate_generation" INTEGER,
  ADD COLUMN IF NOT EXISTS "route_generation" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "route_verified_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "route_observation_status" TEXT,
  ADD COLUMN IF NOT EXISTS "auto_recovery_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_recovery_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "last_recovery_reason" TEXT,
  ADD COLUMN IF NOT EXISTS "last_attempt_outcome" TEXT;

ALTER TABLE "runtime_operations"
  ADD COLUMN IF NOT EXISTS "slot" "RuntimeSlot",
  ADD COLUMN IF NOT EXISTS "expected_generation" INTEGER,
  ADD COLUMN IF NOT EXISTS "source_release_id" UUID,
  ADD COLUMN IF NOT EXISTS "target_release_id" UUID,
  ADD COLUMN IF NOT EXISTS "reason" TEXT,
  ADD COLUMN IF NOT EXISTS "trigger_source" "DeploymentReleaseSource" NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "triggered_by_delivery_id" UUID,
  ADD COLUMN IF NOT EXISTS "webhook_intent_id" UUID,
  ADD COLUMN IF NOT EXISTS "recovered_by_operation_id" UUID,
  ADD COLUMN IF NOT EXISTS "stabilization_passed" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "stabilization_failed" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "drain_timed_out" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "deployment_releases" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "target" "DeployTarget" NOT NULL,
  "source" "DeploymentReleaseSource" NOT NULL DEFAULT 'MANUAL',
  "status" "DeploymentReleaseStatus" NOT NULL DEFAULT 'RETAINED',
  "rollback_eligibility" "RollbackEligibility" NOT NULL DEFAULT 'ELIGIBLE',
  "slot" "RuntimeSlot",
  "generation" INTEGER NOT NULL,
  "release_marker" TEXT NOT NULL,
  "prepared_deployment_id" UUID,
  "deployment_run_id" UUID,
  "artifact_id" UUID,
  "runtime_operation_id" UUID,
  "aws_publication_id" UUID,
  "infra_environment_id" UUID,
  "repo_full_name" TEXT NOT NULL,
  "branch" TEXT NOT NULL,
  "commit_sha" TEXT NOT NULL,
  "framework" "AppFramework" NOT NULL,
  "config_version" INTEGER NOT NULL,
  "config_snapshot" JSONB NOT NULL,
  "variable_refs" JSONB NOT NULL,
  "image_repository" TEXT,
  "image_digest" TEXT NOT NULL,
  "image_reference" TEXT NOT NULL,
  "container_name" TEXT,
  "internal_port" INTEGER NOT NULL,
  "health_check_path" TEXT NOT NULL,
  "smoke_verified" BOOLEAN NOT NULL DEFAULT true,
  "scan_verified" BOOLEAN NOT NULL DEFAULT true,
  "parent_release_id" UUID,
  "recovered_to_release_id" UUID,
  "trigger_delivery_id" UUID,
  "webhook_intent_id" UUID,
  "failure_classification" TEXT,
  "failure_reason" TEXT,
  "last_health_http_status" INTEGER,
  "last_health_checked_at" TIMESTAMP(3),
  "activated_at" TIMESTAMP(3),
  "superseded_at" TIMESTAMP(3),
  "duration_ms" INTEGER,
  "retired_at" TIMESTAMP(3),
  "retired_reason" TEXT,
  "created_by_user_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "deployment_releases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "deployment_releases_project_id_target_generation_key"
  ON "deployment_releases"("project_id", "target", "generation");
CREATE INDEX IF NOT EXISTS "deployment_releases_project_id_target_created_at_idx"
  ON "deployment_releases"("project_id", "target", "created_at");
CREATE INDEX IF NOT EXISTS "deployment_releases_project_id_target_status_idx"
  ON "deployment_releases"("project_id", "target", "status");
CREATE INDEX IF NOT EXISTS "deployment_releases_artifact_id_idx"
  ON "deployment_releases"("artifact_id");
CREATE INDEX IF NOT EXISTS "deployment_releases_image_digest_idx"
  ON "deployment_releases"("image_digest");

ALTER TABLE "deployment_releases"
  ADD CONSTRAINT "deployment_releases_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "project_automation_rules" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "target" "DeployTarget" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "paused" BOOLEAN NOT NULL DEFAULT false,
  "pause_reason" TEXT,
  "paused_at" TIMESTAMP(3),
  "repo_full_name" TEXT,
  "github_repo_id" TEXT,
  "installation_id" TEXT,
  "branch" TEXT NOT NULL,
  "approved_config_version" INTEGER,
  "aws_operator_opt_in" BOOLEAN NOT NULL DEFAULT false,
  "aws_operator_user_id" UUID,
  "consent_version" INTEGER NOT NULL DEFAULT 1,
  "consented_by_user_id" UUID,
  "consented_at" TIMESTAMP(3),
  "last_delivery_id" UUID,
  "last_delivery_outcome" TEXT,
  "last_delivery_reason" TEXT,
  "last_delivery_at" TIMESTAMP(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "project_automation_rules_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "project_automation_rules_project_id_target_key"
  ON "project_automation_rules"("project_id", "target");
CREATE INDEX IF NOT EXISTS "project_automation_rules_github_repo_id_enabled_idx"
  ON "project_automation_rules"("github_repo_id", "enabled");
CREATE INDEX IF NOT EXISTS "project_automation_rules_installation_id_idx"
  ON "project_automation_rules"("installation_id");

ALTER TABLE "project_automation_rules"
  ADD CONSTRAINT "project_automation_rules_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "github_webhook_deliveries" (
  "id" UUID NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'github',
  "delivery_guid" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "action" TEXT,
  "payload_sha256" TEXT NOT NULL,
  "installation_id" TEXT,
  "github_repo_id" TEXT,
  "repo_full_name" TEXT,
  "ref" TEXT,
  "after_sha" TEXT,
  "forced" BOOLEAN NOT NULL DEFAULT false,
  "outcome" "WebhookDeliveryOutcome" NOT NULL DEFAULT 'ACCEPTED',
  "reason" TEXT,
  "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processed_at" TIMESTAMP(3),

  CONSTRAINT "github_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "github_webhook_deliveries_provider_delivery_guid_key"
  ON "github_webhook_deliveries"("provider", "delivery_guid");
CREATE INDEX IF NOT EXISTS "github_webhook_deliveries_github_repo_id_after_sha_idx"
  ON "github_webhook_deliveries"("github_repo_id", "after_sha");
CREATE INDEX IF NOT EXISTS "github_webhook_deliveries_received_at_idx"
  ON "github_webhook_deliveries"("received_at");

CREATE TABLE IF NOT EXISTS "webhook_deployment_intents" (
  "id" UUID NOT NULL,
  "rule_id" UUID NOT NULL,
  "delivery_id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "target" "DeployTarget" NOT NULL,
  "installation_id" TEXT NOT NULL,
  "github_repo_id" TEXT NOT NULL,
  "repo_full_name" TEXT NOT NULL,
  "branch" TEXT NOT NULL,
  "commit_sha" TEXT NOT NULL,
  "config_version" INTEGER NOT NULL,
  "content_fingerprint" TEXT NOT NULL,
  "status" "AutomationTriggerStatus" NOT NULL DEFAULT 'QUEUED',
  "reason" TEXT,
  "prepared_deployment_id" UUID,
  "deployment_run_id" UUID,
  "runtime_operation_id" UUID,
  "release_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "webhook_deployment_intents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "webhook_deployment_intents_rule_id_content_fingerprint_key"
  ON "webhook_deployment_intents"("rule_id", "content_fingerprint");
CREATE INDEX IF NOT EXISTS "webhook_deployment_intents_project_id_target_status_idx"
  ON "webhook_deployment_intents"("project_id", "target", "status");
CREATE INDEX IF NOT EXISTS "webhook_deployment_intents_delivery_id_idx"
  ON "webhook_deployment_intents"("delivery_id");

ALTER TABLE "webhook_deployment_intents"
  ADD CONSTRAINT "webhook_deployment_intents_rule_id_fkey"
  FOREIGN KEY ("rule_id") REFERENCES "project_automation_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhook_deployment_intents"
  ADD CONSTRAINT "webhook_deployment_intents_delivery_id_fkey"
  FOREIGN KEY ("delivery_id") REFERENCES "github_webhook_deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhook_deployment_intents"
  ADD CONSTRAINT "webhook_deployment_intents_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "deployment_outbox"
  ADD CONSTRAINT "deployment_outbox_webhook_intent_id_fkey"
  FOREIGN KEY ("webhook_intent_id") REFERENCES "webhook_deployment_intents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Reconcile pre-existing verified running or stopped runtimes into immutable initial releases (without disturbing running containers)
INSERT INTO "deployment_releases" (
  "id",
  "project_id",
  "target",
  "source",
  "status",
  "rollback_eligibility",
  "slot",
  "generation",
  "release_marker",
  "prepared_deployment_id",
  "deployment_run_id",
  "artifact_id",
  "infra_environment_id",
  "repo_full_name",
  "branch",
  "commit_sha",
  "framework",
  "config_version",
  "config_snapshot",
  "variable_refs",
  "image_digest",
  "image_reference",
  "container_name",
  "internal_port",
  "health_check_path",
  "smoke_verified",
  "scan_verified",
  "activated_at",
  "last_health_http_status",
  "last_health_checked_at",
  "created_at",
  "updated_at"
)
SELECT
  md5(ar."id"::text || ':' || ar."active_generation"::text)::uuid,
  ar."project_id",
  ar."target",
  'MANUAL'::"DeploymentReleaseSource",
  CASE
    WHEN ar."observed_state" = 'RUNNING' THEN 'ACTIVE'::"DeploymentReleaseStatus"
    ELSE 'RETAINED'::"DeploymentReleaseStatus"
  END,
  CASE
    WHEN ar."active_artifact_id" IS NOT NULL
      AND ar."active_prepared_deployment_id" IS NOT NULL
      AND ar."active_image_digest" IS NOT NULL
      AND ar."active_image_reference" IS NOT NULL
      AND ar."active_commit_sha" IS NOT NULL
    THEN 'ELIGIBLE'::"RollbackEligibility"
    ELSE 'INCOMPATIBLE'::"RollbackEligibility"
  END,
  'BLUE'::"RuntimeSlot",
  ar."active_generation",
  COALESCE(ar."active_release_marker", 'legacy-g' || ar."active_generation"::text),
  ar."active_prepared_deployment_id",
  ar."active_deployment_run_id",
  ar."active_artifact_id",
  ar."infra_environment_id",
  COALESCE(ar."active_repo_full_name", 'unknown/repository'),
  COALESCE(ar."active_branch", 'main'),
  COALESCE(ar."active_commit_sha", repeat('0', 40)),
  COALESCE(ar."active_framework", 'NODE_SERVICE'::"AppFramework"),
  COALESCE(ar."active_config_version", 1),
  COALESCE(pd."config_snapshot", jsonb_build_object(
    'framework', COALESCE(ar."active_framework"::text, 'NODE_SERVICE'),
    'repoRoot', '.',
    'containerPort', COALESCE(ar."internal_port", 8080),
    'healthCheckPath', COALESCE(ar."health_check_path", '/')
  )),
  COALESCE(pd."variable_refs", '[]'::jsonb),
  COALESCE(ar."active_image_digest", ''),
  COALESCE(ar."active_image_reference", ''),
  ar."current_container_name",
  COALESCE(ar."internal_port", 8080),
  COALESCE(ar."health_check_path", '/'),
  true,
  true,
  ar."last_deployed_at",
  ar."last_health_http_status",
  ar."last_health_checked_at",
  COALESCE(ar."last_deployed_at", ar."created_at"),
  ar."updated_at"
FROM "application_runtimes" ar
LEFT JOIN "prepared_deployments" pd ON pd."id" = ar."active_prepared_deployment_id"
WHERE ar."active_generation" > 0
  AND ar."observed_state" IN ('RUNNING', 'STOPPED', 'UNHEALTHY')
ON CONFLICT ("project_id", "target", "generation") DO NOTHING;

UPDATE "application_runtimes" ar
SET
  "active_slot" = COALESCE(ar."active_slot", 'BLUE'::"RuntimeSlot"),
  "route_generation" = GREATEST(ar."route_generation", ar."active_generation"),
  "serving_release_id" = CASE
    WHEN ar."observed_state" = 'RUNNING' THEN dr."id"
    ELSE ar."serving_release_id"
  END
FROM "deployment_releases" dr
WHERE dr."project_id" = ar."project_id"
  AND dr."target" = ar."target"
  AND dr."generation" = ar."active_generation"
  AND ar."active_generation" > 0;
