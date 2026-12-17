provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.expected_account_id]

  default_tags {
    tags = {
      Product   = "DeployForge"
      Env       = var.environment_name
      ProjectId = var.project_id
      StackId   = var.stack_id
      ManagedBy = "deployforge-infra-worker"
    }
  }
}
