[CmdletBinding()]
param(
  [string]$ProfileName = 'df-operator',
  [string]$Region = 'ap-south-1',
  [switch]$UseSso
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Get-Location).Path
$sessionDir = Join-Path $repoRoot '.local-secrets\aws-session'
$configFile = Join-Path $sessionDir 'config'
$credsFile = Join-Path $sessionDir 'credentials'

if (-not (Test-Path (Join-Path $repoRoot 'compose.dev.yaml'))) {
  Write-Error "Run scripts/aws/login.ps1 from the DeployForge repository root."
  exit 1
}

New-Item -ItemType Directory -Force -Path $sessionDir | Out-Null

if (-not (Test-Path $configFile)) {
  $initialConfig = @"
[profile $ProfileName]
region = $Region
output = json
"@
  Set-Content -Path $configFile -Value $initialConfig -Encoding Ascii
}

# Scope AWS CLI strictly to .local-secrets/aws-session (never host ~/.aws)
$env:AWS_CONFIG_FILE = $configFile
$env:AWS_SHARED_CREDENTIALS_FILE = $credsFile
$env:AWS_EC2_METADATA_DISABLED = 'true'
$env:AWS_SDK_LOAD_CONFIG = '1'

$hostAws = Get-Command aws -ErrorAction SilentlyContinue
if ($hostAws) {
  Write-Host "Using host AWS CLI at $($hostAws.Source)..."
  if ($UseSso) {
    aws sso login --profile $ProfileName
  } else {
    Write-Host "Starting browser-backed Console login (aws login --remote) into scoped .local-secrets/aws-session..."
    aws login --remote --profile $ProfileName
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Error "AWS CLI sign-in did not complete."
    exit $LASTEXITCODE
  }
  Write-Host "Verifying caller identity dynamically:"
  aws sts get-caller-identity --profile $ProfileName --output json
} else {
  Write-Host "Host 'aws' CLI is not installed on Windows PATH. Using official amazon/aws-cli container scoped strictly to .local-secrets/aws-session..."
  $mountPath = (Resolve-Path $sessionDir).Path
  $subcmd = if ($UseSso) {
    "sso login --profile $ProfileName"
  } else {
    "login --remote --profile $ProfileName"
  }
  docker run --rm -it `
    -v "${mountPath}:/aws-session" `
    -e "AWS_CONFIG_FILE=/aws-session/config" `
    -e "AWS_SHARED_CREDENTIALS_FILE=/aws-session/credentials" `
    -e "AWS_EC2_METADATA_DISABLED=true" `
    -e "HOME=/aws-session" `
    amazon/aws-cli:latest $subcmd.Split(' ')
  if ($LASTEXITCODE -ne 0) {
    Write-Error "Containerized AWS CLI sign-in did not complete (requires AWS CLI >= 2.32.0 for aws login --remote)."
    exit $LASTEXITCODE
  }
}

Write-Host ""
Write-Host "Scoped session stored in .local-secrets/aws-session (excluded from Git)."
Write-Host "Ensure INFRA_AWS_PLAN_PROFILE and INFRA_AWS_APPLY_PROFILE in .env.dev match your configured profile (e.g. $ProfileName)."
