provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project   = "DeployForge"
      ManagedBy = "Terraform"
    }
  }
}

# Discover available Availability Zones in the configured region
data "aws_availability_zones" "available" {
  state = "available"
}

# Look up the latest Amazon Linux 2023 x86_64 AMI in the selected region
data "aws_ami" "al2023" {
  most_recent = true
  owners      = ["amazon"]

  filter {
    name   = "name"
    values = ["al2023-ami-2023*-x86_64"]
  }

  filter {
    name   = "architecture"
    values = ["x86_64"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }

  filter {
    name   = "root-device-type"
    values = ["ebs"]
  }
}

# Virtual Private Cloud (VPC) for DeployForge
resource "aws_vpc" "main" {
  cidr_block           = "10.0.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = "DeployForge-vpc"
  }
}

# Public subnet for internet-facing resources
resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.0.1.0/24"
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = true

  tags = {
    Name = "DeployForge-public-subnet"
  }
}

# Internet Gateway to connect the VPC to the internet
resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "DeployForge-igw"
  }
}

# Route table directing internet-bound traffic through the Internet Gateway
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = {
    Name = "DeployForge-public-rt"
  }
}

# Associate the public subnet with the public route table
resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

# Security group allowing only inbound HTTP (port 80); SSH and RDP are not allowed
resource "aws_security_group" "web" {
  name        = "DeployForge-web-sg"
  description = "Allow inbound HTTP traffic on port 80 for the DeployForge web server"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "Allow HTTP traffic from configured CIDR"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = [var.allowed_http_cidr]
  }

  ingress {
    description = "Jenkins UI from my computer"
    from_port   = 8080
    to_port     = 8080
    protocol    = "tcp"
    cidr_blocks = ["103.197.75.135/32"]
  }

  egress {
    description = "Allow outbound traffic for package installation and updates"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "DeployForge-web-sg"
  }
}

# EC2 instance running Amazon Linux 2023 and Nginx
resource "aws_instance" "web" {
  ami                         = data.aws_ami.al2023.id
  instance_type               = "c7i-flex.large"
  subnet_id                   = aws_subnet.public.id
  vpc_security_group_ids      = [aws_security_group.web.id]
  iam_instance_profile        = "DeployForgeEC2Role"
  associate_public_ip_address = true
  user_data_replace_on_change = true

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  user_data = <<-EOF
              #!/bin/bash
              set -euxo pipefail
              dnf install -y nginx
              systemctl enable --now nginx
              if ! rpm -q amazon-ssm-agent >/dev/null 2>&1; then
                dnf install -y amazon-ssm-agent
              fi
              systemctl enable amazon-ssm-agent
              systemctl restart amazon-ssm-agent
              EOF

  tags = {
    Name = "DeployForge-web-server"
  }
}
