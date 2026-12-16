[CmdletBinding()]
param(
  [int]$TimeoutSeconds = 120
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
$pemPath = Join-Path $localSecretsDir 'github-app.pem'

if (-not (Test-Path $composeFile) -or -not (Test-Path $envExamplePath)) {
  Write-Error "Run scripts/setup/dev.ps1 from the DeployForge repository root."
  exit 1
}

Write-Host "Checking Docker Desktop availability..."
docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Error "Docker Desktop is not running or not reachable. Start Docker Desktop and rerun this script."
  exit 1
}

if (-not (Test-Path $localSecretsDir)) {
  New-Item -ItemType Directory -Force -Path $localSecretsDir | Out-Null
}

# Clean up an empty directory if Docker previously auto-created one for a missing PEM mount.
if ((Test-Path $pemPath -PathType Container) -and ((Get-ChildItem -Force $pemPath).Count -eq 0)) {
  Remove-Item -Force $pemPath
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

if (-not (Test-Path $envDevPath)) {
  Write-Host "Initializing .env.dev from .env.example with generated local secrets..."
  $pgPassword = New-RandomHex -ByteLength 20
  $sessionSecret = New-RandomHex -ByteLength 32
  $encryptionKey = New-RandomHex -ByteLength 32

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

  # Upgrade single-origin local APP_ORIGIN to allow both localhost:8081 and 127.0.0.1:8081.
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
      elseif ($key -eq 'POSTGRES_PASSWORD') {
        $appended += "POSTGRES_PASSWORD=$(New-RandomHex -ByteLength 20)"
      }
      else {
        $appended += $line
      }
    }
  }

  # Ensure APP_ENCRYPTION_KEY is populated if present as an empty placeholder.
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

  if ($changed) {
    $merged = ($normalizedLines + $appended) -join "`n"
    [System.IO.File]::WriteAllText($envDevPath, $merged + "`n", $utf8NoBom)
  }
}

Write-Host "Building and starting DeployForge dev stack (migrations run automatically)..."
docker compose --env-file .env.dev -f compose.dev.yaml up -d --build
if ($LASTEXITCODE -ne 0) {
  Write-Error "Failed to build or start compose.dev.yaml."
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
  docker compose --env-file .env.dev -f compose.dev.yaml ps
  docker compose --env-file .env.dev -f compose.dev.yaml logs --tail 50 api migrate
  Write-Error "DeployForge dev stack did not become ready within ${TimeoutSeconds}s."
  exit 1
}

Write-Host ""
Write-Host "DeployForge dev platform is ready:"
Write-Host "  App URLs:     http://localhost:8081 and http://127.0.0.1:8081"
Write-Host "  OpenAPI Docs: http://localhost:8081/api/v1/docs"
Write-Host "  Health Ready: http://127.0.0.1:8081/api/v1/health/ready"
if (-not (Test-Path $pemPath -PathType Leaf)) {
  Write-Host "  GitHub App:   Not configured yet (optional for Brick 1; see docs/github-setup.md)."
}
