# Reuse an explicitly approved, pre-bootstrapped EC2 instance profile by default so
# provisioning environments never requires IAM write permissions.
data "aws_iam_instance_profile" "existing" {
  count = var.create_instance_profile ? 0 : 1
  name  = var.instance_profile_name
}

data "aws_iam_policy_document" "ec2_assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "managed" {
  count              = var.create_instance_profile ? 1 : 0
  name               = "df-demo-${var.stack_short_id}-ec2-role"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume_role.json
  tags               = var.common_tags
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  count      = var.create_instance_profile ? 1 : 0
  role       = aws_iam_role.managed[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "ecr_pull" {
  count = var.create_instance_profile && var.ecr_repository_arn != "" ? 1 : 0
  name  = "df-demo-${var.stack_short_id}-ecr-pull"
  role  = aws_iam_role.managed[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "EcrAuthToken"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "EcrReadSingleRepo"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchGetImage",
        ]
        Resource = [var.ecr_repository_arn]
      },
    ]
  })
}

resource "aws_iam_role_policy" "ssm_params_read" {
  count = var.create_instance_profile && var.project_id != "" && var.account_id != "" ? 1 : 0
  name  = "df-demo-${var.stack_short_id}-ssm-params-read"
  role  = aws_iam_role.managed[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadProjectReleaseParametersOnly"
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
        ]
        Resource = [
          "arn:aws:ssm:${var.aws_region}:${var.account_id}:parameter/deployforge/projects/${var.project_id}/*",
        ]
      },
    ]
  })
}

resource "aws_iam_role_policy" "cloudwatch_logs_write" {
  count = var.create_instance_profile && var.cloudwatch_log_group_arn != "" ? 1 : 0
  name  = "df-demo-${var.stack_short_id}-cw-logs-write"
  role  = aws_iam_role.managed[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "WriteApprovedLogGroupStreamsOnly"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ]
        Resource = [
          "${var.cloudwatch_log_group_arn}:*",
        ]
      },
    ]
  })
}

resource "aws_iam_instance_profile" "managed" {
  count = var.create_instance_profile ? 1 : 0
  name  = "df-demo-${var.stack_short_id}-ec2-profile"
  role  = aws_iam_role.managed[0].name
  tags  = var.common_tags
}
