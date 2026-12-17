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
  if ($script:InsideApplyTransaction) {
    $script:LastNativeExitCode = $ExitCode
    throw $Message
  }
  Write-Error $Message
  exit $ExitCode
}

$script:InsideApplyTransaction = $false
$script:LastNativeExitCode = 0

function ConvertTo-WinArg {
  param([AllowEmptyString()][string]$Arg)
  if ($null -eq $Arg -or $Arg.Length -eq 0) {
    return '""'
  }
  if ($Arg -notmatch '[\s"&|<>^();,]') {
    return $Arg
  }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashes = 0
  for ($i = 0; $i -lt $Arg.Length; $i++) {
    $ch = $Arg[$i]
    if ($ch -eq '\') {
      $backslashes++
    }
    elseif ($ch -eq '"') {
      [void]$sb.Append('\', ($backslashes * 2 + 1))
      [void]$sb.Append('"')
      $backslashes = 0
    }
    else {
      if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes)
        $backslashes = 0
      }
      [void]$sb.Append($ch)
    }
  }
  if ($backslashes -gt 0) {
    [void]$sb.Append('\', ($backslashes * 2))
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Resolve-NativeExecutable {
  param([string]$Bin)
  if (Test-Path -LiteralPath $Bin -PathType Leaf) {
    return (Resolve-Path -LiteralPath $Bin).Path
  }
  $cmd = Get-Command -Name $Bin -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd -and $cmd.Source) {
    return $cmd.Source
  }
  return $Bin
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

  $resolvedBin = Resolve-NativeExecutable -Bin $Bin
  $escapedArgs = @($Arguments | ForEach-Object { ConvertTo-WinArg -Arg $_ })
  $argLine = $escapedArgs -join ' '

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $resolvedBin
  $psi.Arguments = $argLine
  $psi.WorkingDirectory = (Get-Location).ProviderPath
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = [bool]$StdinScript
  $psi.RedirectStandardOutput = [bool]$CaptureOutput
  $psi.RedirectStandardError = [bool]$CaptureOutput

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi

  $script:InsideApplyTransaction = $true
try {
    if (-not $proc.Start()) {
      throw "Failed to start native command: $resolvedBin"
    }

    if ($StdinScript) {
      # Always force strict LF + UTF-8 without BOM for Linux container shell scripts.
      $lfScript = $StdinScript.Replace("`r`n", "`n").Replace("`r", "`n")
      if (-not $lfScript.EndsWith("`n")) {
        $lfScript += "`n"
      }
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      $stdinBytes = $utf8NoBom.GetBytes($lfScript)
      $proc.StandardInput.BaseStream.Write($stdinBytes, 0, $stdinBytes.Length)
      $proc.StandardInput.BaseStream.Flush()
      $proc.StandardInput.Close()
    }

    $stdout = ''
    $stderr = ''
    if ($CaptureOutput) {
      $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
      $stderrTask = $proc.StandardError.ReadToEndAsync()
      $proc.WaitForExit()
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
    }
    else {
      $proc.WaitForExit()
    }

    $code = $proc.ExitCode
    $script:LastNativeExitCode = $code
    $combined = (($stdout, $stderr) | Where-Object { $_ -and $_.Length -gt 0 }) -join "`n"
    if (-not $AllowFailure -and $code -ne 0) {
      $detail = if ($combined) { "`n$combined" } else { '' }
      $errMsg = "Command failed (exit {0}): {1} {2}{3}" -f $code, $Bin, $argLine, $detail
      if ($script:InsideApplyTransaction) {
        throw $errMsg
      }
      Fail-Upgrade $errMsg $code
    }
    return [pscustomobject]@{ ExitCode = $code; Output = $combined; StdOut = $stdout; StdErr = $stderr }
  }
  finally {
    $proc.Dispose()
  }
}

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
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
  $trimmedLine = $line.Trim()
  if (-not $trimmedLine -or $trimmedLine.StartsWith('#')) { continue }
  if ($trimmedLine -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
    $val = $Matches[2].Trim()
    if ($val.Length -ge 2 -and (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'")))) {
      $val = $val.Substring(1, $val.Length - 2)
    }
    $envMap[$Matches[1]] = $val
  }
}
$expectedDb = if ($envMap.ContainsKey('POSTGRES_DB') -and $envMap['POSTGRES_DB']) { $envMap['POSTGRES_DB'] } else { 'deployforge_dev' }
$expectedUser = if ($envMap.ContainsKey('POSTGRES_USER') -and $envMap['POSTGRES_USER']) { $envMap['POSTGRES_USER'] } else { 'deployforge' }
$gatewayPort = if ($envMap.ContainsKey('GATEWAY_PORT') -and $envMap['GATEWAY_PORT']) { $envMap['GATEWAY_PORT'] } else { '8081' }
$appGwPort = if ($envMap.ContainsKey('APP_GATEWAY_PORT') -and $envMap['APP_GATEWAY_PORT']) { $envMap['APP_GATEWAY_PORT'] } else { '8083' }
if ($expectedDb -ne 'deployforge_dev') {
  Fail-Upgrade "Unexpected POSTGRES_DB='$expectedDb' in .env.dev (expected deployforge_dev)."
}

# Confirm Docker reachability and Compose validity
Invoke-NativeChecked -Bin $DockerBin -Arguments @('compose', '--env-file', $envDevFile, '-f', $composeFile, 'config', '--quiet') | Out-Null

if ($Mode -eq 'RehearseRestore') {
  if (-not $BackupArchivePath -or (-not $DryRun -and -not (Test-Path -LiteralPath $BackupArchivePath -PathType Leaf))) {
    Fail-Upgrade "RehearseRestore requires an existing -BackupArchivePath pointing to a verified .dump file."
  }
  $resolvedArchivePath = if ($DryRun) { $BackupArchivePath } else { (Resolve-Path -LiteralPath $BackupArchivePath).Path }
  $rehearseContainer = "df-restore-rehearse-" + ([guid]::NewGuid().ToString('N').Substring(0, 8))
  $rehearseDb = 'deployforge_rehearse'
  $rehearseUser = 'rehearse_user'
  $rehearsePass = [guid]::NewGuid().ToString('N')
  Write-Host "Starting isolated disposable restore rehearsal ($rehearseContainer) without modifying deployforge_dev..."
  $script:InsideApplyTransaction = $true
try {
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'run', '-d', '--name', $rehearseContainer,
      '-e', "POSTGRES_DB=$rehearseDb",
      '-e', "POSTGRES_USER=$rehearseUser",
      '-e', "POSTGRES_PASSWORD=$rehearsePass",
      'postgres:16.16-alpine'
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

    Invoke-NativeChecked -Bin $DockerBin -Arguments @('cp', $resolvedArchivePath, "${rehearseContainer}:/tmp/rehearse.dump") | Out-Null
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

$resolvedBackupRoot = [System.IO.Path]::GetFullPath($BackupRoot)

# Inspect free space on backup drive
$backupDriveRoot = [System.IO.Path]::GetPathRoot($resolvedBackupRoot)
if ($backupDriveRoot -and $backupDriveRoot -match '^[A-Za-z]:') {
  $driveLetter = $backupDriveRoot.Substring(0, 1)
  $psDrive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
  if ($psDrive -and ($psDrive.Free / 1GB) -lt $MinFreeGb) {
    $freeRounded = [math]::Round($psDrive.Free / 1GB, 2)
    Fail-Upgrade "Insufficient free disk space on ${driveLetter}: (${freeRounded} GB < ${MinFreeGb} GB required)."
  }
}

# Enumerate local migration folders
$localMigrations = @(Get-ChildItem -LiteralPath $migrationsDir -Directory | Where-Object {
  Test-Path -LiteralPath (Join-Path $_.FullName 'migration.sql') -PathType Leaf
} | Sort-Object Name | ForEach-Object { $_.Name })

if ($localMigrations.Count -eq 0) {
  Fail-Upgrade "No local migration folders with migration.sql found under $migrationsDir."
}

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

  $migRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres',
    'psql', '-U', $expectedUser, '-d', $expectedDb, '-t', '-A', '-F', ',',
    '-c', 'SELECT migration_name, (finished_at IS NOT NULL AND rolled_back_at IS NULL) FROM _prisma_migrations ORDER BY started_at;'
  ) -CaptureOutput

  $applied = New-Object System.Collections.Generic.List[string]
  $failedCount = 0
  foreach ($row in ($migRes.Output -split "`r?`n")) {
    $trimmed = $row.Trim()
    if (-not $trimmed) { continue }
    $parts = $trimmed -split ','
    if ($parts.Count -ge 2 -and $parts[1] -eq 't') {
      [void]$applied.Add($parts[0])
    }
    else {
      $failedCount++
    }
  }
  if ($failedCount -gt 0) {
    Fail-Upgrade "[DF_UPG_FAILED_MIGRATIONS] Detected $failedCount failed or rolled-back entry(ies) in _prisma_migrations. Resolve manually before upgrading."
  }

  $pending = @($localMigrations | Where-Object { -not $applied.Contains($_) })

  $activeRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres',
    'psql', '-U', $expectedUser, '-d', $expectedDb, '-t', '-A',
    '-c', "SELECT (SELECT count(*) FROM deployment_runs WHERE status IN ('QUEUED','VALIDATING','BUILD_QUEUED','BUILDING','SCANNING','STARTING','HEALTH_CHECKING','ROUTING')) + (SELECT count(*) FROM runtime_operations WHERE status IN ('QUEUED','IN_PROGRESS')) + (SELECT count(*) FROM infra_operations WHERE status IN ('QUEUED','IN_PROGRESS'));"
  ) -CaptureOutput
  $activeCount = 0
  if (-not [int]::TryParse($activeRes.Output.Trim(), [ref]$activeCount)) {
    Fail-Upgrade ("Could not parse active operation count: {0}" -f $activeRes.Output)
  }

  $routesRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres',
    'psql', '-U', $expectedUser, '-d', $expectedDb, '-t', '-A',
    '-c', "SELECT route_hostname FROM application_runtimes WHERE target = 'LOCAL' AND observed_state = 'RUNNING' AND active_generation > 0;"
  ) -CaptureOutput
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
  Fail-Upgrade "[DF_UPG_ACTIVE_WORK] Aborting: $($preflight.ActiveWorkCount) deployment/runtime/infra operation(s) currently active or queued."
}

