terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.95.0"
    }
  }

  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
