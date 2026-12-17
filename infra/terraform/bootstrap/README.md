# DeployForge S3 State Backend Bootstrap (Manual Operator Step)

This root creates **only** the private, versioned, encrypted S3 bucket used by DeployForge's remote Terraform S3 backend (`use_lockfile = true`, `encrypt = true`, Public Access Block enabled, TLS-only bucket policy).

> **Important:**
> - **Never** commit `terraform.tfstate`, `.terraform/`, or `*.tfvars` files created here. Keep bootstrap local state in `.local-secrets/infra/bootstrap.tfstate`.
> - If you already have a qualifying private S3 state bucket in `ap-south-1`, skip creating a new bucket and configure `INFRA_STATE_BUCKET` in `.env.dev`.
> - DeployForge's application destroy workflow **cannot** delete this bucket (`lifecycle.prevent_destroy = true`).

## Usage (Reviewed Operator Step)

```powershell
Set-Location infra\terraform\bootstrap
terraform init -lockfile=readonly
terraform plan -var="expected_account_id=<YOUR_12_DIGIT_ACCOUNT_ID>" -var="state_bucket_name=<YOUR_UNIQUE_BUCKET>"
# Inspect the plan carefully before applying manually:
terraform apply -state=..\..\..\.local-secrets\infra\bootstrap.tfstate -var="expected_account_id=<YOUR_12_DIGIT_ACCOUNT_ID>" -var="state_bucket_name=<YOUR_UNIQUE_BUCKET>"
```
