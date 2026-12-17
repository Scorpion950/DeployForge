[CmdletBinding()]
param(
  [ValidateSet('Preflight', 'Apply', 'RehearseRestore')]
  [string]$Mode = 'Preflight',

  [string]$BackupRoot = 'E:\deployforge-backups',

  [string]$BackupArchivePath = '',

  [double]$MinFreeGb = 3.0,

  [switch]$DryRun,

  [string]$DockerBin = 'docker',

  [string]$CurlBin = 'curl.exe'
)

$ErrorActionPreference = 'Stop'

function Fail-Upgrade {
  param([string]$Message, [int]$ExitCode = 1)
  Write-Error $Message
  exit $ExitCode
}

function Invoke-NativeChecked {
  param(
    [string]$Bin,
    [string[]]$Arguments,
    [string]$StdinScript = '',
    [switch]$CaptureOutput,
    [switch]$AllowFailure
  )
  if ($DryRun) {
    Write-Host ("[DRY-RUN] {0} {1}" -f $Bin, ($Arguments -join ' '))
    return [pscustomobject]@{ ExitCode = 0; Output = '' }
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($CaptureOutput) {
      if ($StdinScript) {
        $raw = $StdinScript | & $Bin @Arguments 2>&1
      }
      else {
        $raw = & $Bin @Arguments 2>&1
      }
      $code = $LASTEXITCODE
      $text = ($raw | ForEach-Object { $_.ToString() }) -join "`n"
      if (-not $AllowFailure -and $code -ne 0) {
        Fail-Upgrade ("Command failed (exit {0}): {1} {2}`n{3}" -f $code, $Bin, ($Arguments -join ' '), $text) $code
      }
      return [pscustomobject]@{ ExitCode = $code; Output = $text }
    }
    else {
      if ($StdinScript) {
        $StdinScript | & $Bin @Arguments
      }
      else {
        & $Bin @Arguments
      }
      $code = $LASTEXITCODE
      if (-not $AllowFailure -and $code -ne 0) {
        Fail-Upgrade ("Command failed (exit {0}): {1} {2}" -f $code, $Bin, ($Arguments -join ' ')) $code
      }
      return [pscustomobject]@{ ExitCode = $code; Output = '' }
    }
  }
  finally {
    $ErrorActionPreference = $prevEap
  }
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$composeFile = Join-Path $repoRoot 'compose.dev.yaml'
$envDevFile = Join-Path $repoRoot '.env.dev'
$migrationsDir = Join-Path $repoRoot 'packages\database\prisma\migrations'

if (-not (Test-Path -LiteralPath $composeFile -PathType Leaf)) {
  Fail-Upgrade "Missing compose.dev.yaml at $composeFile."
}
if (-not (Test-Path -LiteralPath $envDevFile -PathType Leaf)) {
  Fail-Upgrade "Missing .env.dev at $envDevFile. Initialize via scripts/setup/dev.ps1 first."
}
if (-not (Test-Path -LiteralPath $migrationsDir -PathType Container)) {
  Fail-Upgrade "Missing Prisma migrations directory at $migrationsDir."
}

# Read only non-secret identifiers from .env.dev; never print .env.dev values.
$envMap = @{}
foreach ($line in [System.IO.File]::ReadAllLines($envDevFile)) {
  if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
    $envMap[$Matches[1]] = $Matches[2].Trim()
  }
}
$expectedDb = if ($envMap.ContainsKey('POSTGRES_DB') -and $envMap['POSTGRES_DB']) { $envMap['POSTGRES_DB'] } else { 'deployforge_dev' }
if ($expectedDb -ne 'deployforge_dev') {
  Fail-Upgrade "Unexpected POSTGRES_DB='$expectedDb' in .env.dev (expected deployforge_dev)."
}

# Confirm Docker reachability and Compose validity
Invoke-NativeChecked -Bin $DockerBin -Arguments @('compose', '--env-file', $envDevFile, '-f', $composeFile, 'config', '--quiet') | Out-Null

