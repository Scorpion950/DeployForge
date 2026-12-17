# DeployForge AWS Infrastructure Planning, Approval & Provisioning Runbook

DeployForge provides opt-in Terraform infrastructure workflows for **Mumbai (`ap-south-1`)** using isolated execution workers, an encrypted private S3 state backend (`use_lockfile = true`), and single-use operator approvals. **Local Mode (`INFRA_AWS_ENABLED=false` and `AWS_RUNTIME_ENABLED=false`, default) does not require AWS credentials and stays completely independent.**

> **Safety Notice:** Never commit `terraform.tfstate`, `*.tfplan`, `*.tfvars`, `.terraform/`, or `.local-secrets/` files to Git. Always use dynamic AWS discovery or safe placeholder values (`<ACCOUNT_ID>`, `<STATE_BUCKET>`) in shared documentation.

---

## 1. Architecture & Directory Layout

The legacy standalone fixture under root `terraform/` remains untouched and uses its own directory and state. The platform-managed Terraform workspace lives under `infra/terraform/`:

- [`infra/terraform/bootstrap/`](../infra/terraform/bootstrap/) — Optional standalone Terraform root to create an encrypted, versioned, Public-Access-Blocked S3 state bucket in `ap-south-1` with TLS transport enforcement.
- [`infra/terraform/modules/networking/`](../infra/terraform/modules/networking/) — Tagged VPC, verified-AZ public subnet, Internet Gateway, default route, and a security group with all inbound ports closed by default or an optional explicitly approved IPv4 `/32` HTTP (`80`) allowlist (`app_ingress_cidr`).
- [`infra/terraform/modules/identity/`](../infra/terraform/modules/identity/) — Attaches a reviewed pre-bootstrapped EC2 instance profile (default `DeployForgeEC2Role`) at instance launch, and scopes transient SSM Parameter Store (`/deployforge/projects/<projectId>/*`) read access for runtime variables.
- [`infra/terraform/modules/compute/`](../infra/terraform/modules/compute/) — Amazon Linux 2023 (`x86_64`) EC2 host bootstrapped with Docker, Nginx, IMDSv2 workload isolation (`DOCKER-USER` firewall), fixed `/usr/local/libexec/deployforge/df-runtime-helper`, `amazon-ssm-agent >= 3.3.2746.0`, zero SSH keys, and a dedicated versioned `aws_ssm_document` for `deploy`/`stop`/`start`/`restart`/`remove`/`status`/`logs`.
- [`infra/terraform/modules/ecr/`](../infra/terraform/modules/ecr/) — Private AES256 ECR repository with immutable tags, scan-on-push, conservative lifecycle rules, and `force_delete = false`.
- [`infra/terraform/environments/aws-demo/`](../infra/terraform/environments/aws-demo/) — Root configuration run by `@deployforge/infra-worker` inside isolated temporary directories with `-lockfile=readonly`, `-lock-timeout=60s`, and per-stack S3 state keys (`projects/<accountId>/<region>/aws-demo/<stackId>/terraform.tfstate`).

---

## 2. Optional Read-Only AWS Console & CloudShell Inventory Checklist

Run these read-only commands in **AWS CloudShell (`ap-south-1`)** or locally using a read-only CLI profile before planning new resources. Old EC2 or Jenkins instances do **not** need to be running for inventory.

```bash
# 1. Confirm current caller identity and active region (never use root)
aws sts get-caller-identity --output json
echo "Region: ${AWS_REGION:-ap-south-1}"

# If your console user must assume a Terraform role to inspect EC2/VPC:
# aws sts assume-role --role-arn "arn:aws:iam::<ACCOUNT_ID>:role/DeployForgeTerraform" --role-session-name df-inventory

# 2. List existing VPCs, Subnets, IGWs, Route Tables, Security Groups, EC2 Instances, SSM Nodes, S3 Buckets, ECR
aws ec2 describe-vpcs --region ap-south-1 --query 'Vpcs[].{VpcId:VpcId,Cidr:CidrBlock,Tags:Tags}'
aws ec2 describe-instances --region ap-south-1 --query 'Reservations[].Instances[].{Id:InstanceId,Type:InstanceType,State:State.Name,Vpc:VpcId,PublicIp:PublicIpAddress,Profile:IamInstanceProfile.Arn,Tags:Tags}'
aws ssm describe-instance-information --region ap-south-1 --query 'InstanceInformationList[].{Id:InstanceId,PingStatus:PingStatus,LastPing:LastPingDateTime}'
aws s3api list-buckets --query 'Buckets[].Name'
aws ecr describe-repositories --region ap-south-1 --query 'repositories[].{Name:repositoryName,Uri:repositoryUri}'
```

