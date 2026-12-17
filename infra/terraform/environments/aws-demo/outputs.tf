output "account_id" {
  value = data.aws_caller_identity.current.account_id
}

output "region" {
  value = var.aws_region
}

output "stack_short_id" {
  value = local.stack_short_id
}

output "vpc_id" {
  value = module.networking.vpc_id
}

output "public_subnet_id" {
  value = module.networking.public_subnet_id
}

output "availability_zone" {
  value = module.networking.availability_zone
}

output "internet_gateway_id" {
  value = module.networking.internet_gateway_id
}

output "route_table_id" {
  value = module.networking.route_table_id
}

output "security_group_id" {
  value = module.networking.security_group_id
}

output "instance_id" {
  value = module.compute.instance_id
}

output "instance_arn" {
  value = module.compute.instance_arn
}

output "instance_type" {
  value = module.compute.instance_type
}

output "ami_id" {
  value = module.compute.ami_id
}

output "root_volume_id" {
  value = module.compute.root_volume_id
}

output "instance_private_ip" {
  value = module.compute.private_ip
}

output "instance_public_ip" {
  value = module.compute.public_ip
}

output "instance_profile_name" {
  value = module.identity.instance_profile_name
}

output "instance_profile_arn" {
  value = module.identity.instance_profile_arn
}

output "ecr_repository_name" {
  value = var.enable_ecr ? module.ecr[0].repository_name : null
}

output "ecr_repository_arn" {
  value = var.enable_ecr ? module.ecr[0].repository_arn : null
}

output "cloudwatch_log_group_name" {
  value = var.enable_cloudwatch_logs ? aws_cloudwatch_log_group.runtime[0].name : null
}

output "cloudwatch_log_retention_days" {
  value = var.enable_cloudwatch_logs ? aws_cloudwatch_log_group.runtime[0].retention_in_days : null
}

output "ecr_repository_url" {
  value = var.enable_ecr ? module.ecr[0].repository_url : null
}

output "ssm_document_name" {
  value = module.compute.ssm_document_name
}

output "app_ingress_cidr" {
  value = module.networking.app_ingress_cidr
}
