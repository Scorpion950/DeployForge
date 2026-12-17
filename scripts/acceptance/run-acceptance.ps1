[CmdletBinding()]
param(
  [ValidateSet('LocalAutomated', 'ReleaseSuite', 'BrowserFlow', 'Scenarios', 'AwsExternal')]
  [string]$Group = 'LocalAutomated',

  [string]$TargetUrl = 'http://localhost:9081',

  [switch]$AllowLiveJenkins,

  [switch]$AllowLiveGitHubWebhook,

  [switch]$AllowAwsExternal
)

$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location -LiteralPath $repoRoot

function Start-DisposableDbAndRedis {
  param([string]$PgPort = '55442', [string]$RedisPort = '56389')
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    docker rm -f df-accept-pg df-accept-redis 2>$null | Out-Null
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  docker run -d --name df-accept-pg -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=deployforge_accept -p "127.0.0.1:${PgPort}:5432" postgres:16.16-alpine | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to start disposable PostgreSQL container.' }
  docker run -d --name df-accept-redis -p "127.0.0.1:${RedisPort}:6379" redis:8.8.6-alpine | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Failed to start disposable Redis container.' }

  $pgReady = $false
  $ErrorActionPreference = 'Continue'
  try {
    for ($i = 0; $i -lt 60; $i++) {
      docker exec df-accept-pg pg_isready -U postgres -d deployforge_accept 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) {
        $pgReady = $true
        break
      }
      Start-Sleep -Milliseconds 500
    }
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
  if (-not $pgReady) { throw 'Disposable PostgreSQL container failed to become ready.' }
}

function Stop-DisposableDbAndRedis {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    docker rm -f df-accept-pg df-accept-redis 2>$null | Out-Null
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
}

switch ($Group) {
  'LocalAutomated' {
    $env:DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:55442/deployforge_accept?schema=public'
    $env:REDIS_HOST = '127.0.0.1'
    $env:REDIS_PORT = '56389'
    $env:REDIS_URL = 'redis://127.0.0.1:56389'
    $env:SESSION_SECRET = 'accept-session-secret-0123456789abcdef'
    $env:APP_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    $env:CREDENTIAL_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    $env:AUTH_COOKIE_SECURE = 'false'
    $env:COOKIE_SECURE = 'false'
    $env:APP_ORIGIN = 'http://localhost:9081,http://127.0.0.1:9081'
    $env:INFRA_OPERATOR_EMAILS = 'operator@deployforge.test'
    $env:INFRA_AWS_ENABLED = 'false'
    $env:AWS_RUNTIME_ENABLED = 'false'
    $env:CLOUDWATCH_METRICS_ENABLED = 'false'
    $env:CLOUDWATCH_LOGS_ENABLED = 'false'
    $env:GITHUB_WEBHOOK_SECRET = ''

    try {
      Start-DisposableDbAndRedis
      pnpm --filter @deployforge/database exec prisma migrate deploy --config=./prisma.config.mjs --schema=./prisma/schema.prisma
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      pnpm --filter @deployforge/api test
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      pnpm --filter @deployforge/worker test
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      pnpm --filter @deployforge/infra-worker test
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      pnpm --filter @deployforge/aws-runtime-worker test
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      pnpm --filter @deployforge/web test
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

      node scripts/tests/upgrade-script.test.mjs
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    finally {
      Stop-DisposableDbAndRedis
    }
  }

  'ReleaseSuite' {
    node scripts/tests/platform-regression.test.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    node scripts/tests/chrome-cleanup.test.mjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if (Test-Path -LiteralPath (Join-Path $repoRoot '.env.staging') -PathType Leaf) {
      docker compose --env-file .env.staging -f compose.staging.yaml config --quiet
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    pnpm lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    pnpm typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    pnpm build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($AllowLiveJenkins) {
      Write-Host 'Live Jenkins platform release must be invoked explicitly via http://localhost:8082 (DeployForge-Platform-Release) with operator df_admin approvals.'
    } else {
      Write-Host 'SKIPPED: Live Jenkins platform build & staging promotion require -AllowLiveJenkins and operator approval at http://localhost:8082.'
    }
  }

  'BrowserFlow' {
    node scripts/acceptance/browser-acceptance.mjs --url $TargetUrl
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }

  'Scenarios' {
    Write-Host 'Scenarios 5, 6, 7, 8, 9 automated evidence runs under Group LocalAutomated (blue-green-recovery, runtime-orchestrator, blue-green-webhook, upgrade-and-isolation).'
    if (-not $AllowLiveGitHubWebhook) {
      Write-Host 'SKIPPED: Scenario 4 live GitHub push requires an explicit public webhook receiver forwarding ONLY POST /api/v1/webhooks/github with configured GITHUB_WEBHOOK_SECRET.'
    }
    if (-not $AllowAwsExternal) {
      Write-Host 'SKIPPED: Scenarios 3 & 10 (live EC2/ECR/CloudWatch/Destroy) require -AllowAwsExternal and operator AWS session (scripts/aws/login.ps1).'
    }
  }

  'AwsExternal' {
    if (-not $AllowAwsExternal) {
      Write-Host 'BLOCKED: AWS external acceptance is off by default. Pass -AllowAwsExternal after signing in via scripts/aws/login.ps1 and enabling opt-in profiles in .env.dev.'
      exit 2
    }
    $awsConfig = Join-Path $repoRoot '.local-secrets\aws-session\config'
    $awsCreds = Join-Path $repoRoot '.local-secrets\aws-session\credentials'
    if (-not (Test-Path -LiteralPath $awsConfig -PathType Leaf) -or -not (Test-Path -LiteralPath $awsCreds -PathType Leaf)) {
      Write-Host 'BLOCKED: Missing scoped AWS session files under .local-secrets\aws-session. Sign in first via scripts/aws/login.ps1.'
      exit 2
    }
    $tfBin = Get-Command terraform -ErrorAction SilentlyContinue
    if ($tfBin) {
      Write-Host 'Validating Terraform formatting offline...'
      terraform -chdir="$repoRoot/infra/terraform" fmt -check -recursive
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Host 'Validate Terraform config and AWS tests before live ap-south-1 Infrastructure workflow:'
    pnpm --filter @deployforge/infra-worker test
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    pnpm --filter @deployforge/aws-runtime-worker test
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Write-Host 'Proceed in Dashboard -> Project -> Infrastructure -> Plan -> Review Cost -> Approve -> Apply -> Deploy to AWS -> CloudWatch -> Destroy Review.'
  }
}