**Access denied troubleshooting (no Admin needed):**
- `ec2:Describe*` denied -> grant `ec2:DescribeVpcs`, `ec2:DescribeSubnets`, `ec2:DescribeInternetGateways`, `ec2:DescribeRouteTables`, `ec2:DescribeSecurityGroups`, `ec2:DescribeInstances`, `ec2:DescribeInstanceStatus`, `ec2:DescribeVolumes`, `ec2:DescribeImages`, `ec2:DescribeAvailabilityZones`, `ec2:DescribeInstanceTypeOfferings`.
- `ssm:DescribeInstanceInformation` denied -> attach read-only `ssm:DescribeInstanceInformation`.
- `servicequotas:GetServiceQuota` denied -> grant read-only `servicequotas:GetServiceQuota`.

**Separating Legacy vs DeployForge-Managed Stacks:**
- Legacy manual or root `terraform/` resources carry tags such as `Project = DeployForge` without `StackId` and use separate local/manual state. Leave them untouched.
- DeployForge-managed infrastructure resources carry `ManagedBy = deployforge-infra-worker`, `ProjectId`, and `StackId` under unique per-stack S3 keys. Do **not** run `terraform init` / `import` / `state mv` in legacy `terraform/`. If reuse of an older VPC/instance is ever desired, perform an independently reviewed state export + `import` plan outside DeployForge first.

### Direct AWS Console Links
- Billing Credits: <https://console.aws.amazon.com/billing/home#/credits>
- Billing Budgets: <https://console.aws.amazon.com/billing/home#/budgets>
- Service Quotas (`ap-south-1`): <https://ap-south-1.console.aws.amazon.com/servicequotas/home?region=ap-south-1>
- VPCs (`ap-south-1`): <https://ap-south-1.console.aws.amazon.com/vpc/home?region=ap-south-1>
- EC2 Instances (`ap-south-1`): <https://ap-south-1.console.aws.amazon.com/ec2/home?region=ap-south-1#Instances:>
- SSM Fleet Manager (`ap-south-1`): <https://ap-south-1.console.aws.amazon.com/systems-manager/fleet-manager/managed-nodes?region=ap-south-1>
- IAM Roles: <https://console.aws.amazon.com/iam/home#/roles>
- S3 Buckets: <https://s3.console.aws.amazon.com/s3/buckets>
- ECR Repositories (`ap-south-1`): <https://ap-south-1.console.aws.amazon.com/ecr/repositories?region=ap-south-1>

---

## 3. Cost Estimation, Tradeoffs & AWS Budget Setup

Do **not** assume Free Tier coverage or prior promotional credits. Confirm your active plan, credit expiry, VPC/IGW/EC2 quotas, and budget alerts in the links above before approving a live plan.

### Instance Options (`ap-south-1`, On-Demand Linux, retrieved `2026-12-16`)
| Instance Type | vCPU / RAM | Rate (`ap-south-1`) | Tradeoff |
| --- | --- | --- | --- |
| `t3.micro` *(recommended demo)* | 2 vCPU / 1 GiB | ~$0.0116 / hr (~$8.47 / 730h mo) | Lowest cost; tight 1 GiB memory headroom |
| `t3.small` | 2 vCPU / 2 GiB | ~$0.0232 / hr (~$16.94 / 730h mo) | Double RAM headroom for containers |
| `c7i-flex.large` | 2 vCPU / 4 GiB | ~$0.0850 / hr (~$62.05 / 730h mo) | Highest demo headroom (~7.3x `t3.micro` cost) |

