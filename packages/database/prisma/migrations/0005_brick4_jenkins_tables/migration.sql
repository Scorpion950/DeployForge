-- AlterTable (additive for existing Brick 3 runs)
ALTER TABLE "deployment_runs"
  ADD COLUMN "correlation_id" TEXT,
  ADD COLUMN "auto_start_build" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "build_attempt_number" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "build_started_at" TIMESTAMP(3),
  ADD COLUMN "build_finished_at" TIMESTAMP(3),
  ADD COLUMN "image_ready_at" TIMESTAMP(3),
  ADD COLUMN "timed_out_at" TIMESTAMP(3),
  ADD COLUMN "jenkins_job_name" TEXT,
  ADD COLUMN "jenkins_queue_id" TEXT,
  ADD COLUMN "jenkins_build_number" INTEGER,
  ADD COLUMN "jenkins_build_url" TEXT;

-- CreateTable
CREATE TABLE "trusted_repositories" (
  "id" UUID NOT NULL,
  "repo_full_name" TEXT NOT NULL,
  "github_repo_id" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "notes" TEXT NOT NULL DEFAULT '',
  "created_by_user_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "trusted_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "build_attempts" (
  "id" UUID NOT NULL,
  "deployment_run_id" UUID NOT NULL,
  "attempt_number" INTEGER NOT NULL,
  "correlation_id" TEXT NOT NULL,
  "status" "DeploymentRunStatus" NOT NULL,
  "jenkins_job_name" TEXT NOT NULL,
  "jenkins_queue_id" TEXT,
  "jenkins_build_number" INTEGER,
  "jenkins_build_url" TEXT,
  "staged_build_id" TEXT NOT NULL,
  "log_cursor" INTEGER NOT NULL DEFAULT 0,
  "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at" TIMESTAMP(3),
  "duration_ms" INTEGER,
  "failure_code" TEXT,
  "failure_message" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "build_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "build_stages" (
  "id" UUID NOT NULL,
  "deployment_run_id" UUID NOT NULL,
  "build_attempt_id" UUID NOT NULL,
  "stage" "BuildStageName" NOT NULL,
  "order_index" INTEGER NOT NULL,
  "status" "BuildStageStatus" NOT NULL DEFAULT 'PENDING',
  "summary" TEXT,
  "started_at" TIMESTAMP(3),
  "finished_at" TIMESTAMP(3),
  "duration_ms" INTEGER,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "build_stages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "build_log_entries" (
  "id" UUID NOT NULL,
  "seq" SERIAL NOT NULL,
  "deployment_run_id" UUID NOT NULL,
  "build_attempt_id" UUID,
  "stage" "BuildStageName",
  "level" "BuildLogLevel" NOT NULL DEFAULT 'INFO',
  "line_number" INTEGER NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'JENKINS',
  "message" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "build_log_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "build_artifacts" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "deployment_run_id" UUID NOT NULL,
  "build_attempt_id" UUID,
  "prepared_deployment_id" UUID NOT NULL,
  "github_repo_id" TEXT NOT NULL,
  "repo_full_name" TEXT NOT NULL,
  "commit_sha" TEXT NOT NULL,
  "build_attempt_number" INTEGER NOT NULL,
  "framework" "AppFramework" NOT NULL,
  "registry_type" TEXT NOT NULL DEFAULT 'LOCAL_REGISTRY',
  "image_repository" TEXT NOT NULL,
  "image_tag" TEXT NOT NULL,
  "image_reference" TEXT NOT NULL,
  "image_digest" TEXT NOT NULL,
  "size_bytes" BIGINT NOT NULL,
  "jenkins_build_number" INTEGER,
  "build_duration_ms" INTEGER NOT NULL,
  "verified_at" TIMESTAMP(3) NOT NULL,
  "retained" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "build_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vulnerability_scan_results" (
  "id" UUID NOT NULL,
  "deployment_run_id" UUID NOT NULL,
  "build_attempt_id" UUID,
  "artifact_id" UUID,
  "scanner_name" TEXT NOT NULL DEFAULT 'trivy',
  "scanner_version" TEXT NOT NULL,
  "scanned_at" TIMESTAMP(3) NOT NULL,
  "critical_count" INTEGER NOT NULL DEFAULT 0,
  "high_count" INTEGER NOT NULL DEFAULT 0,
  "medium_count" INTEGER NOT NULL DEFAULT 0,
  "low_count" INTEGER NOT NULL DEFAULT 0,
  "unknown_count" INTEGER NOT NULL DEFAULT 0,
  "policy_outcome" "VulnerabilityPolicyOutcome" NOT NULL,
  "policy_summary" TEXT NOT NULL,
  "raw_findings_summary" JSONB,
  "infrastructure_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "vulnerability_scan_results_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "trusted_repositories_repo_full_name_key" ON "trusted_repositories"("repo_full_name");

-- CreateIndex
CREATE INDEX "build_attempts_deployment_run_id_created_at_idx" ON "build_attempts"("deployment_run_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "build_attempts_deployment_run_id_attempt_number_key" ON "build_attempts"("deployment_run_id", "attempt_number");

-- CreateIndex
CREATE INDEX "build_stages_deployment_run_id_order_index_idx" ON "build_stages"("deployment_run_id", "order_index");

-- CreateIndex
CREATE UNIQUE INDEX "build_stages_build_attempt_id_stage_key" ON "build_stages"("build_attempt_id", "stage");

-- CreateIndex
CREATE UNIQUE INDEX "build_log_entries_seq_key" ON "build_log_entries"("seq");

-- CreateIndex
CREATE INDEX "build_log_entries_deployment_run_id_seq_idx" ON "build_log_entries"("deployment_run_id", "seq");

-- CreateIndex
CREATE INDEX "build_log_entries_build_attempt_id_seq_idx" ON "build_log_entries"("build_attempt_id", "seq");

-- CreateIndex
CREATE INDEX "build_artifacts_project_id_created_at_idx" ON "build_artifacts"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "build_artifacts_image_digest_idx" ON "build_artifacts"("image_digest");

-- CreateIndex
CREATE UNIQUE INDEX "build_artifacts_deployment_run_id_build_attempt_number_key" ON "build_artifacts"("deployment_run_id", "build_attempt_number");

-- CreateIndex
CREATE INDEX "vulnerability_scan_results_deployment_run_id_created_at_idx" ON "vulnerability_scan_results"("deployment_run_id", "created_at");

-- Extend partial unique index to hold active lock across build & scan lifecycle
DROP INDEX IF EXISTS "deployment_runs_one_active_per_project_target_idx";
CREATE UNIQUE INDEX "deployment_runs_one_active_per_project_target_idx"
ON "deployment_runs"("project_id", "target")
WHERE "status" IN ('QUEUED', 'VALIDATING', 'BUILD_QUEUED', 'BUILDING', 'SCANNING');

-- AddForeignKey
ALTER TABLE "build_attempts" ADD CONSTRAINT "build_attempts_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_stages" ADD CONSTRAINT "build_stages_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_stages" ADD CONSTRAINT "build_stages_build_attempt_id_fkey" FOREIGN KEY ("build_attempt_id") REFERENCES "build_attempts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_log_entries" ADD CONSTRAINT "build_log_entries_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_log_entries" ADD CONSTRAINT "build_log_entries_build_attempt_id_fkey" FOREIGN KEY ("build_attempt_id") REFERENCES "build_attempts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_artifacts" ADD CONSTRAINT "build_artifacts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_artifacts" ADD CONSTRAINT "build_artifacts_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_artifacts" ADD CONSTRAINT "build_artifacts_build_attempt_id_fkey" FOREIGN KEY ("build_attempt_id") REFERENCES "build_attempts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vulnerability_scan_results" ADD CONSTRAINT "vulnerability_scan_results_deployment_run_id_fkey" FOREIGN KEY ("deployment_run_id") REFERENCES "deployment_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vulnerability_scan_results" ADD CONSTRAINT "vulnerability_scan_results_build_attempt_id_fkey" FOREIGN KEY ("build_attempt_id") REFERENCES "build_attempts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vulnerability_scan_results" ADD CONSTRAINT "vulnerability_scan_results_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "build_artifacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
