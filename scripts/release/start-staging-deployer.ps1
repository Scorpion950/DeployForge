[CmdletBinding()]
param(
  [int]$Port = 4030
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$tokenFile = Join-Path $repoRoot '.local-secrets\jenkins\staging_deployer_token'

if (-not (Test-Path -LiteralPath $tokenFile -PathType Leaf)) {
  Write-Error "Missing staging deployer token at $tokenFile. Run scripts/setup/dev.ps1 first to initialize missing secrets without altering existing ones."
  exit 1
}

$env:STAGING_DEPLOYER_PORT = [string]$Port
$env:DEPLOYFORGE_REPO_ROOT = $repoRoot
$env:STAGING_DEPLOYER_TOKEN_FILE = $tokenFile
$env:STAGING_REGISTRY_PULL_HOST = '127.0.0.1:5050'
$env:STAGING_GATEWAY_URL = 'http://127.0.0.1:9081'
$env:INFRA_AWS_ENABLED = 'false'
$env:AWS_RUNTIME_ENABLED = 'false'

Write-Host "Starting restricted DeployForge staging deployer on http://127.0.0.1:$Port (target=deployforge-platform-staging)..."
node (Join-Path $repoRoot 'staging-deployer\server.mjs')