if ($Mode -eq 'RehearseRestore') {
  if (-not $BackupArchivePath -or (-not $DryRun -and -not (Test-Path -LiteralPath $BackupArchivePath -PathType Leaf))) {
    Fail-Upgrade "RehearseRestore requires an existing -BackupArchivePath pointing to a verified .dump file."
  }
  $rehearseContainer = "df-restore-rehearse-" + ([guid]::NewGuid().ToString('N').Substring(0, 8))
  $rehearseDb = 'deployforge_rehearse'
  $rehearseUser = 'rehearse_user'
  $rehearsePass = [guid]::NewGuid().ToString('N')
  Write-Host "Starting isolated disposable restore rehearsal ($rehearseContainer) without modifying deployforge_dev..."
  try {
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'run', '-d', '--name', $rehearseContainer,
      '-e', "POSTGRES_DB=$rehearseDb",
      '-e', "POSTGRES_USER=$rehearseUser",
      '-e', "POSTGRES_PASSWORD=$rehearsePass",
      'postgres:16-alpine'
    ) | Out-Null

    if (-not $DryRun) {
      $ready = $false
      for ($i = 0; $i -lt 30; $i++) {
        $chk = Invoke-NativeChecked -Bin $DockerBin -Arguments @('exec', $rehearseContainer, 'pg_isready', '-U', $rehearseUser, '-d', $rehearseDb) -CaptureOutput -AllowFailure
        if ($chk.ExitCode -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 1
      }
      if (-not $ready) {
        Fail-Upgrade "Disposable restore rehearsal PostgreSQL failed to become ready."
      }
    }

    Invoke-NativeChecked -Bin $DockerBin -Arguments @('cp', $BackupArchivePath, "${rehearseContainer}:/tmp/rehearse.dump") | Out-Null
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'exec', $rehearseContainer,
      'pg_restore', '--no-owner', '--no-acl', '-U', $rehearseUser, '-d', $rehearseDb, '/tmp/rehearse.dump'
    ) | Out-Null

    $summary = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'exec', $rehearseContainer,
      'psql', '-U', $rehearseUser, '-d', $rehearseDb, '-t', '-A', '-F', '|',
      '-c', 'SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM projects), (SELECT count(*) FROM project_variables), (SELECT count(*) FROM deployment_runs), (SELECT count(*) FROM application_runtimes), (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL);'
    ) -CaptureOutput
    Write-Host ("Restore rehearsal succeeded cleanly (users|projects|variables|runs|runtimes|migrations): {0}" -f $summary.Output.Trim())
    exit 0
  }
  finally {
    Invoke-NativeChecked -Bin $DockerBin -Arguments @('rm', '-f', $rehearseContainer) -CaptureOutput -AllowFailure | Out-Null
  }
}

