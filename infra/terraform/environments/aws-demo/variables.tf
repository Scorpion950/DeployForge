variable "aws_region" {
  description = "AWS region for the project environment."
  type        = string
  default     = "ap-south-1"

  validation {
    condition     = var.aws_region == "ap-south-1"
    error_message = "DeployForge only allows the ap-south-1 region."
  }
}

variable "expected_account_id" {
  description = "Verified 12-digit AWS account ID bound to this environment."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.expected_account_id))
    error_message = "expected_account_id must be a 12-digit AWS account ID."
  }
}

variable "environment_name" {
  description = "Normalized infrastructure environment slug."
  type        = string
  default     = "aws-demo"

  validation {
    condition     = var.environment_name == "aws-demo"
    error_message = "Only the aws-demo environment is supported."
  }
}

variable "project_id" {
  description = "Opaque DeployForge project UUID (no user email/username/PII)."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.project_id))
    error_message = "project_id must be a canonical UUID."
  }
}

variable "stack_id" {
  description = "Server-generated immutable stack UUID for state key and resource tagging."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.stack_id))
    error_message = "stack_id must be a canonical UUID."
  }
}

variable "availability_zone" {
  description = "Verified Availability Zone in ap-south-1."
  type        = string

  validation {
    condition     = can(regex("^ap-south-1[a-z]$", var.availability_zone))
    error_message = "availability_zone must be an explicit ap-south-1 Availability Zone."
  }
}

variable "vpc_cidr" {
  description = "RFC1918 VPC IPv4 CIDR block."
  type        = string
  default     = "10.20.0.0/16"

  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && can(regex("^(10\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|192\\.168\\.).*/(1[6-9]|2[0-4])$", var.vpc_cidr))
    error_message = "vpc_cidr must be a valid RFC1918 IPv4 CIDR between /16 and /24."
  }
}

variable "public_subnet_cidr" {
  description = "Subnet CIDR carved out of vpc_cidr."
  type        = string
  default     = "10.20.1.0/24"

  validation {
    condition     = can(cidrhost(var.public_subnet_cidr, 0)) && can(regex("/(2[0-8])$", var.public_subnet_cidr))
    error_message = "public_subnet_cidr must be a valid IPv4 CIDR between /20 and /28."
  }
}

variable "instance_type" {
  description = "Approved EC2 instance type."
  type        = string
  default     = "t3.micro"

  validation {
    condition     = contains(["t3.micro", "t3.small", "c7i-flex.large"], var.instance_type)
    error_message = "instance_type must be one of t3.micro, t3.small, or c7i-flex.large."
  }
}

variable "ami_id" {
  description = "Pinned immutable Amazon Linux 2023 x86_64 AMI ID for this environment."
  type        = string

  validation {
    condition     = can(regex("^ami-[0-9a-f]{8,17}$", var.ami_id))
    error_message = "ami_id must be a pinned AWS AMI ID (e.g. ami-0123456789abcdef0)."
  }
}

variable "root_volume_size_gb" {
  description = "Encrypted root EBS gp3 size in GiB."
  type        = number
  default     = 30

  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb <= 80 && floor(var.root_volume_size_gb) == var.root_volume_size_gb
    error_message = "root_volume_size_gb must be an integer between 30 and 80 GiB."
  }
}

variable "root_volume_delete_on_termination" {
  description = "Delete root EBS volume when instance terminates."
  type        = bool
  default     = true
}

variable "assign_public_ip" {
  description = "Attach a public IPv4 address for outbound SSM connectivity without NAT gateway."
  type        = bool
  default     = true
}

variable "instance_profile_name" {
  description = "Approved pre-bootstrapped EC2 instance profile name."
  type        = string
  default     = "DeployForgeEC2Role"

  validation {
    condition     = can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", var.instance_profile_name))
    error_message = "instance_profile_name contains invalid characters."
  }
}

variable "create_instance_profile" {
  description = "Optional flag to create a scoped per-stack EC2 instance profile instead of attaching a reviewed existing profile."
  type        = bool
  default     = false
}

variable "enable_ecr" {
  description = "Provision a private AES256 ECR repository for container artifacts."
  type        = bool
  default     = true
}

variable "app_ingress_cidr" {
  description = "Optional single public IPv4 /32 CIDR allowed to access EC2 Nginx HTTP (80). Null keeps all inbound ports closed."
  type        = string
  default     = null

  validation {
    condition = var.app_ingress_cidr == null || (
      can(cidrhost(var.app_ingress_cidr, 0)) &&
      endswith(var.app_ingress_cidr, "/32") &&
      !can(regex("^(0\\.|10\\.|127\\.|169\\.254\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|192\\.168\\.|100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.|22[4-9]\\.|23[0-9]\\.|24[0-9]\\.|25[0-5]\\.)", var.app_ingress_cidr))
    )
    error_message = "app_ingress_cidr must be null or a single public unicast IPv4 /32 CIDR."
  }
}

variable "enable_cloudwatch_logs" {
  description = "Opt-in Terraform-managed CloudWatch log group for allowlisted sanitized DeployForge lifecycle events."
  type        = bool
  default     = false
}

variable "cloudwatch_log_retention_days" {
  description = "Explicit CloudWatch log group retention in days (only supported AWS retention values)."
  type        = number
  default     = 7

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30], var.cloudwatch_log_retention_days)
    error_message = "cloudwatch_log_retention_days must be one of 1, 3, 5, 7, 14, or 30."
  }
}
