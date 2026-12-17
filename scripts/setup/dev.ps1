[CmdletBinding()]
param(
  [int]$TimeoutSeconds = 240,
  [switch]$Build
)

$ErrorActionPreference = 'Stop'

function New-RandomHex {
  param([int]$ByteLength)
  $bytes = New-Object byte[] $ByteLength
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  }
  finally {
    $rng.Dispose()
  }
  return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}

$repoRoot = (Get-Location).Path
$composeFile = Join-Path $repoRoot 'compose.dev.yaml'
$envExamplePath = Join-Path $repoRoot '.env.example'
$envDevPath = Join-Path $repoRoot '.env.dev'
$localSecretsDir = Join-Path $repoRoot '.local-secrets'
$jenkinsSecretsDir = Join-Path $localSecretsDir 'jenkins'
$runtimeSecretsDir = Join-Path $localSecretsDir 'runtime'
$awsSessionSecretsDir = Join-Path $localSecretsDir 'aws-session'
$pemPath = Join-Path $localSecretsDir 'github-app.pem'

if (-not (Test-Path $composeFile) -or -not (Test-Path $envExamplePath)) {
  Write-Error "Run scripts/setup/dev.ps1 from the DeployForge repository root."
  exit 1
}

Write-Host "Checking Docker Desktop availability and drive space..."
docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Error "Docker Desktop is not running or not reachable. Start Docker Desktop and rerun this script."
  exit 1
}
Get-PSDrive -Name C,E -ErrorAction SilentlyContinue | Select-Object Name, @{N='FreeGB';E={[math]::Round($_.Free/1GB,2)}} | Format-Table -AutoSize

if (-not (Test-Path $localSecretsDir)) {
  New-Item -ItemType Directory -Force -Path $localSecretsDir | Out-Null
}
if (-not (Test-Path $jenkinsSecretsDir)) {
  New-Item -ItemType Directory -Force -Path $jenkinsSecretsDir | Out-Null
}
if (-not (Test-Path $runtimeSecretsDir)) {
  New-Item -ItemType Directory -Force -Path $runtimeSecretsDir | Out-Null
}
if (-not (Test-Path $awsSessionSecretsDir)) {
  New-Item -ItemType Directory -Force -Path $awsSessionSecretsDir | Out-Null
}

if ((Test-Path $pemPath -PathType Container) -and ((Get-ChildItem -Force $pemPath).Count -eq 0)) {
  Remove-Item -Force $pemPath
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

# Idempotently generate Jenkins, staging, and local runtime runner secret files if missing (never overwrite existing ones).
foreach ($secretName in @('admin_password', 'service_password', 'agent_connect_password', 'platform_agent_password', 'staging_deployer_token')) {
  $secretFile = Join-Path $jenkinsSecretsDir $secretName
  if (-not (Test-Path $secretFile -PathType Leaf)) {
    [System.IO.File]::WriteAllText($secretFile, (New-RandomHex -ByteLength 20), $utf8NoBom)
  }
}
$runnerTokenFile = Join-Path $runtimeSecretsDir 'runner_token'
if (-not (Test-Path $runnerTokenFile -PathType Leaf)) {
  [System.IO.File]::WriteAllText($runnerTokenFile, (New-RandomHex -ByteLength 32), $utf8NoBom)
}

$stagingRuntimeSecretsDir = Join-Path $localSecretsDir 'staging\runtime'
if (-not (Test-Path $stagingRuntimeSecretsDir)) {
  New-Item -ItemType Directory -Force -Path $stagingRuntimeSecretsDir | Out-Null
}
$stagingRunnerTokenFile = Join-Path $stagingRuntimeSecretsDir 'runner_token'
if (-not (Test-Path $stagingRunnerTokenFile -PathType Leaf)) {
  [System.IO.File]::WriteAllText($stagingRunnerTokenFile, (New-RandomHex -ByteLength 32), $utf8NoBom)
}

$envStagingExamplePath = Join-Path $repoRoot '.env.staging.example'
$envStagingPath = Join-Path $repoRoot '.env.staging'
if ((Test-Path $envStagingExamplePath -PathType Leaf) -and -not (Test-Path $envStagingPath -PathType Leaf)) {
  $stgPgPass = New-RandomHex -ByteLength 20
  $stgSessionSecret = New-RandomHex -ByteLength 32
  $stgEncKey = New-RandomHex -ByteLength 32
  $stgLines = [System.IO.File]::ReadAllLines($envStagingExamplePath, $utf8NoBom)
  $updatedStgLines = foreach ($line in $stgLines) {
    if ($line -match '^POSTGRES_PASSWORD=') { "POSTGRES_PASSWORD=$stgPgPass" }
    elseif ($line -match '^DATABASE_URL=') { "DATABASE_URL=postgresql://deployforge_staging:${stgPgPass}@postgres:5432/deployforge_staging?schema=public" }
    elseif ($line -match '^SESSION_SECRET=') { "SESSION_SECRET=$stgSessionSecret" }
    elseif ($line -match '^APP_ENCRYPTION_KEY=') { "APP_ENCRYPTION_KEY=$stgEncKey" }
    else { $line }
  }
  [System.IO.File]::WriteAllText($envStagingPath, (($updatedStgLines -join "`n") + "`n"), $utf8NoBom)
} elseif (Test-Path $envStagingPath -PathType Leaf) {
  $stgExisting = [System.IO.File]::ReadAllLines($envStagingPath, $utf8NoBom)
  $stgHas = @{}
  foreach ($line in $stgExisting) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { $stgHas[$Matches[1]] = $Matches[2] }
  }
  $stgMissing = @()
  if (-not $stgHas.ContainsKey('COOKIE_SECURE')) { $stgMissing += 'COOKIE_SECURE=false' }
  if (-not $stgHas.ContainsKey('SESSION_COOKIE_NAME')) { $stgMissing += 'SESSION_COOKIE_NAME=df_staging_session' }
  if (-not $stgHas.ContainsKey('CSRF_COOKIE_NAME')) { $stgMissing += 'CSRF_COOKIE_NAME=df_staging_csrf' }
  if ($stgMissing.Count -gt 0) {
    [System.IO.File]::WriteAllText($envStagingPath, (($stgExisting + $stgMissing -join "`n") + "`n"), $utf8NoBom)
  }
}