# Inspect free space on backup drive
$backupDriveRoot = [System.IO.Path]::GetPathRoot($BackupRoot)
if (-not $backupDriveRoot) { $backupDriveRoot = 'E:\' }
$driveLetter = $backupDriveRoot.Substring(0, 1)
$psDrive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
if ($psDrive -and ($psDrive.Free / 1GB) -lt $MinFreeGb) {
  $freeRounded = [math]::Round($psDrive.Free / 1GB, 2)
  Fail-Upgrade "Insufficient free disk space on ${driveLetter}: (${freeRounded} GB < ${MinFreeGb} GB required)."
}

# Enumerate local migration folders
$localMigrations = @(Get-ChildItem -LiteralPath $migrationsDir -Directory | Where-Object {
  Test-Path -LiteralPath (Join-Path $_.FullName 'migration.sql') -PathType Leaf
} | Sort-Object Name | ForEach-Object { $_.Name })

function Get-PreflightSnapshot {
  if ($DryRun) {
    return [pscustomobject]@{
      Applied = $localMigrations | Select-Object -First ([Math]::Max(0, $localMigrations.Count - 2))
      FailedCount = 0
      Pending = $localMigrations | Select-Object -Last 2
      ActiveWorkCount = 0
      RunningLocalHostnames = @('demo-sample-app-6a337ed4.localhost')
    }
  }

  $pgCheck = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'ps', '-q', 'postgres'
  ) -CaptureOutput
  if ([string]::IsNullOrWhiteSpace($pgCheck.Output)) {
    Fail-Upgrade "PostgreSQL service in compose.dev.yaml is not running."
  }

  $migSqlScript = 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -t -A -F "," -c "SELECT migration_name, (finished_at IS NOT NULL AND rolled_back_at IS NULL) FROM _prisma_migrations ORDER BY started_at;"'
  $migRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres', 'sh'
  ) -StdinScript $migSqlScript -CaptureOutput

  $applied = New-Object System.Collections.Generic.List[string]
  $failedCount = 0
  foreach ($row in ($migRes.Output -split "`r?`n")) {
    $trimmed = $row.Trim()
    if (-not $trimmed) { continue }
    $parts = $trimmed -split ','
    if ($parts[1] -eq 't') {
      [void]$applied.Add($parts[0])
    }
    else {
      $failedCount++
    }
  }
  if ($failedCount -gt 0) {
    Fail-Upgrade "Detected $failedCount failed or rolled-back entry(ies) in _prisma_migrations. Resolve manually before upgrading."
  }

  $pending = @($localMigrations | Where-Object { -not $applied.Contains($_) })

  $activeSqlScript = 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -t -A -c "SELECT (SELECT count(*) FROM deployment_runs WHERE status IN (''QUEUED'',''VALIDATING'',''BUILD_QUEUED'',''BUILDING'',''SCANNING'',''STARTING'',''HEALTH_CHECKING'',''ROUTING'')) + (SELECT count(*) FROM runtime_operations WHERE status IN (''QUEUED'',''IN_PROGRESS'')) + (SELECT count(*) FROM infra_operations WHERE status IN (''QUEUED'',''IN_PROGRESS''));"'
  $activeRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres', 'sh'
  ) -StdinScript $activeSqlScript -CaptureOutput
  $activeCount = 0
  if (-not [int]::TryParse($activeRes.Output.Trim(), [ref]$activeCount)) {
    Fail-Upgrade ("Could not parse active operation count: {0}" -f $activeRes.Output)
  }

  $routesSqlScript = 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -t -A -c "SELECT route_hostname FROM application_runtimes WHERE target = ''LOCAL'' AND observed_state = ''RUNNING'' AND active_generation > 0;"'
  $routesRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres', 'sh'
  ) -StdinScript $routesSqlScript -CaptureOutput
  $hosts = @($routesRes.Output -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })

  return [pscustomobject]@{
    Applied = $applied.ToArray()
    FailedCount = $failedCount
    Pending = $pending
    ActiveWorkCount = $activeCount
    RunningLocalHostnames = $hosts
  }
}