if ($Mode -eq 'Preflight') {
  Write-Host "Preflight passed (read-only). No changes were applied."
  exit 0
}

# Mode = Apply: enforce single upgrade lockfile outside Git checkout
if (-not $DryRun) {
  New-Item -ItemType Directory -Force -Path $resolvedBackupRoot | Out-Null
}
$lockPath = Join-Path $resolvedBackupRoot 'upgrade.lock'
$lockHandle = $null
$lockWriter = $null
$writersQuiesced = $false
$migrationStarted = $false
$hostArchive = ''
$failureMessage = $null
$failureCode = 1

$script:InsideApplyTransaction = $true
try {
  if (-not $DryRun) {
    $script:InsideApplyTransaction = $true
try {
      $lockHandle = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $lockWriter = New-Object System.IO.StreamWriter($lockHandle)
      $lockWriter.WriteLine(("pid={0} started={1}" -f $PID, [datetimeoffset]::Now.ToString('o')))
      $lockWriter.Flush()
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

  # 2. Verify the newly built migrate image contains every migration directory and migration.sql using direct Docker args
  $imgMigRes = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'run', '--rm', '--no-deps', '-T', '--entrypoint', 'find', 'migrate',
    '/repo/packages/database/prisma/migrations', '-maxdepth', '2', '-type', 'f', '-name', 'migration.sql'
  ) -CaptureOutput
  if (-not $DryRun) {
    $imgMigFiles = @($imgMigRes.Output -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $imgMigs = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($migFile in $imgMigFiles) {
      if ($migFile -match '^/repo/packages/database/prisma/migrations/([^/]+)/migration\.sql$') {
        [void]$imgMigs.Add($Matches[1])
      }
    }
    foreach ($expectedMig in $localMigrations) {
      if (-not $imgMigs.Contains($expectedMig)) {
        throw "[DF_UPG_MIGRATE_IMAGE_MISSING] Built migrate image is missing expected migration file '/repo/packages/database/prisma/migrations/$expectedMig/migration.sql'."
      }
    }
    Write-Host ("Verified {0} migration(s) in built migrate image (/repo/packages/database/prisma/migrations)." -f $imgMigs.Count)
  }

  # 3. Quiesce only writers (keep postgres, redis, jenkins, buildkit, registry, smoke-runner, app-gateway & user apps running)
  Write-Host "Quiescing api and worker writers (leaving Postgres, Redis, Jenkins, registry, and active apps running)..."
  Invoke-NativeChecked -Bin $DockerBin -Arguments @('compose', '--env-file', $envDevFile, '-f', $composeFile, 'stop', 'api', 'worker') | Out-Null
  $writersQuiesced = $true

  $recheck = Get-PreflightSnapshot
  if ($recheck.ActiveWorkCount -gt 0) {
    throw "[DF_UPG_ACTIVE_WORK] Aborting before schema change: new active work appeared while quiescing."
  }

  # 4. Binary pg_dump inside container + pg_restore --list + SHA-256 verification before schema changes
  $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
  $runBackupDir = Join-Path $resolvedBackupRoot "deployforge_dev-$ts"
  $hostArchive = Join-Path $runBackupDir "$expectedDb-$ts.dump"
  $containerTmpDump = "/tmp/df-upg-$ts.dump"
  if (-not $DryRun) {
    New-Item -ItemType Directory -Force -Path $runBackupDir | Out-Null
    try { $null = & icacls $runBackupDir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" 2>&1 } catch {}
  }

  Write-Host "Creating verified binary backup at $hostArchive (preserve APP_ENCRYPTION_KEY in .env.dev separately)..."
  $dumpScript = @'
set -eu
umask 077
pg_dump -U "$1" -d "$2" -Fc -f "$3"
pg_restore --list "$3" >/dev/null
sha256sum "$3" | awk '{print $1}'
'@
  $dumpOut = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'postgres', 'sh', '-s', '--', $expectedUser, $expectedDb, $containerTmpDump
  ) -StdinScript $dumpScript -CaptureOutput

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
      throw "Backup copy missing at $hostArchive."
    }
    $fi = Get-Item -LiteralPath $hostArchive
    if ($fi.Length -le 0) {
      throw "Backup archive $hostArchive is empty."
    }
    $shaMatch = [regex]::Match($dumpOut.Output, '(?m)([0-9a-fA-F]{64})\b')
    if (-not $shaMatch.Success) {
      throw ("Could not parse valid SHA-256 checksum from container backup output: {0}" -f $dumpOut.Output.Trim())
    }
    $containerSha = $shaMatch.Groups[1].Value.ToLowerInvariant()
    $hostSha = (Get-FileHash -LiteralPath $hostArchive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($containerSha -ne $hostSha) {
      throw "[DF_UPG_BACKUP_SHA_MISMATCH] Backup SHA-256 verification failed (container=$containerSha, host=$hostSha)."
    }
    Write-Host ("Backup verified: {0} bytes, sha256={1}" -f $fi.Length, $hostSha)
  }

  # 5. Apply pending migrations once using current migrate image (skip if already current)
  if ($recheck.Pending.Count -gt 0) {
    $migrationStarted = $true
    Write-Host ("Applying pending migrations: {0}" -f ($recheck.Pending -join ', '))
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'compose', '--env-file', $envDevFile, '-f', $composeFile,
      'run', '--rm', '--no-deps', 'migrate'
    ) | Out-Null

    if (-not $DryRun) {
      $afterMig = Get-PreflightSnapshot
      if ($afterMig.Pending.Count -gt 0) {
        throw ("Pending migrations still remain after migrate deploy: {0}" -f ($afterMig.Pending -join ', '))
      }
    }
  }
  else {
    Write-Host "Schema already up to date; skipped migrate deploy."
  }

  # 6. Recreate changed services in dependency-safe order and validate Nginx gateway configs cleanly
  Write-Host "Recreating runtime-runner, api, worker, and web (waiting for healthchecks)..."
  Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'up', '-d', '--no-deps', '--wait', '--wait-timeout', '120', 'runtime-runner', 'api', 'worker', 'web'
  ) | Out-Null
  $writersQuiesced = $false

  Write-Host "Recreating dashboard gateway and validating Nginx configurations..."
  Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'up', '-d', '--no-deps', '--force-recreate', 'gateway'
  ) | Out-Null
  Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'exec', '-T', 'gateway', 'nginx', '-t'
  ) | Out-Null

  $appGwCheck = Invoke-NativeChecked -Bin $DockerBin -Arguments @(
    'compose', '--env-file', $envDevFile, '-f', $composeFile,
    'ps', '-q', 'app-gateway'
  ) -CaptureOutput -AllowFailure
  if ($DryRun -or -not [string]::IsNullOrWhiteSpace($appGwCheck.Output)) {
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'compose', '--env-file', $envDevFile, '-f', $composeFile,
      'exec', '-T', 'app-gateway', 'nginx', '-t'
    ) | Out-Null
  }

  # 7. Verify gateway readiness, CSP header, SSE notification endpoint, and existing serving hostnames
  if (-not $DryRun) {
    $readyOk = $false
    for ($i = 0; $i -lt 30; $i++) {
      $r = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sS', '--max-time', '5', '-o', 'NUL', '-w', '%{http_code}', "http://127.0.0.1:${gatewayPort}/api/v1/health/ready") -CaptureOutput -AllowFailure
      if ($r.ExitCode -eq 0 -and $r.Output.Trim() -eq '200') {
        $readyOk = $true
        break
      }
      Start-Sleep -Seconds 2
    }
    if (-not $readyOk) {
      throw "Dashboard readiness check failed at http://127.0.0.1:${gatewayPort}/api/v1/health/ready."
    }

    $hdrs = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sSI', '--max-time', '5', "http://127.0.0.1:${gatewayPort}/") -CaptureOutput
    if ($hdrs.Output -notmatch 'Content-Security-Policy:') {
      throw "Gateway response at http://127.0.0.1:${gatewayPort}/ missing Content-Security-Policy header."
    }

    $sseRes = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sS', '--max-time', '5', '-o', 'NUL', '-w', '%{http_code}', "http://127.0.0.1:${gatewayPort}/api/v1/notifications/stream") -CaptureOutput
    if ($sseRes.Output.Trim() -ne '401') {
      Write-Warning ("Unexpected unauthenticated status for /api/v1/notifications/stream: {0} (expected 401)" -f $sseRes.Output.Trim())
    }

    foreach ($appHost in $preflight.RunningLocalHostnames) {
      $appRes = Invoke-NativeChecked -Bin $CurlBin -Arguments @('-sS', '--max-time', '5', '-H', "Host: $appHost", '-o', 'NUL', '-w', '%{http_code}', "http://127.0.0.1:${appGwPort}/") -CaptureOutput -AllowFailure
      $appStatus = $appRes.Output.Trim()
      Write-Host ("Verified active app host {0} via 127.0.0.1:{1} -> HTTP {2}" -f $appHost, $appGwPort, $appStatus)
      if ($appRes.ExitCode -ne 0 -or $appStatus -in @('', '000', '502', '503', '504')) {
        Write-Warning ("Active application host {0} returned unexpected status '{1}' after upgrade; inspect app-gateway and container health." -f $appHost, $appStatus)
      }
    }
  }

  Write-Host "Local upgrade completed cleanly."
}
catch {
  $failureMessage = $_.Exception.Message
  if ($script:LastNativeExitCode -gt 0) {
    $failureCode = $script:LastNativeExitCode
  }
  if ($writersQuiesced -and -not $migrationStarted) {
    Write-Warning "Upgrade aborted before applying schema migrations. Restoring api and worker services..."
    Invoke-NativeChecked -Bin $DockerBin -Arguments @(
      'compose', '--env-file', $envDevFile, '-f', $composeFile,
      'up', '-d', '--no-deps', 'api', 'worker'
    ) -AllowFailure | Out-Null
  }
  elseif ($migrationStarted) {
    Write-Warning ("Upgrade failed after migration execution started. Inspect database state and verified backup archive before restarting writers: {0}" -f $hostArchive)
  }
}
finally {
  if ($lockWriter) {
    $script:InsideApplyTransaction = $true
try { $lockWriter.Dispose() } catch {}
  }
  if ($lockHandle) {
    $script:InsideApplyTransaction = $true
try { $lockHandle.Dispose() } catch {}
  }
  if (-not $DryRun -and (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
    Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
  }
  $script:InsideApplyTransaction = $false
}

if ($null -ne $failureMessage) {
  Fail-Upgrade $failureMessage $failureCode
}
