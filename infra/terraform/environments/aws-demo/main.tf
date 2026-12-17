locals {
  stack_short_id = substr(replace(var.stack_id, "-", ""), 0, 12)

  common_tags = {
    Product   = "DeployForge"
    Env       = var.environment_name
    ProjectId = var.project_id
    StackId   = var.stack_id
    ManagedBy = "deployforge-infra-worker"
  }

  vpc_network_prefix    = split("/", var.vpc_cidr)[0]
  vpc_prefix_bits       = tonumber(split("/", var.vpc_cidr)[1])
  subnet_network_addr   = split("/", var.public_subnet_cidr)[0]
  subnet_prefix_bits    = tonumber(split("/", var.public_subnet_cidr)[1])
  subnet_within_vpc_net = can(cidrnetmask(var.vpc_cidr)) && local.subnet_prefix_bits > local.vpc_prefix_bits && startswith(local.subnet_network_addr, join(".", slice(split(".", local.vpc_network_prefix), 0, floor(local.vpc_prefix_bits / 8))))
}

check "network_and_ami_invariants" {
  assert {
    condition     = local.subnet_within_vpc_net
    error_message = "public_subnet_cidr must be nested cleanly inside vpc_cidr with a longer prefix."
  }

  assert {
    condition     = data.aws_caller_identity.current.account_id == var.expected_account_id
    error_message = "Authenticated AWS account ID does not match expected_account_id."
  }

  assert {
    condition     = data.aws_ami.pinned.architecture == "x86_64" && data.aws_ami.pinned.root_device_type == "ebs"
    error_message = "Pinned AMI must use x86_64 architecture and EBS root storage."
  }
}

module "networking" {
  source = "../../modules/networking"

  stack_short_id     = local.stack_short_id
  vpc_cidr           = var.vpc_cidr
  public_subnet_cidr = var.public_subnet_cidr
  availability_zone  = data.aws_availability_zone.selected.name
  assign_public_ip   = var.assign_public_ip
  app_ingress_cidr   = var.app_ingress_cidr
  common_tags        = local.common_tags
}

module "ecr" {
  count  = var.enable_ecr ? 1 : 0
  source = "../../modules/ecr"

  repository_name = "deployforge-demo-${local.stack_short_id}"
  common_tags     = local.common_tags
}

resource "aws_cloudwatch_log_group" "runtime" {
  count             = var.enable_cloudwatch_logs ? 1 : 0
  name              = "/deployforge/demo/${local.stack_short_id}/events"
  retention_in_days = var.cloudwatch_log_retention_days
  skip_destroy      = false
  tags              = local.common_tags
}

module "identity" {
  source = "../../modules/identity"

  stack_short_id           = local.stack_short_id
  instance_profile_name    = var.instance_profile_name
  create_instance_profile  = var.create_instance_profile
  ecr_repository_arn       = var.enable_ecr ? module.ecr[0].repository_arn : ""
  cloudwatch_log_group_arn = var.enable_cloudwatch_logs ? aws_cloudwatch_log_group.runtime[0].arn : ""
  project_id               = var.project_id
  aws_region               = var.aws_region
  account_id               = var.expected_account_id
  common_tags              = local.common_tags
}

module "compute" {
  source = "../../modules/compute"

  stack_short_id                    = local.stack_short_id
  ami_id                            = data.aws_ami.pinned.id
  instance_type                     = var.instance_type
  subnet_id                         = module.networking.public_subnet_id
  security_group_id                 = module.networking.security_group_id
  instance_profile_name             = module.identity.instance_profile_name
  assign_public_ip                  = var.assign_public_ip
  root_volume_size_gb               = var.root_volume_size_gb
  root_volume_delete_on_termination = var.root_volume_delete_on_termination
  ecr_repository_name               = var.enable_ecr ? module.ecr[0].repository_name : ""
  common_tags                       = local.common_tags
}