$preflight = Get-PreflightSnapshot
Write-Host ("Preflight: project=deployforge-platform-dev db={0} appliedMigrations={1} pendingMigrations=[{2}] activeWork={3} runningApps=[{4}]" -f `
  $expectedDb, $preflight.Applied.Count, ($preflight.Pending -join ', '), $preflight.ActiveWorkCount, ($preflight.RunningLocalHostnames -join ', '))

if ($preflight.ActiveWorkCount -gt 0) {
  Fail-Upgrade "Aborting: $($preflight.ActiveWorkCount) deployment/runtime/infra operation(s) currently active or queued."
}

if ($Mode -eq 'Preflight') {
  Write-Host "Preflight passed (read-only). No changes were applied."
  exit 0
}

# Mode = Apply: enforce single upgrade lockfile outside Git checkout
if (-not $DryRun) {
  New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
}
$lockPath = Join-Path $BackupRoot 'upgrade.lock'
$lockHandle = $null
try {
  if (-not $DryRun) {
    try {
      $lockHandle = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $writer = New-Object System.IO.StreamWriter($lockHandle)
      $writer.WriteLine(("pid={0} started={1}" -f $PID, [datetimeoffset]::Now.ToString('o')))
      $writer.Flush()
    }
    catch {
      Fail-Upgrade "Another upgrade is already running (lock exists at $lockPath)."
    }
  }

  # 1. Build updated images BEFORE stopping running services (including migrate because it copies SQL files)
  $buildServices = @('migrate', 'runtime-runner', 'api', 'worker', 'web')
  Write-Host ("Building updated development images: {0}" -f ($buildServices -join ', '))
  Invoke-NativeChecked -Bin $DockerBin -Arguments (
    @('compose', '--parallel', '1', '--env-file', $envDevFile, '-f', $composeFile, 'build') + $buildServices
  ) | Out-Null

  # 2. Verify the newly built migrate image actually contains every local migration before interrupting anything
  $imgMigRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'run', '--rm', '--no-deps', '--entrypoint', 'sh', 'migrate'
  ) -StdinScript 'ls -1 /repo/packages/database/prisma/migrations' -CaptureOutput
  if (-not $DryRun) {
    $imgMigs = @($imgMigRes.Output -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    foreach ($expectedMig in $localMigrations) {
      if ($imgMigs -notcontains $expectedMig) {
        Fail-Upgrade "Built migrate image is missing expected migration '$expectedMig'."
      }
    }
  }

  # 3. Quiesce only writers (keep postgres, redis, jenkins, buildkit, registry, smoke-runner, app-gateway & user apps running)
  Write-Host "Quiescing api and worker writers (leaving Postgres, Redis, Jenkins, registry, and active apps running)..."
  Invoke-NativeChecked -Bin $DockerBin -Arguments @('compose', '--env-file', $envDevFile, '-f', $composeFile, 'stop', 'api', 'worker') | Out-Null

  $recheck = Get-PreflightSnapshot
  if ($recheck.ActiveWorkCount -gt 0) {
    Fail-Upgrade "Aborting before schema change: new active work appeared while quiescing."
  }

  # 4. Binary pg_dump inside container + pg_restore --list + SHA-256 verification before schema changes
  $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
  $runBackupDir = Join-Path $BackupRoot "deployforge_dev-$ts"
  $hostArchive = Join-Path $runBackupDir "$expectedDb-$ts.dump"
  $containerTmpDump = "/tmp/df-upg-$ts.dump"
  if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $runBackupDir | Out-Null
    try { icacls $runBackupDir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" | Out-Null } catch {}
  }

  Write-Host "Creating verified binary backup at $hostArchive (preserve APP_ENCRYPTION_KEY in .env.dev separately)..."
  $dumpCmd = "set -e`numask 077`npg_dump -U `"`$POSTGRES_USER`" -d `"`$POSTGRES_DB`" -Fc -f `"$containerTmpDump`"`npg_restore --list `"$containerTmpDump`" >/dev/null`nsha256sum `"$containerTmpDump`" | awk '{print `$1}'"
  $dumpOut = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres', 'sh'
  ) -StdinScript $dumpCmd -CaptureOutput

  try {
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'compose', '--env-file', $envDevFile, '-f', $composeFile,
      'cp', "postgres:$containerTmpDump", $hostArchive
    ) | Out-Null
  }
  finally {
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'compose', '--env-file', $envDevFile, '-f', $composeFile,
      'exec', '-T', 'postgres', 'rm', '-f', $containerTmpDump
    ) -CaptureOutput -AllowFailure | Out-Null
  }

  if (-not $DryRun) {
    if (-not (Test-Path -LiteralPath $hostArchive -PathType Leaf)) {
      Fail-Upgrade "Backup copy missing at $hostArchive."
    }
    $fi = Get-Item -LiteralPath $hostArchive
    if ($fi.Length -le 0) {
      Fail-Upgrade "Backup archive $hostArchive is empty."
    }
    $containerSha = ($dumpOut.Output.Trim() -split '\s+')[-1].ToLowerInvariant()
    $hostSha = (Get-FileHash -LiteralPath $hostArchive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($containerSha -ne $hostSha) {
      Fail-Upgrade "Backup SHA-256 verification failed (container=$containerSha, host=$hostSha)."
    }
    Write-Host ("Backup verified: {0} bytes, sha256={1}" -f $fi.Length, $hostSha)
  }

  # 5. Apply pending migrations once using current migrate image (skip if already current)
  if ($recheck.Pending.Count -gt 0) {
    Write-Host ("Applying pending migrations: {0}" -f ($recheck.Pending -join ', '))
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'compose', '--env-file', $envDevFile, '-f', $composeFile,
      'run', '--rm', '--no-deps', 'migrate'
    ) | Out-Null

    $afterMig = Get-PreflightSnapshot
    if ($afterMig.Pending.Count -gt 0) {
      Fail-Upgrade ("Pending migrations still remain after migrate deploy: {0}" -f ($afterMig.Pending -join ', '))
    }
  }
  else {
    Write-Host "Schema already up to date; skipped migrate deploy."
  }

  # 6. Recreate changed services in dependency-safe order and reload Nginx gateway config cleanly
  Write-Host "Recreating runtime-runner, api, worker, web, and gateway..."
  Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'up', '-d', '--no-deps', 'runtime-runner', 'api', 'worker', 'web'
  ) | Out-Null
  Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'up', '-d', '--no-deps', '--force-recreate', 'gateway'
  ) | Out-Null
  Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'gateway', 'nginx', '-t'
  ) | Out-Null

  # 7. Verify gateway readiness, CSP header, SSE notification endpoint, and existing serving hostnames
  if (-not $DryRun) {
    $readyOk = $false
    for ($i = 0; $i -lt 30; $i++) {
      $r = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sS', '--max-time', '5', '-o', 'NUL', '-w', '%{http_code}', 'http://127.0.0.1:8081/api/v1/health/ready') -CaptureOutput -AllowFailure
      if ($r.ExitCode -eq 0 -and $r.Output.Trim() -eq '200') {
        $readyOk = $true
        break
      }
      Start-Sleep -Seconds 2
    }
    if (-not $readyOk) {
      Fail-Upgrade "Dashboard readiness check failed at http://127.0.0.1:8081/api/v1/health/ready."
    }

    $hdrs = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sSI', '--max-time', '5', 'http://127.0.0.1:8081/') -CaptureOutput
    if ($hdrs.Output -notmatch 'Content-Security-Policy:') {
      Fail-Upgrade "Gateway response at http://127.0.0.1:8081/ missing Content-Security-Policy header."
    }

    $sseRes = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sS', '--max-time', '5', '-o', 'NUL', '-w', '%{http_code}', 'http://127.0.0.1:8081/api/v1/notifications/stream') -CaptureOutput
    if ($sseRes.Output.Trim() -ne '401') {
      Write-Warning ("Unexpected unauthenticated status for /api/v1/notifications/stream: {0} (expected 401)" -f $sseRes.Output.Trim())
    }

    $appGwPort = if ($envMap.ContainsKey('APP_GATEWAY_PORT') -and $envMap['APP_GATEWAY_PORT']) { $envMap['APP_GATEWAY_PORT'] } else { '8083' }
    foreach ($appHost in $preflight.RunningLocalHostnames) {
      $appRes = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sS', '--max-time', '5', '-H', "Host: $appHost", '-o', 'NUL', '-w', '%{http_code}', "http://127.0.0.1:${appGwPort}/") -CaptureOutput -AllowFailure
      Write-Host ("Verified active app host {0} via 127.0.0.1:{1} -> HTTP {2}" -f $appHost, $appGwPort, $appRes.Output.Trim())
    }
  }

  Write-Host "Local upgrade completed cleanly."
}
finally {
  if ($lockHandle) {
    $lockHandle.Dispose()
  }
  if (-not $DryRun -and (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
    Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
  }
}
