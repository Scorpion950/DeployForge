variable "aws_region" {
  description = "AWS region for the private Terraform state bucket."
  type        = string
  default     = "ap-south-1"

  validation {
    condition     = var.aws_region == "ap-south-1"
    error_message = "DeployForge currently restricts state buckets to ap-south-1."
  }
}

variable "expected_account_id" {
  description = "12-digit AWS account ID permitted to create/hold the state bucket."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_account_id))
    error_message = "expected_account_id must be a 12-digit AWS account ID."
  }
}

variable "state_bucket_name" {
  description = "Globally unique S3 bucket name for Terraform remote state (lowercase letters, digits, hyphens)."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{6,61}[a-z0-9]$", var.state_bucket_name))
    error_message = "state_bucket_name must be 8-63 lowercase characters using a-z, 0-9, and hyphens."
  }
}

variable "state_prefix" {
  description = "Prefix under the state bucket where DeployForge project state and .tflock files live."
  type        = string
  default     = "projects"

  validation {
    condition     = can(regex("^[a-zA-Z0-9/_-]{2,64}$", var.state_prefix)) && !strcontains(var.state_prefix, "..")
    error_message = "state_prefix must be a safe key prefix without '..'."
  }
}

variable "terraform_operator_role_arn" {
  description = "Optional ARN of the Terraform execution role for scoped bucket policy generation."
  type        = string
  default     = ""

  validation {
    condition     = var.terraform_operator_role_arn == "" || can(regex("^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_-]+$", var.terraform_operator_role_arn))
    error_message = "terraform_operator_role_arn must be empty or a valid IAM role ARN."
  }
}