if (-not (Test-Path $envDevPath)) {
  Write-Host "Initializing .env.dev from .env.example with generated local secrets..."
  $pgPassword = New-RandomHex -ByteLength 20
  $sessionSecret = New-RandomHex -ByteLength 32
  $encryptionKey = New-RandomHex -ByteLength 32
  $webhookSecret = New-RandomHex -ByteLength 32

  $lines = [System.IO.File]::ReadAllLines($envExamplePath, $utf8NoBom)
  $updatedLines = foreach ($line in $lines) {
    if ($line -match '^POSTGRES_PASSWORD=') {
      "POSTGRES_PASSWORD=$pgPassword"
    }
    elseif ($line -match '^DATABASE_URL=') {
      "DATABASE_URL=postgresql://deployforge:${pgPassword}@postgres:5432/deployforge_dev?schema=public"
    }
    elseif ($line -match '^SESSION_SECRET=') {
      "SESSION_SECRET=$sessionSecret"
    }
    elseif ($line -match '^APP_ENCRYPTION_KEY=') {
      "APP_ENCRYPTION_KEY=$encryptionKey"
    }
    elseif ($line -match '^GITHUB_WEBHOOK_SECRET=') {
      "GITHUB_WEBHOOK_SECRET=$webhookSecret"
    }
    else {
      $line
    }
  }

  $content = ($updatedLines -join "`n") + "`n"
  [System.IO.File]::WriteAllText($envDevPath, $content, $utf8NoBom)
}
else {
  Write-Host "Preserving existing .env.dev configuration and secrets..."
  $existingLines = [System.IO.File]::ReadAllLines($envDevPath, $utf8NoBom)
  $changed = $false

  $normalizedLines = foreach ($line in $existingLines) {
    if ($line -eq 'APP_ORIGIN=http://127.0.0.1:8081' -or $line -eq 'APP_ORIGIN=http://localhost:8081') {
      $changed = $true
      'APP_ORIGIN=http://localhost:8081,http://127.0.0.1:8081'
    }
    else {
      $line
    }
  }

  $existingKeys = @{}
  foreach ($line in $normalizedLines) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
      $existingKeys[$Matches[1]] = $Matches[2]
    }
  }

  $exampleLines = [System.IO.File]::ReadAllLines($envExamplePath, $utf8NoBom)
  $appended = @()
  foreach ($line in $exampleLines) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=' -and -not $existingKeys.ContainsKey($Matches[1])) {
      $key = $Matches[1]
      $changed = $true
      if ($key -eq 'SESSION_SECRET') {
        $appended += "SESSION_SECRET=$(New-RandomHex -ByteLength 32)"
      }
      elseif ($key -eq 'APP_ENCRYPTION_KEY') {
        $appended += "APP_ENCRYPTION_KEY=$(New-RandomHex -ByteLength 32)"
      }
      elseif ($key -eq 'GITHUB_WEBHOOK_SECRET') {
        $appended += "GITHUB_WEBHOOK_SECRET=$(New-RandomHex -ByteLength 32)"
      }
      elseif ($key -eq 'POSTGRES_PASSWORD') {
        $appended += "POSTGRES_PASSWORD=$(New-RandomHex -ByteLength 20)"
      }
      else {
        $appended += $line
      }
    }
  }

  if ($existingKeys.ContainsKey('APP_ENCRYPTION_KEY') -and [string]::IsNullOrWhiteSpace($existingKeys['APP_ENCRYPTION_KEY'])) {
    $newEnc = New-RandomHex -ByteLength 32
    $normalizedLines = foreach ($line in $normalizedLines) {
      if ($line -match '^APP_ENCRYPTION_KEY=\s*$') {
        $changed = $true
        "APP_ENCRYPTION_KEY=$newEnc"
      }
      else {
        $line
      }
    }
  }

  if ($existingKeys.ContainsKey('GITHUB_WEBHOOK_SECRET') -and [string]::IsNullOrWhiteSpace($existingKeys['GITHUB_WEBHOOK_SECRET'])) {
    $newWebhookSecret = New-RandomHex -ByteLength 32
    $normalizedLines = foreach ($line in $normalizedLines) {
      if ($line -match '^GITHUB_WEBHOOK_SECRET=\s*$') {
        $changed = $true
        "GITHUB_WEBHOOK_SECRET=$newWebhookSecret"
      }
      else {
        $line
      }
    }
  }

  if ($changed) {
    $merged = ($normalizedLines + $appended) -join "`n"
    [System.IO.File]::WriteAllText($envDevPath, $merged + "`n", $utf8NoBom)
  }
}

