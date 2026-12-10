# DeployForge Terraform Configuration

This folder contains a beginner-friendly Terraform configuration that provisions a basic AWS web-server environment for **DeployForge** in the `ap-south-1` (Mumbai) region.

## What This Configuration Creates

- **VPC** (`DeployForge-vpc`, `10.0.0.0/16`) with DNS support and hostnames enabled
- **Public Subnet** (`DeployForge-public-subnet`, `10.0.1.0/24`) with automatic public IPv4 assignment
- **Internet Gateway** (`DeployForge-igw`) attached to the VPC
- **Public Route Table** (`DeployForge-public-rt`) and subnet association routing `0.0.0.0/0` to the Internet Gateway
- **Security Group** (`DeployForge-web-sg`) allowing inbound HTTP on TCP port `80` from `var.allowed_http_cidr` (default `0.0.0.0/0`) and disallowing inbound SSH (`22`) and RDP (`3389`)
- **EC2 Instance** (`DeployForge-web-server`, default `t3.micro`) using the latest Amazon Linux 2023 AMI discovered via Terraform data sources and bootstrapped with `user_data` to install and start Nginx

## Files

- `versions.tf` — Terraform version requirement and `hashicorp/aws` provider version constraint
- `variables.tf` — Configurable input variables (`aws_region`, `instance_type`, `allowed_http_cidr`)
- `main.tf` — AWS provider, AMI/AZ data sources, networking resources, security group, and EC2 instance
- `outputs.tf` — Useful resource IDs, public IPv4 address, public DNS name, and HTTP URL
- `README.md` — Usage, verification, and cleanup instructions

## Prerequisites

1. [Terraform](https://developer.hashicorp.com/terraform/install) `>= 1.5.0`
2. [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) configured with valid credentials (for example via `aws configure`, AWS SSO, or environment variables—never commit credentials to the repository)

## Usage

Run these commands from inside the `terraform/` directory:

```bash
cd terraform
```

### 1. Initialize the working directory

Downloads the `hashicorp/aws` provider plugin:

```bash
terraform init
```

### 2. Format and validate the configuration

```bash
terraform fmt -check
terraform validate
```

### 3. Preview the execution plan

Review every resource Terraform intends to create before making any changes in AWS:

```bash
terraform plan
```

To override defaults (for example, restricting HTTP access to your own IP CIDR):

```bash
terraform plan -var="allowed_http_cidr=203.0.113.10/32" -var="instance_type=t3.micro"
```

### 4. Apply the configuration

```bash
terraform apply
```

### 5. Verify Nginx connectivity

After `terraform apply` finishes, wait roughly 1–2 minutes for EC2 initialization and `user_data` to install and start Nginx, then visit the printed `web_url` in your browser or test with `curl`:

```bash
curl -I $(terraform output -raw web_url)
```

You should receive an `HTTP/1.1 200 OK` response serving the default Amazon Linux Nginx welcome page.

> **Note:** This stage verifies basic AWS networking and Nginx reachability. Connecting Nginx to the Node.js application in `../app/` and `../nginx/default.conf` is handled in a later deployment step.

### 6. Clean up resources

To avoid ongoing AWS charges when you are done testing, destroy all created resources:

```bash
terraform destroy
```
