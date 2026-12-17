variable "stack_short_id" {
  description = "Immutable 8-16 hex identifier derived from stack UUID."
  type        = string

  validation {
    condition     = can(regex("^[a-f0-9]{8,16}$", var.stack_short_id))
    error_message = "stack_short_id must be 8-16 lowercase hex characters."
  }
}

variable "ami_id" {
  description = "Pinned Amazon Linux 2023 x86_64 AMI ID."
  type        = string

  validation {
    condition     = can(regex("^ami-[0-9a-f]{8,17}$", var.ami_id))
    error_message = "ami_id must be a valid immutable AWS AMI identifier."
  }
}

variable "instance_type" {
  description = "Approved EC2 instance type for the single-node demo runtime."
  type        = string

  validation {
    condition     = contains(["t3.micro", "t3.small", "c7i-flex.large"], var.instance_type)
    error_message = "instance_type must be one of t3.micro, t3.small, or c7i-flex.large."
  }
}

variable "subnet_id" {
  description = "VPC subnet ID where the EC2 instance is placed."
  type        = string
}

variable "security_group_id" {
  description = "Security group ID attached to the EC2 network interface."
  type        = string
}

variable "instance_profile_name" {
  description = "IAM instance profile name attached at instance launch."
  type        = string
}

variable "assign_public_ip" {
  description = "Assign a public IPv4 endpoint for outbound SSM connectivity without NAT."
  type        = bool
  default     = true
}

variable "root_volume_size_gb" {
  description = "Encrypted gp3 root volume capacity in GiB."
  type        = number
  default     = 30

  validation {
    condition     = var.root_volume_size_gb >= 30 && var.root_volume_size_gb <= 80 && floor(var.root_volume_size_gb) == var.root_volume_size_gb
    error_message = "root_volume_size_gb must be an integer between 30 and 80 GiB (Amazon Linux 2023 minimum 30 GiB)."
  }
}

variable "root_volume_delete_on_termination" {
  description = "Explicit deletion policy for the encrypted root EBS volume on instance termination."
  type        = bool
  default     = true
}

variable "ecr_repository_name" {
  description = "Managed private ECR repository name allowed in the SSM Command document."
  type        = string
  default     = ""
}

variable "common_tags" {
  description = "Non-PII ownership tags applied to instance and EBS volume."
  type        = map(string)
  default     = {}
}
