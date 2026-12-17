variable "stack_short_id" {
  description = "Immutable 8-16 hex identifier derived from stack UUID."
  type        = string

  validation {
    condition     = can(regex("^[a-f0-9]{8,16}$", var.stack_short_id))
    error_message = "stack_short_id must be 8-16 lowercase hex characters."
  }
}

variable "instance_profile_name" {
  description = "Approved pre-created EC2 instance profile name when reusing a bootstrap role."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", var.instance_profile_name))
    error_message = "instance_profile_name contains invalid characters."
  }
}

variable "create_instance_profile" {
  description = "Whether this root creates a scoped per-stack EC2 instance profile instead of attaching a reviewed existing profile."
  type        = bool
  default     = false
}

variable "ecr_repository_arn" {
  description = "Optional ECR repository ARN scoped for future image pull access."
  type        = string
  default     = ""
}

variable "cloudwatch_log_group_arn" {
  description = "Optional CloudWatch log group ARN when opt-in lifecycle event shipping is enabled."
  type        = string
  default     = ""
}

variable "project_id" {
  description = "Project UUID used to scope SSM Parameter Store secret reads."
  type        = string
  default     = ""
}

variable "aws_region" {
  description = "AWS region for parameter ARN scoping."
  type        = string
  default     = "ap-south-1"
}

variable "account_id" {
  description = "AWS account ID for parameter ARN scoping."
  type        = string
  default     = ""
}

variable "common_tags" {
  description = "Non-PII ownership tags."
  type        = map(string)
  default     = {}
}
