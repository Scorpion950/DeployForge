data "aws_caller_identity" "current" {}

data "aws_availability_zone" "selected" {
  name = var.availability_zone
}

data "aws_ami" "pinned" {
  owners = ["amazon"]

  filter {
    name   = "image-id"
    values = [var.ami_id]
  }
}
