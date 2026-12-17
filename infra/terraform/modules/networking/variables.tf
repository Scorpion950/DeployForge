variable "stack_short_id" {
  description = "Immutable 8-16 hex identifier derived from stack UUID."
  type        = string

  validation {
    condition     = can(regex("^[a-f0-9]{8,16}$", var.stack_short_id))
    error_message = "stack_short_id must be 8-16 lowercase hex characters."
  }
}

variable "vpc_cidr" {
  description = "Private IPv4 CIDR block for the project VPC."
  type        = string

  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && can(regex("^(10\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|192\\.168\\.).*/(1[6-9]|2[0-4])$", var.vpc_cidr))
    error_message = "vpc_cidr must be a private RFC1918 IPv4 CIDR between /16 and /24."
  }
}

variable "public_subnet_cidr" {
  description = "Public subnet IPv4 CIDR inside vpc_cidr."
  type        = string

  validation {
    condition     = can(cidrhost(var.public_subnet_cidr, 0)) && can(regex("/(2[0-8])$", var.public_subnet_cidr))
    error_message = "public_subnet_cidr must be a valid IPv4 CIDR between /20 and /28."
  }
}

variable "availability_zone" {
  description = "Verified AWS availability zone for the subnet."
  type        = string

  validation {
    condition     = can(regex("^ap-south-1[a-z]$", var.availability_zone))
    error_message = "availability_zone must be a valid ap-south-1 Availability Zone (e.g. ap-south-1a)."
  }
}

variable "assign_public_ip" {
  description = "Assign a public IPv4 endpoint for outbound SSM connectivity without NAT gateways."
  type        = bool
  default     = true
}

variable "app_ingress_cidr" {
  description = "Optional single public IPv4 /32 CIDR permitted to reach EC2 Nginx HTTP (port 80). Null keeps all inbound ports closed."
  type        = string
  default     = null

  validation {
    condition = var.app_ingress_cidr == null || (
      can(cidrhost(var.app_ingress_cidr, 0)) &&
      endswith(var.app_ingress_cidr, "/32") &&
      !can(regex("^(0\\.|10\\.|127\\.|169\\.254\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|192\\.168\\.|100\\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\\.|22[4-9]\\.|23[0-9]\\.|24[0-9]\\.|25[0-5]\\.)", var.app_ingress_cidr))
    )
    error_message = "app_ingress_cidr must be null or a single public unicast IPv4 /32 CIDR (never 0.0.0.0/0 or private/link-local ranges)."
  }
}

variable "common_tags" {
  description = "Non-PII ownership tags applied to supported resources."
  type        = map(string)
  default     = {}
}
