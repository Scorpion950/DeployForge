-- AlterTable: application_runtimes
ALTER TABLE "application_runtimes"
  ADD COLUMN "infra_environment_id" UUID,
  ADD COLUMN "aws_account_id" TEXT,
  ADD COLUMN "aws_region" TEXT,
  ADD COLUMN "ec2_instance_id" TEXT,
  ADD COLUMN "public_ip" TEXT,
  ADD COLUMN "ecr_repository_url" TEXT,
  ADD COLUMN "active_release_marker" TEXT,
  ADD COLUMN "reachability_status" TEXT,
  ADD COLUMN "reachability_checked_at" TIMESTAMP(3),
  ADD COLUMN "reachability_error" TEXT,
  ADD COLUMN "allowed_ingress_cidr" TEXT,
  ADD COLUMN "ssm_document_name" TEXT,
  ADD COLUMN "last_command_id" TEXT;

-- AlterTable: runtime_operations
ALTER TABLE "runtime_operations"
  ADD COLUMN "infra_environment_id" UUID,
  ADD COLUMN "ec2_instance_id" TEXT,
  ADD COLUMN "ssm_document_name" TEXT,
  ADD COLUMN "ssm_command_id" TEXT,
  ADD COLUMN "ssm_invocation_status" TEXT,
  ADD COLUMN "command_deadline_at" TIMESTAMP(3),
  ADD COLUMN "aws_artifact_publication_id" UUID,
  ADD COLUMN "ssm_parameter_paths" JSONB;

-- CreateTable: aws_artifact_publications
CREATE TABLE "aws_artifact_publications" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "artifact_id" UUID NOT NULL,
  "infra_environment_id" UUID NOT NULL,
  "source_registry" TEXT NOT NULL,
  "source_image_ref" TEXT NOT NULL,
  "source_image_digest" TEXT NOT NULL,
  "ecr_registry" TEXT NOT NULL,
  "ecr_repository_name" TEXT NOT NULL,
  "ecr_repository_url" TEXT NOT NULL,
  "destination_tag" TEXT NOT NULL,
  "destination_digest" TEXT NOT NULL,
  "destination_image_ref" TEXT NOT NULL,
  "source_platform_digest" TEXT,
  "config_digest" TEXT,
  "architecture" TEXT NOT NULL,
  "os" TEXT NOT NULL,
  "media_type" TEXT NOT NULL,
  "size_bytes" BIGINT NOT NULL,
  "reused_existing" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'PUBLISHED',
  "verified_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "aws_artifact_publications_pkey" PRIMARY KEY ("id")
);

-- CreateTable: pending_aws_deployments
CREATE TABLE "pending_aws_deployments" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "prepared_deployment_id" UUID NOT NULL,
  "infra_environment_id" UUID NOT NULL,
  "linked_infra_plan_id" UUID,
  "linked_infra_operation_id" UUID,
  "desired_config_version" INTEGER NOT NULL,
  "snapshot_commit_sha" TEXT NOT NULL,
  "snapshot_config_version" INTEGER NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'WAITING_FOR_INFRA',
  "blocked_reason" TEXT,
  "resumed_deployment_run_id" UUID,
  "resumed_runtime_operation_id" UUID,
  "resumed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "pending_aws_deployments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "aws_artifact_publications_infra_environment_id_destination_tag_key"
  ON "aws_artifact_publications"("infra_environment_id", "destination_tag");
CREATE INDEX "aws_artifact_publications_project_id_artifact_id_idx"
  ON "aws_artifact_publications"("project_id", "artifact_id");
CREATE INDEX "aws_artifact_publications_destination_digest_idx"
  ON "aws_artifact_publications"("destination_digest");

CREATE UNIQUE INDEX "pending_aws_deployments_project_id_idempotency_key_key"
  ON "pending_aws_deployments"("project_id", "idempotency_key");
CREATE INDEX "pending_aws_deployments_infra_environment_id_status_idx"
  ON "pending_aws_deployments"("infra_environment_id", "status");
CREATE INDEX "pending_aws_deployments_project_id_status_idx"
  ON "pending_aws_deployments"("project_id", "status");

-- AddForeignKey
ALTER TABLE "aws_artifact_publications"
  ADD CONSTRAINT "aws_artifact_publications_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "aws_artifact_publications"
  ADD CONSTRAINT "aws_artifact_publications_artifact_id_fkey"
  FOREIGN KEY ("artifact_id") REFERENCES "build_artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "aws_artifact_publications"
  ADD CONSTRAINT "aws_artifact_publications_infra_environment_id_fkey"
  FOREIGN KEY ("infra_environment_id") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "pending_aws_deployments"
  ADD CONSTRAINT "pending_aws_deployments_project_id_fkey"
  FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "pending_aws_deployments"
  ADD CONSTRAINT "pending_aws_deployments_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "pending_aws_deployments"
  ADD CONSTRAINT "pending_aws_deployments_prepared_deployment_id_fkey"
  FOREIGN KEY ("prepared_deployment_id") REFERENCES "prepared_deployments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "pending_aws_deployments"
  ADD CONSTRAINT "pending_aws_deployments_infra_environment_id_fkey"
  FOREIGN KEY ("infra_environment_id") REFERENCES "infra_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
