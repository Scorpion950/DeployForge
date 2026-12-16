-- CreateEnum
CREATE TYPE "AppFramework" AS ENUM ('REACT_VITE', 'NODE_SERVICE', 'DOCKERFILE');

-- CreateEnum
CREATE TYPE "DeployTarget" AS ENUM ('LOCAL', 'AWS');

-- CreateEnum
CREATE TYPE "PreparedDeploymentStatus" AS ENUM ('PREPARED');

-- CreateTable
CREATE TABLE "github_connections" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "github_user_id" TEXT NOT NULL,
    "github_login" TEXT NOT NULL,
    "access_token_encrypted" TEXT NOT NULL,
    "refresh_token_encrypted" TEXT,
    "token_expires_at" TIMESTAMP(3),
    "refresh_token_expires_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_oauth_states" (
    "id" UUID NOT NULL,
    "state_digest" TEXT NOT NULL,
    "code_verifier_encrypted" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_oauth_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_repositories" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "connection_id" UUID,
    "installation_id" TEXT NOT NULL,
    "github_repo_id" TEXT NOT NULL,
    "owner_login" TEXT NOT NULL,
    "repo_name" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "html_url" TEXT NOT NULL,
    "is_private" BOOLEAN NOT NULL,
    "default_branch" TEXT NOT NULL,
    "selected_branch" TEXT NOT NULL,
    "resolved_commit_sha" TEXT NOT NULL,
    "sha_resolved_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "application_configs" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "target" "DeployTarget" NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "framework" "AppFramework" NOT NULL,
    "repo_root" TEXT NOT NULL DEFAULT '.',
    "build_command" TEXT,
    "output_directory" TEXT,
    "start_command" TEXT,
    "container_port" INTEGER,
    "dockerfile_path" TEXT,
    "health_check_path" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "application_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_variables" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "target" "DeployTarget" NOT NULL,
    "key" TEXT NOT NULL,
    "is_secret" BOOLEAN NOT NULL DEFAULT false,
    "plain_value" TEXT,
    "encrypted_value" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_variables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prepared_deployments" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "target" "DeployTarget" NOT NULL,
    "status" "PreparedDeploymentStatus" NOT NULL DEFAULT 'PREPARED',
    "github_repo_id" TEXT NOT NULL,
    "repo_full_name" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "config_version" INTEGER NOT NULL,
    "config_snapshot" JSONB NOT NULL,
    "variable_refs" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prepared_deployments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_connections_user_id_key" ON "github_connections"("user_id");

-- CreateIndex
CREATE INDEX "github_connections_github_user_id_idx" ON "github_connections"("github_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_oauth_states_state_digest_key" ON "github_oauth_states"("state_digest");

-- CreateIndex
CREATE INDEX "github_oauth_states_user_id_project_id_idx" ON "github_oauth_states"("user_id", "project_id");

-- CreateIndex
CREATE INDEX "github_oauth_states_expires_at_idx" ON "github_oauth_states"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "project_repositories_project_id_key" ON "project_repositories"("project_id");

-- CreateIndex
CREATE INDEX "project_repositories_github_repo_id_idx" ON "project_repositories"("github_repo_id");

-- CreateIndex
CREATE INDEX "application_configs_project_id_idx" ON "application_configs"("project_id");

-- CreateIndex
CREATE UNIQUE INDEX "application_configs_project_id_target_key" ON "application_configs"("project_id", "target");

-- CreateIndex
CREATE INDEX "project_variables_project_id_target_idx" ON "project_variables"("project_id", "target");

-- CreateIndex
CREATE UNIQUE INDEX "project_variables_project_id_target_key_key" ON "project_variables"("project_id", "target", "key");

-- CreateIndex
CREATE INDEX "prepared_deployments_project_id_created_at_idx" ON "prepared_deployments"("project_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "prepared_deployments_project_id_idempotency_key_key" ON "prepared_deployments"("project_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "github_connections" ADD CONSTRAINT "github_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_oauth_states" ADD CONSTRAINT "github_oauth_states_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_oauth_states" ADD CONSTRAINT "github_oauth_states_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_oauth_states" ADD CONSTRAINT "github_oauth_states_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_repositories" ADD CONSTRAINT "project_repositories_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_repositories" ADD CONSTRAINT "project_repositories_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "github_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "application_configs" ADD CONSTRAINT "application_configs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_variables" ADD CONSTRAINT "project_variables_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prepared_deployments" ADD CONSTRAINT "prepared_deployments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prepared_deployments" ADD CONSTRAINT "prepared_deployments_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
