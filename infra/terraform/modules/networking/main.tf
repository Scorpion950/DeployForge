resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-vpc"
  })
}

resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.public_subnet_cidr
  availability_zone       = var.availability_zone
  map_public_ip_on_launch = var.assign_public_ip

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-public-subnet"
    Tier = "public-ssm-egress"
  })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-igw"
  })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-public-rt"
  })
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

# Keeps all inbound ports closed by default. Only an explicitly reviewed /32 IPv4 CIDR
# may open HTTP (80) to the host Nginx gateway; SSH, DB, and container ports stay closed.
resource "aws_security_group" "instance" {
  name        = "df-demo-${var.stack_short_id}-sg"
  description = "DeployForge least-privilege security group (closed by default or single approved /32 HTTP; HTTPS egress for SSM)"
  vpc_id      = aws_vpc.this.id

  dynamic "ingress" {
    for_each = var.app_ingress_cidr != null ? [var.app_ingress_cidr] : []
    content {
      description = "Approved operator/client IPv4 /32 HTTP access to host Nginx gateway"
      from_port   = 80
      to_port     = 80
      protocol    = "tcp"
      cidr_blocks = [ingress.value]
    }
  }

  egress {
    description = "Outbound HTTPS for AWS SSM agent, AL2023 package repositories, and ECR endpoints"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = merge(var.common_tags, {
    Name = "df-demo-${var.stack_short_id}-sg"
  })
}
