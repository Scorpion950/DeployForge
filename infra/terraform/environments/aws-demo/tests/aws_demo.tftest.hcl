mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "111122223333"
      arn        = "arn:aws:iam::111122223333:role/ExampleTerraformRole"
      user_id    = "AROAEXAMPLETERRAFORM"
    }
  }

  mock_data "aws_availability_zone" {
    defaults = {
      name = "ap-south-1a"
    }
  }

  mock_data "aws_ami" {
    defaults = {
      id               = "ami-0123456789abcdef0"
      architecture     = "x86_64"
      root_device_type = "ebs"
      image_id         = "ami-0123456789abcdef0"
    }
  }

  mock_data "aws_iam_instance_profile" {
    defaults = {
      name = "DeployForgeEC2Role"
      arn  = "arn:aws:iam::111122223333:instance-profile/DeployForgeEC2Role"
    }
  }
}

variables {
  aws_region                        = "ap-south-1"
  expected_account_id               = "111122223333"
  environment_name                  = "aws-demo"
  project_id                        = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  stack_id                          = "11111111-1111-4111-8111-111111111111"
  availability_zone                 = "ap-south-1a"
  vpc_cidr                          = "10.20.0.0/16"
  public_subnet_cidr                = "10.20.1.0/24"
  instance_type                     = "t3.micro"
  ami_id                            = "ami-0123456789abcdef0"
  root_volume_size_gb               = 30
  root_volume_delete_on_termination = true
  assign_public_ip                  = true
  instance_profile_name             = "DeployForgeEC2Role"
  create_instance_profile           = false
  enable_ecr                        = true
}

run "valid_aws_demo_plan" {
  command = plan

  assert {
    condition     = module.networking.vpc_cidr == "10.20.0.0/16"
    error_message = "Expected configured VPC CIDR."
  }

  assert {
    condition     = length(module.ecr) == 1 && module.ecr[0].repository_name == "deployforge-demo-111111111111"
    error_message = "Expected deterministic ECR repository name derived from stack_id."
  }

  assert {
    condition     = module.compute.instance_type == "t3.micro"
    error_message = "Expected configured instance type."
  }

  assert {
    condition     = module.compute.ssm_document_name == "df-demo-111111111111-app-runtime"
    error_message = "Expected deterministic per-stack SSM Command document name."
  }

  assert {
    condition     = length(module.networking) >= 0 && var.app_ingress_cidr == null
    error_message = "Expected closed ingress by default."
  }
}

run "valid_aws_demo_mock_apply" {
  command = apply

  override_resource {
    target = module.networking.aws_vpc.this
    values = {
      id = "vpc-0123456789abcdef0"
    }
  }

  override_resource {
    target = module.networking.aws_subnet.public
    values = {
      id                = "subnet-0123456789abcdef0"
      availability_zone = "ap-south-1a"
    }
  }

  override_resource {
    target = module.networking.aws_internet_gateway.this
    values = {
      id = "igw-0123456789abcdef0"
    }
  }

  override_resource {
    target = module.networking.aws_route_table.public
    values = {
      id = "rtb-0123456789abcdef0"
    }
  }

  override_resource {
    target = module.networking.aws_security_group.instance
    values = {
      id = "sg-0123456789abcdef0"
    }
  }

  override_resource {
    target = module.compute.aws_instance.host
    values = {
      id         = "i-0123456789abcdef0"
      arn        = "arn:aws:ec2:ap-south-1:111122223333:instance/i-0123456789abcdef0"
      private_ip = "10.20.1.10"
      public_ip  = "198.51.100.10"
    }
  }

  override_resource {
    target = module.compute.aws_ssm_document.runtime
    values = {
      name = "df-demo-111111111111-app-runtime"
    }
  }

  override_resource {
    target = module.ecr[0].aws_ecr_repository.app
    values = {
      arn            = "arn:aws:ecr:ap-south-1:111122223333:repository/deployforge-demo-111111111111"
      repository_url = "111122223333.dkr.ecr.ap-south-1.amazonaws.com/deployforge-demo-111111111111"
    }
  }

  assert {
    condition     = output.vpc_id == "vpc-0123456789abcdef0"
    error_message = "Expected mocked VPC output."
  }

  assert {
    condition     = output.instance_id == "i-0123456789abcdef0"
    error_message = "Expected mocked EC2 output."
  }

  assert {
    condition     = output.ssm_document_name == "df-demo-111111111111-app-runtime"
    error_message = "Expected mocked SSM document output."
  }
}

run "valid_single_ip_ingress_plan" {
  command = plan

  variables {
    app_ingress_cidr = "203.0.113.25/32"
  }

  assert {
    condition     = module.networking.app_ingress_cidr == "203.0.113.25/32"
    error_message = "Expected single public /32 ingress CIDR."
  }
}

run "reject_wildcard_and_private_ingress_cidr" {
  command = plan

  variables {
    app_ingress_cidr = "0.0.0.0/0"
  }

  expect_failures = [
    var.app_ingress_cidr,
  ]
}

run "reject_unsupported_instance_type" {
  command = plan

  variables {
    instance_type = "m6i.4xlarge"
  }

  expect_failures = [
    var.instance_type,
  ]
}

run "reject_wrong_region_and_non_private_vpc" {
  command = plan

  variables {
    aws_region = "eu-west-1"
    vpc_cidr   = "8.8.0.0/16"
  }

  expect_failures = [
    var.aws_region,
    var.vpc_cidr,
  ]
}
