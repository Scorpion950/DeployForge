locals {
  effective_ecr_repo_name = var.ecr_repository_name != "" ? var.ecr_repository_name : "deployforge-demo-${var.stack_short_id}"
  bootstrap_user_data = templatefile("${path.module}/bootstrap.sh.tftpl", {
    helper_script_b64 = base64encode(file("${path.module}/../../../host-runtime/df-runtime-helper.sh"))
  })
}

resource "aws_instance" "host" {
  ami                         = var.ami_id
  instance_type               = var.instance_type
  subnet_id                   = var.subnet_id
  vpc_security_group_ids      = [var.security_group_id]
  iam_instance_profile        = var.instance_profile_name
  associate_public_ip_address = var.assign_public_ip
  user_data_base64            = base64encode(local.bootstrap_user_data)
  user_data_replace_on_change = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_size_gb
    encrypted             = true
    delete_on_termination = var.root_volume_delete_on_termination
  }

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-ec2"
  })

  volume_tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-root-ebs"
  })
}

# Dedicated audited SSM Command document (ENV_VAR parameter passing; fixed action enum; zero raw shell API)
resource "aws_ssm_document" "runtime" {
  name            = "df-demo-${var.stack_short_id}-app-runtime"
  document_type   = "Command"
  document_format = "JSON"

  content = jsonencode({
    schemaVersion = "2.2"
    description   = "DeployForge audited application runtime command document (ENV_VAR literal parameters only)"
    parameters = {
      Action = {
        type              = "String"
        description       = "Fixed runtime action"
        interpolationType = "ENV_VAR"
        allowedValues     = ["bootstrap_check", "deploy", "start", "stop", "restart", "remove", "status", "logs"]
      }
      OperationId = {
        type              = "String"
        description       = "Server-generated runtime operation UUID or none"
        default           = "none"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^(none|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$"
      }
      ProjectId = {
        type              = "String"
        description       = "Server-generated DeployForge project UUID"
        default           = "00000000-0000-0000-0000-000000000000"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
      }
      Generation = {
        type              = "String"
        description       = "Monotonic runtime generation number"
        default           = "0"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^[0-9]{1,8}$"
      }
      ImageRef = {
        type              = "String"
        description       = "Immutable private ECR image reference by sha256 digest"
        default           = "none"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^(none|[0-9]{12}\\.dkr\\.ecr\\.ap-south-1\\.amazonaws\\.com/${local.effective_ecr_repo_name}@sha256:[0-9a-f]{64})$"
      }
      InternalPort = {
        type              = "String"
        description       = "Container listening port"
        default           = "8080"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^[1-9][0-9]{0,4}$"
      }
      HealthPath = {
        type              = "String"
        description       = "Validated HTTP health-check path"
        default           = "/"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^/[A-Za-z0-9._~/?=&%-]{0,200}$"
      }
      ReleaseMarker = {
        type              = "String"
        description       = "Gateway-controlled release marker header value"
        default           = "none"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^(none|df-rel-[a-z0-9-]{4,64})$"
      }
      EnvParamPath = {
        type              = "String"
        description       = "Scoped SSM Parameter Store path for just-in-time runtime env variables"
        default           = "none"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^(none|/deployforge/projects/[0-9a-f-]{36}/releases/[0-9a-f-]{36}/env)$"
      }
      AppFramework = {
        type              = "String"
        description       = "Validated DeployForge application framework"
        default           = "NODE_SERVICE"
        interpolationType = "ENV_VAR"
        allowedValues     = ["REACT_VITE", "NODE_SERVICE", "DOCKERFILE"]
      }
      LogTail = {
        type              = "String"
        description       = "Bounded container log tail lines"
        default           = "120"
        interpolationType = "ENV_VAR"
        allowedPattern    = "^[1-9][0-9]{0,3}$"
      }
    }
    mainSteps = [
      {
        action = "aws:runShellScript"
        name   = "runDeployForgeHelper"
        inputs = {
          timeoutSeconds = "300"
          runCommand = [
            "exec /usr/local/libexec/deployforge/df-runtime-helper"
          ]
        }
      }
    ]
  })

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-app-runtime"
  })
}
