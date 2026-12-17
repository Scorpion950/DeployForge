-- Additive schema for security audit log, persistent in-app notifications, telemetry metric samples, API latency buckets, and optional CloudWatch export state.

CREATE TYPE "AuditActorType" AS ENUM ('USER', 'OPERATOR', 'SYSTEM', 'GITHUB_WEBHOOK');
CREATE TYPE "AuditDecision" AS ENUM ('ALLOW', 'DENY', 'SYSTEM');
CREATE TYPE "AuditOutcome" AS ENUM ('SUCCEEDED', 'FAILED', 'BLOCKED', 'CANCELLED');
CREATE TYPE "NotificationSeverity" AS ENUM ('INFO', 'WARNING', 'CRITICAL');
CREATE TYPE "NotificationCategory" AS ENUM (
  'DEPLOYMENT_FAILED',
  'ROLLBACK_RESTORED',
  'ROLLBACK_FAILED',
  'APP_UNHEALTHY',
  'APP_RECOVERED',
  'APPROVAL_NEEDED',
  'INFRA_FAILED',
  'WORKER_OFFLINE',
  'MONITORING_ISSUE'
);
CREATE TYPE "MetricSource" AS ENUM ('RUNTIME_RUNNER', 'CLOUDWATCH_EC2');
CREATE TYPE "MetricScope" AS ENUM ('CONTAINER', 'EC2_HOST');

ALTER TABLE "infra_environments"
  ADD COLUMN IF NOT EXISTS "cloudwatch_metrics_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "cloudwatch_logs_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "cloudwatch_log_group_name" TEXT,
  ADD COLUMN IF NOT EXISTS "cloudwatch_log_retention_days" INTEGER,
  ADD COLUMN IF NOT EXISTS "cloudwatch_last_export_seq" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "cloudwatch_last_export_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cloudwatch_last_export_error" TEXT,
  ADD COLUMN IF NOT EXISTS "cloudwatch_metrics_last_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cloudwatch_metrics_last_error" TEXT;

CREATE TABLE IF NOT EXISTS "audit_logs" (
  "id" UUID NOT NULL,
  "seq" SERIAL NOT NULL,
  "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "actor_user_id" UUID,
  "actor_type" "AuditActorType" NOT NULL,
  "actor_label" TEXT NOT NULL,
  "project_id" UUID,
  "project_name" TEXT,
  "target" "DeployTarget",
  "environment_id" UUID,
  "action" TEXT NOT NULL,
  "decision" "AuditDecision" NOT NULL,
  "outcome" "AuditOutcome" NOT NULL,
  "reason_code" TEXT,
  "summary" TEXT NOT NULL,
  "correlation_id" TEXT NOT NULL,
  "metadata" JSONB,
  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "audit_logs_seq_key" ON "audit_logs"("seq");
CREATE INDEX IF NOT EXISTS "audit_logs_occurred_at_idx" ON "audit_logs"("occurred_at");
CREATE INDEX IF NOT EXISTS "audit_logs_project_id_occurred_at_idx" ON "audit_logs"("project_id", "occurred_at");
CREATE INDEX IF NOT EXISTS "audit_logs_actor_user_id_occurred_at_idx" ON "audit_logs"("actor_user_id", "occurred_at");
CREATE INDEX IF NOT EXISTS "audit_logs_action_outcome_occurred_at_idx" ON "audit_logs"("action", "outcome", "occurred_at");

ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_actor_user_id_fkey"
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "user_notifications" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "project_id" UUID,
  "deployment_run_id" UUID,
  "runtime_operation_id" UUID,
  "infra_operation_id" UUID,
  "severity" "NotificationSeverity" NOT NULL,
  "category" "NotificationCategory" NOT NULL,
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "link_path" TEXT,
  "dedupe_key" TEXT NOT NULL,
  "read_at" TIMESTAMP(3),
  "resolved_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "user_notifications_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "user_notifications_user_id_dedupe_key_key" ON "user_notifications"("user_id", "dedupe_key");
CREATE INDEX IF NOT EXISTS "user_notifications_user_id_read_at_created_at_idx" ON "user_notifications"("user_id", "read_at", "created_at");
CREATE INDEX IF NOT EXISTS "user_notifications_created_at_idx" ON "user_notifications"("created_at");

ALTER TABLE "user_notifications"
  ADD CONSTRAINT "user_notifications_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "user_notifications"
  ADD CONSTRAINT "user_notifications_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "project_metric_samples" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "target" "DeployTarget" NOT NULL,
  "source" "MetricSource" NOT NULL,
  "metric_scope" "MetricScope" NOT NULL,
  "generation" INTEGER,
  "slot" "RuntimeSlot",
  "release_marker" TEXT,
  "cpu_percent" DOUBLE PRECISION,
  "memory_used_bytes" BIGINT,
  "memory_limit_bytes" BIGINT,
  "network_in_bytes" DOUBLE PRECISION,
  "network_out_bytes" DOUBLE PRECISION,
  "health_ok" BOOLEAN,
  "health_http_status" INTEGER,
  "restart_count" INTEGER,
  "status_check_failed" BOOLEAN,
  "observed_at" TIMESTAMP(3) NOT NULL,
  "interval_sec" INTEGER NOT NULL DEFAULT 30,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "project_metric_samples_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "project_metric_samples_project_id_target_observed_at_idx" ON "project_metric_samples"("project_id", "target", "observed_at");
CREATE INDEX IF NOT EXISTS "project_metric_samples_observed_at_idx" ON "project_metric_samples"("observed_at");

ALTER TABLE "project_metric_samples"
  ADD CONSTRAINT "project_metric_samples_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "api_request_metric_buckets" (
  "id" UUID NOT NULL,
  "bucket_start" TIMESTAMP(3) NOT NULL,
  "route_template" TEXT NOT NULL,
  "status_class" TEXT NOT NULL,
  "request_count" INTEGER NOT NULL DEFAULT 0,
  "error_count" INTEGER NOT NULL DEFAULT 0,
  "le_10_ms" INTEGER NOT NULL DEFAULT 0,
  "le_25_ms" INTEGER NOT NULL DEFAULT 0,
  "le_50_ms" INTEGER NOT NULL DEFAULT 0,
  "le_100_ms" INTEGER NOT NULL DEFAULT 0,
  "le_250_ms" INTEGER NOT NULL DEFAULT 0,
  "le_500_ms" INTEGER NOT NULL DEFAULT 0,
  "le_1000_ms" INTEGER NOT NULL DEFAULT 0,
  "le_2500_ms" INTEGER NOT NULL DEFAULT 0,
  "gt_2500_ms" INTEGER NOT NULL DEFAULT 0,
  "total_duration_ms" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "api_request_metric_buckets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "api_request_metric_buckets_bucket_start_route_template_status_c_key"
  ON "api_request_metric_buckets"("bucket_start", "route_template", "status_class");
CREATE INDEX IF NOT EXISTS "api_request_metric_buckets_bucket_start_idx" ON "api_request_metric_buckets"("bucket_start");
