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

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

if (-not (Test-Path $envDevPath)) {
  Write-Host "Initializing .env.dev from .env.example with generated local secrets..."
  $pgPassword = New-RandomHex -ByteLength 20
  $sessionSecret = New-RandomHex -ByteLength 32

  $lines = Get-Content -Path $envExamplePath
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
    else {
      $line
    }
  }

  $content = ($updatedLines -join "`n") + "`n"
  [System.IO.File]::WriteAllText($envDevPath, $content, $utf8NoBom)
}
else {
  Write-Host "Preserving existing .env.dev configuration and secrets..."
  $existingLines = Get-Content -Path $envDevPath
  $existingKeys = @{}
  foreach ($line in $existingLines) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=') {
      $existingKeys[$Matches[1]] = $true
    }
  }

  $exampleLines = Get-Content -Path $envExamplePath
  $appended = @()
  foreach ($line in $exampleLines) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=' -and -not $existingKeys.ContainsKey($Matches[1])) {
      $key = $Matches[1]
      if ($key -eq 'SESSION_SECRET') {
        $appended += "SESSION_SECRET=$(New-RandomHex -ByteLength 32)"
      }
      elseif ($key -eq 'POSTGRES_PASSWORD') {
        $appended += "POSTGRES_PASSWORD=$(New-RandomHex -ByteLength 20)"
      }
      else {
        $appended += $line
      }
    }
  }

  if ($appended.Count -gt 0) {
    $merged = ($existingLines + $appended) -join "`n"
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
Write-Host "  App URL:      http://127.0.0.1:8081"
Write-Host "  OpenAPI Docs: http://127.0.0.1:8081/api/v1/docs"
Write-Host "  Health Ready: http://127.0.0.1:8081/api/v1/health/ready"
