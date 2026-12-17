output "instance_profile_name" {
  value = var.create_instance_profile ? aws_iam_instance_profile.managed[0].name : data.aws_iam_instance_profile.existing[0].name
}

output "instance_profile_arn" {
  value = var.create_instance_profile ? aws_iam_instance_profile.managed[0].arn : data.aws_iam_instance_profile.existing[0].arn
}

output "role_arn" {
  value = var.create_instance_profile ? aws_iam_role.managed[0].arn : null
}
