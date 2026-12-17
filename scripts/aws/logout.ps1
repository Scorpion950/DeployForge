[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$repoRoot = (Get-Location).Path
$sessionDir = Join-Path $repoRoot '.local-secrets\aws-session'

if (-not (Test-Path $sessionDir)) {
  Write-Host "No scoped AWS session directory exists at .local-secrets/aws-session."
  exit 0
}

$targets = @('sso', 'login', 'cli', 'credentials')
foreach ($name in $targets) {
  $p = Join-Path $sessionDir $name
  if (Test-Path $p) {
    Remove-Item -Recurse -Force $p
  }
}

Write-Host "Cleared cached short-lived credentials and login tokens from .local-secrets/aws-session."
Write-Host "Profile definitions in .local-secrets/aws-session/config (non-secret) were preserved."
