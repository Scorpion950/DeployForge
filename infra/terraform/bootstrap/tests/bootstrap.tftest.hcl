mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "111122223333"
      arn        = "arn:aws:iam::111122223333:role/ExampleBootstrapRole"
      user_id    = "AROAEXAMPLEBOOTSTRAP"
    }
  }
}

run "valid_bootstrap_plan" {
  command = plan

  variables {
    aws_region          = "ap-south-1"
    expected_account_id = "111122223333"
    state_bucket_name   = "deployforge-tfstate-demo-bucket"
    state_prefix        = "projects"
  }

  assert {
    condition     = aws_s3_bucket_public_access_block.tf_state.block_public_acls == true
    error_message = "State bucket must block all public ACLs."
  }

  assert {
    condition     = aws_s3_bucket_public_access_block.tf_state.restrict_public_buckets == true
    error_message = "State bucket must restrict public buckets."
  }

  assert {
    condition     = aws_s3_bucket_versioning.tf_state.versioning_configuration[0].status == "Enabled"
    error_message = "State bucket versioning must be Enabled."
  }
}

run "reject_non_mumbai_region" {
  command = plan

  variables {
    aws_region          = "us-east-1"
    expected_account_id = "111122223333"
    state_bucket_name   = "deployforge-tfstate-demo-bucket"
  }

  expect_failures = [
    var.aws_region,
  ]
}