docker compose --env-file .env.dev -f compose.dev.yaml config --quiet
if ($LASTEXITCODE -ne 0) {
  Write-Error "compose.dev.yaml validation failed."
  exit $LASTEXITCODE
}

if ($Build) {
  Write-Host "Serializing image builds and reconciling DeployForge dev stack..."
  docker compose --parallel 1 --env-file .env.dev -f compose.dev.yaml up -d --build
}
else {
  Write-Host "Starting and reconciling DeployForge dev stack (reusing cached images where available)..."
  docker compose --parallel 1 --env-file .env.dev -f compose.dev.yaml up -d
}
if ($LASTEXITCODE -ne 0) {
  Write-Error "Failed to start or reconcile compose.dev.yaml."
  exit $LASTEXITCODE
}

$readyUrl = 'http://127.0.0.1:8081/api/v1/health/ready'
$frontendUrl = 'http://127.0.0.1:8081/'
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$isReady = $false

Write-Host "Waiting for gateway and backend readiness at $readyUrl (timeout: ${TimeoutSeconds}s)..."
while ((Get-Date) -lt $deadline) {
  try {
    $readyResponse = Invoke-WebRequest -Uri $readyUrl -UseBasicParsing -TimeoutSec 3
    $frontendResponse = Invoke-WebRequest -Uri $frontendUrl -UseBasicParsing -TimeoutSec 3
    if ($readyResponse.StatusCode -eq 200 -and $frontendResponse.StatusCode -eq 200) {
      $json = $readyResponse.Content | ConvertFrom-Json
      if ($json.status -eq 'ready') {
        $isReady = $true
        break
      }
    }
  }
  catch {
    Start-Sleep -Seconds 2
    continue
  }
  Start-Sleep -Seconds 2
}

if (-not $isReady) {
  Write-Host "Timed out waiting for readiness. Current container status:"
  docker compose --env-file .env.dev -f compose.dev.yaml ps -a
  docker compose --env-file .env.dev -f compose.dev.yaml logs --tail 50 api worker migrate
  Write-Error "DeployForge dev stack did not become ready within ${TimeoutSeconds}s."
  exit 1
}

Write-Host ""
Write-Host "DeployForge dev platform is ready:"
Write-Host "  App URLs:     http://localhost:8081 and http://127.0.0.1:8081"
Write-Host "  Deployed Apps: http://<project-slug>-<id>.localhost:8083 (via app-gateway)"
Write-Host "  Jenkins UI:   http://localhost:8082 (admin user: df_admin; password stored in .local-secrets/jenkins/admin_password)"
Write-Host "  Registry:     http://127.0.0.1:5050"
Write-Host "  OpenAPI Docs: http://localhost:8081/api/v1/docs"
Write-Host "  Health Ready: http://127.0.0.1:8081/api/v1/health/ready"
if (-not (Test-Path $pemPath -PathType Leaf)) {
  Write-Host "  GitHub App:   Not configured yet (see README.md for local GitHub App setup)."
}
