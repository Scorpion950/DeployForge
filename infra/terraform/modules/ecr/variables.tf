variable "repository_name" {
  description = "Deterministic private ECR repository name scoped to project stack."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]+(?:[._/-][a-z0-9]+)*$", var.repository_name)) && length(var.repository_name) <= 128
    error_message = "repository_name must follow AWS ECR naming rules."
  }
}

variable "common_tags" {
  description = "Non-PII ownership tags."
  type        = map(string)
  default     = {}
}
