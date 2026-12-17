output "state_bucket_name" {
  description = "Name of the private encrypted S3 bucket storing DeployForge Terraform state."
  value       = aws_s3_bucket.tf_state.bucket
}

output "state_bucket_arn" {
  description = "ARN of the private Terraform state bucket."
  value       = aws_s3_bucket.tf_state.arn
}

output "state_bucket_region" {
  description = "Region of the Terraform state bucket."
  value       = var.aws_region
}

output "account_id" {
  description = "Verified AWS account ID that owns the state bucket."
  value       = data.aws_caller_identity.current.account_id
}

output "least_privilege_backend_iam_policy_json" {
  description = "Reviewable least-privilege IAM policy document permitting prefix state and .tflock operations."
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ListPrefixOnly"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = [aws_s3_bucket.tf_state.arn]
        Condition = {
          StringLike = {
            "s3:prefix" = ["${var.state_prefix}/*"]
          }
        }
      },
      {
        Sid    = "StateAndNativeLockObjects"
        Effect = "Allow"
        Action = [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
        ]
        Resource = [
          "${aws_s3_bucket.tf_state.arn}/${var.state_prefix}/*.tfstate",
          "${aws_s3_bucket.tf_state.arn}/${var.state_prefix}/*.tfstate.tflock",
        ]
      },
    ]
  })
}
