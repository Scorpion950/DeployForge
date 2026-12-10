variable "aws_region" {
  description = "AWS region where the DeployForge infrastructure will be created."
  type        = string
  default     = "ap-south-1"
}

variable "instance_type" {
  description = "EC2 instance type for the DeployForge web server."
  type        = string
  default     = "t3.micro"
}

variable "allowed_http_cidr" {
  description = "IPv4 CIDR block allowed to reach the web server on TCP port 80."
  type        = string
  default     = "0.0.0.0/0"

  validation {
    condition     = can(cidrhost(var.allowed_http_cidr, 0))
    error_message = "allowed_http_cidr must be a valid IPv4 CIDR block (for example, 0.0.0.0/0)."
  }
}