### Additional Mumbai Baseline Meters (USD, excludes 18% GST & unknown variable egress)
- **Public IPv4 (while assigned to running EC2):** `$0.0050 / hr` (`$3.65 / 730h mo`) — needed for outbound SSM without NAT gateways (`~$32+/mo` avoided).
- **Encrypted `gp3` Root EBS (`30 GiB` min):** `$0.0912 / GB-mo` (`$2.74 / mo`) — **continues billing while EC2 is stopped** until destroyed.
- **Private ECR (when enabled, ~1 GiB example):** `$0.10 / GB-mo` — **continues billing** until deleted.
- **S3 Remote State + `.tflock` (`~10 MB`):** `$0.025 / GB-mo + requests` (`~$0.01/mo`) — **persists across compute destroy**.
- **Outbound Internet Transfer (egress) & custom CloudWatch Logs:** **Unknown at plan time** (`~$0.109/GB` beyond included tier) — explicitly flagged and requires operator acknowledgement (`calculator.aws`).

### AWS Budget Alert Guide (Zero-Cost Monthly Cost Budget)
1. Open [AWS Billing Budgets](https://console.aws.amazon.com/billing/home#/budgets) -> **Create budget** -> **Zero spend budget** or **Monthly cost budget** (e.g., `$5.00 USD`).
2. Set email notifications at `50%`, `80%`, and `100%` of actual and forecasted spend.
3. **Budget Alert Delay:** AWS Cost Explorer and Billing Budgets ingest usage records asynchronously (typically **8–24 hours delay** for initial metric spikes, occasionally longer around month boundaries). Always verify resource teardown directly in the EC2, EBS, VPC, and ECR consoles rather than waiting on a budget email.

---

## 4. Scoped Browser-Based Authentication & Least-Privilege IAM

DeployForge keeps `.local-secrets/aws-session/` completely isolated from host `~/.aws/` and mounts it **read-only** exclusively into the opt-in `infra-worker` container. Static long-lived IAM access keys and root credentials are forbidden.

1. **Authenticate via AWS CLI v2 (`>= 2.32.0`) `aws login --remote` or IAM Identity Center:**
   ```powershell
   Set-Location -LiteralPath 'E:\My Projects\DeployForge'
   powershell -ExecutionPolicy Bypass -File scripts/aws/login.ps1 -ProfileName df-operator
   ```
   Confirm `aws sts get-caller-identity` returns your intended operator identity in the expected account. Run `scripts/aws/logout.ps1` when finished.

2. **Bootstrap Private S3 State Bucket (Once per Account):**
   Either use an existing qualifying bucket or apply [`infra/terraform/bootstrap/`](../infra/terraform/bootstrap/) manually (state kept at `.local-secrets/infra/bootstrap.tfstate`, outside Git).

3. **Review Least-Privilege IAM Policies (`DeployForgeInfraPlan` / `DeployForgeInfraApply` / `DeployForgeEC2Role`):**
   - **S3 State + `.tflock` Policy:** `s3:ListBucket` (`s3:prefix = projects/*`), plus `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` scoped strictly to `<STATE_BUCKET>/projects/*.tfstate` and `<STATE_BUCKET>/projects/*.tfstate.tflock`.
   - **Plan Identity:** Read-only `ec2:Describe*`, `ssm:DescribeInstanceInformation`, `ecr:Describe*`, `iam:GetInstanceProfile` (for `DeployForgeEC2Role`), plus S3 lockfile/state access.
   - **Apply / Destroy Identity:** VPC/EC2/EBS/ECR create/tag/delete permissions scoped to region `ap-south-1` where supported, plus optional `logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `logs:DeleteLogGroup`, `logs:TagResource` if opting in to Terraform-managed CloudWatch Log Groups, and **strict `iam:PassRole`:**
     ```json
     {
       "Effect": "Allow",
       "Action": "iam:PassRole",
       "Resource": "arn:aws:iam::<ACCOUNT_ID>:role/DeployForgeEC2Role",
       "Condition": {
         "StringEquals": { "iam:PassedToService": "ec2.amazonaws.com" }
       }
     }
     ```
   - Never grant `iam:*` administration or `AdministratorAccess` to `infra-worker`.
- **Optional CloudWatch Observability (`aws-runtime-worker`):** Disabled by default (`CLOUDWATCH_METRICS_ENABLED=false`, `CLOUDWATCH_LOGS_ENABLED=false`). When explicitly opted in, grant the runtime profile `cloudwatch:GetMetricData` (plus `logs:CreateLogStream` and `logs:PutLogEvents` scoped strictly to `/deployforge/demo/*/events:*` when exporting redacted lifecycle events; never grant `logs:CreateLogGroup` to the log writer).

---

## 5. Opt-In Local Stack Startup & Safe Shutdown

Local Mode (`INFRA_AWS_ENABLED=false`) starts normally via `scripts/setup/dev.ps1` with **no** AWS credentials or `infra-worker` running.

To opt in to AWS planning & application deployment locally:
1. Set in `.env.dev` (do **not** commit):
   - `INFRA_AWS_ENABLED=true`
   - `INFRA_ALLOWED_ACCOUNT_ID=<YOUR_12_DIGIT_ACCOUNT_ID>`
   - `INFRA_STATE_BUCKET=<YOUR_STATE_BUCKET>`
   - `INFRA_AWS_PLAN_PROFILE=df-plan`
   - `INFRA_AWS_APPLY_PROFILE=df-apply` (keep distinct from plan and runtime profiles)
   - `INFRA_OPERATOR_EMAILS=<your-dev-login-email>` (or promote your user role to `ADMINISTRATOR` out-of-band in PostgreSQL; signup never grants admin automatically)
   - For application deployment to EC2/ECR: `AWS_RUNTIME_ENABLED=true`, `AWS_RUNTIME_PROFILE=df-runtime`, and `AWS_RUNTIME_ALLOWED_ACCOUNT_ID=<YOUR_12_DIGIT_ACCOUNT_ID>`
   - Active serving releases and rollback-eligible release digests remain protected in the ECR inventory until retired from the **Release history** view.
2. Start the isolated `aws-infra` and `aws-runtime` profiles and reload API/workers:
   ```powershell
   docker compose --profile aws-infra --profile aws-runtime --env-file .env.dev -f compose.dev.yaml up -d --build api worker infra-worker aws-runtime-worker
   ```
3. To stop `infra-worker` and `aws-runtime-worker` without touching Postgres, Redis, Jenkins, or Local runtimes:
   ```powershell
   docker compose --profile aws-infra --profile aws-runtime --env-file .env.dev -f compose.dev.yaml stop infra-worker aws-runtime-worker
   powershell -ExecutionPolicy Bypass -File scripts/aws/logout.ps1
   ```

---

## 6. Live Provisioning & Verification Checklist *(Requires Operator Authorization)*

Live provisioning against your AWS account remains **Pending** until you complete this sequence manually in the DeployForge UI:

1. **Setup & Identity Check:** Sign in via `scripts/aws/login.ps1`, start `--profile aws-infra`, verify `/api/v1/integrations/infra/status` shows `awsEnabled: true` and `canApprove: true`.
2. **Configuration & Cost Review:** On your project's **Infrastructure** tab, select instance type (`t3.micro` recommended), AZ (`ap-south-1a`), complete the three operator preflight confirmations, and save configuration.
3. **Non-Destructive Plan:** Click **Request Terraform plan**, inspect add/change/destroy counts, diffs, risk flags, and cost summary (`PENDING` state).
4. **Single-Use Approval:** Click **Approve plan** (binds operator identity, config version, plan SHA-256, and short expiry).
5. **Provision & Verify:** Click **Apply approved plan**, watch SSE timeline through `APPLYING -> VERIFYING -> READY`, and inspect verified VPC, subnet, IGW, 0-ingress SG, EC2, encrypted gp3 EBS, SSM `Online` status, and ECR repository.
6. **Console Verification:** Open the generated AWS Console links in the UI and confirm matching IDs and ownership tags in `ap-south-1`.
7. **Repeat No-Change Plan:** Request another plan without changing inputs; verify `hasChanges === false` (`NO_OP`).
8. **Controlled Drift Check:** Run **Check drift** (`-refresh-only`); optionally test tagging/modifying a non-critical tag in Console -> rerun **Check drift** -> verify `DRIFTED` status -> generate & inspect a reconciliation plan.
9. **Independent Teardown Review:** In **Danger area**, click **Prepare destroy plan** -> inspect scoped destroy diff -> **Approve plan** -> type `aws-demo` -> click **Authorize & destroy** -> verify `DESTROYED` status and confirm `EC2 / EBS / ECR` show `REMOVED` in the post-destroy residual inventory and AWS Console.
