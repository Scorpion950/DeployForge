import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(import.meta.dirname, '../..');
const scriptPath = path.join(repoRoot, 'scripts', 'setup', 'upgrade-local.ps1');
const migrationsRoot = path.join(repoRoot, 'packages', 'database', 'prisma', 'migrations');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

function normalizeOutput(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-upg test space-'));
  const backupRoot = path.join(tmpDir, 'backup dir with spaces');
  const logFile = path.join(tmpDir, 'cmd-calls.log');

  const mockPayload = 'mock-binary-dump';
  const mockPayloadSha = crypto.createHash('sha256').update(mockPayload).digest('hex');

  const mockDockerCmd = path.join(tmpDir, 'mock-docker.cmd');
  const mockDockerJs = path.join(tmpDir, 'mock-docker.mjs');
  const mockCurlCmd = path.join(tmpDir, 'mock-curl.cmd');
  const mockCurlJs = path.join(tmpDir, 'mock-curl.mjs');

  fs.writeFileSync(
    mockDockerJs,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
const usesSh = args.includes('sh');
let stdinBuf = Buffer.alloc(0);
if (usesSh) {
  stdinBuf = fs.readFileSync(0);
  if (stdinBuf.includes(0x0d)) {
    console.error('TEST_ERROR: CR (0x0d) byte found in stdin script');
    process.exit(90);
  }
  if (stdinBuf.length >= 3 && stdinBuf[0] === 0xef && stdinBuf[1] === 0xbb && stdinBuf[2] === 0xbf) {
    console.error('TEST_ERROR: UTF-8 BOM found in stdin script');
    process.exit(91);
  }
}
const stdinText = stdinBuf.toString('utf8');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinText }) + '\\n');
const full = args.join(' ') + ' ' + stdinText;

if (args.includes('ps') && args.includes('-q')) {
  if (args.includes('app-gateway')) {
    console.log('mock-app-gateway-id');
  } else {
    console.log('mock-pg-container-id');
  }
  process.exit(0);
}
if (full.includes('FROM _prisma_migrations')) {
  if (process.env.MOCK_FAILED_MIGRATION === '1') {
    console.log('0001_init,t\\n0013_bad,f');
  } else if (process.env.MOCK_AFTER_MIGRATE === '1' || fs.existsSync(${JSON.stringify(path.join(tmpDir, '.migrated'))})) {
    const migs = fs.readdirSync(${JSON.stringify(migrationsRoot)}, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(${JSON.stringify(migrationsRoot)} + '/' + d.name + '/migration.sql'))
      .map((d) => d.name + ',t');
    console.log(migs.join('\\n'));
  } else {
    console.log('0001_init,t\\n0012_aws_application_deployment,t');
  }
  process.exit(0);
}
if (full.includes('FROM deployment_runs')) {
  console.log(process.env.MOCK_ACTIVE_COUNT || '0');
  process.exit(0);
}
if (full.includes('FROM application_runtimes')) {
  console.log('demo-sample-app-6a337ed4.localhost');
  process.exit(0);
}
if (args.includes('find') && args.includes('/repo/packages/database/prisma/migrations')) {
  const dirs = fs.readdirSync(${JSON.stringify(migrationsRoot)}, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(${JSON.stringify(migrationsRoot)} + '/' + d.name + '/migration.sql'))
    .map((d) => '/repo/packages/database/prisma/migrations/' + d.name + '/migration.sql')
    .sort();
  console.log(dirs.join('\\n'));
  process.exit(0);
}
if (full.includes('pg_dump')) {
  if (process.env.MOCK_BACKUP_FAIL === '1') {
    console.error('pg_dump simulated error');
    process.exit(2);
  }
  if (process.env.MOCK_SHA_MISMATCH === '1') {
    console.log('${'deadbeef'.repeat(8)}');
  } else {
    console.log(${JSON.stringify(mockPayloadSha)});
  }
  process.exit(0);
}
if (args.includes('cp')) {
  const dst = args[args.length - 1];
  const parent = dst.slice(0, Math.max(dst.lastIndexOf('\\\\'), dst.lastIndexOf('/')));
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(dst, ${JSON.stringify(mockPayload)});
  process.exit(0);
}
if (args.includes('run') && args.includes('--no-deps') && args[args.length - 1] === 'migrate') {
  fs.writeFileSync(${JSON.stringify(path.join(tmpDir, '.migrated'))}, '1');
  process.exit(0);
}
process.exit(0);
`,
  );

  fs.writeFileSync(
    mockCurlJs,
    `
const args = process.argv.slice(2);
const target = args[args.length - 1] || '';
if (args.includes('-sSI')) {
  console.log("HTTP/1.1 200 OK\\r\\nContent-Security-Policy: default-src 'self'\\r\\n");
  process.exit(0);
}
if (target.includes('/api/v1/notifications/stream')) {
  console.log('401');
  process.exit(0);
}
console.log('200');
process.exit(0);
`,
  );

  fs.writeFileSync(mockDockerCmd, `@echo off\r\nnode "${mockDockerJs}" %*\r\n`);
  fs.writeFileSync(mockCurlCmd, `@echo off\r\nnode "${mockCurlJs}" %*\r\n`);

  try {
    // 1. Dry-run preflight & dry-run apply both work cleanly with spaces in BackupRoot
    const res1 = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Mode',
        'Preflight',
        '-BackupRoot',
        backupRoot,
        '-DryRun',
        '-DockerBin',
        mockDockerCmd,
        '-CurlBin',
        mockCurlCmd,
      ],
      { cwd: repoRoot },
    );
    assert(
      normalizeOutput(res1.stdout).includes(
        'pendingMigrations=[0013_blue_green_rollback_webhooks, 0014_security_audit_monitoring_cloudwatch]',
      ),
      `Preflight should report pending 0013 & 0014, got: ${res1.stdout}`,
    );

    const dryApply = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Mode',
        'Apply',
        '-BackupRoot',
        backupRoot,
        '-DryRun',
        '-DockerBin',
        mockDockerCmd,
        '-CurlBin',
        mockCurlCmd,
      ],
      { cwd: repoRoot },
    );
    assert(
      normalizeOutput(dryApply.stdout).includes('Local upgrade completed cleanly.'),
      `DryRun Apply should succeed cleanly, got: ${dryApply.stdout}`,
    );

    // 2. Failed migration entry aborts Preflight (non-zero, explicit error ID/reason, no migration execution)
    let failedAborted = false;
    let failedExitCode = 0;
    let failedMsg = '';
    fs.writeFileSync(logFile, '');
    try {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-Mode',
          'Preflight',
          '-BackupRoot',
          backupRoot,
          '-DockerBin',
          mockDockerCmd,
        ],
        { cwd: repoRoot, env: { ...process.env, MOCK_FAILED_MIGRATION: '1' } },
      );
    } catch (err) {
      failedAborted = true;
      failedExitCode = typeof err?.code === 'number' ? err.code : 1;
      failedMsg = `${err?.stderr || ''}\n${err?.stdout || ''}`;
    }
    const normalizedFailedMsg = normalizeOutput(failedMsg);
    assert(
      failedAborted && failedExitCode !== 0,
      `Failed entry in _prisma_migrations must exit non-zero, got code=${failedExitCode} output=${failedMsg}`,
    );
    assert(
      normalizedFailedMsg.includes('DF_UPG_FAILED_MIGRATIONS') &&
        /failed or rolled-back entry\(ies\) in _prisma_migrations/i.test(normalizedFailedMsg),
      `Failed entry in _prisma_migrations must abort upgrade explicitly, got: ${failedMsg}`,
    );
    const failedPreflightCalls = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line).args.join(' '));
    assert(
      !failedPreflightCalls.some((c) => c.includes('migrate') || c.includes('stop ') || c.includes('build ')),
      `Failed preflight must not trigger build, writer stop, or migrate deploy. log=${failedPreflightCalls.join(' | ')}`,
    );

    // 2b. Focused regression coverage for narrow terminal PowerShell 5.1 line-wrapping & CRLF formatting
    const wrappedPs5Error = [
      'Fail-Upgrade : [DF_UPG_FAILED_MIGRATIONS] Detected 1 failed or',
      'rolled-back entry(ies) in',
      '_prisma_migrations. Resolve manually',
      'before upgrading.',
      'At E:\\My Projects\\DeployForge\\scripts\\setup\\upgrade-local.ps1:310 char:5',
      '+     Fail-Upgrade "[DF_UPG_FAILED_MIGRATIONS] Detected $failedCount fa ...',
    ].join('\r\n');
    const normalizedWrapped = normalizeOutput(wrappedPs5Error);
    assert(
      normalizedWrapped.includes('DF_UPG_FAILED_MIGRATIONS') &&
        /failed or rolled-back entry\(ies\) in _prisma_migrations/i.test(normalizedWrapped),
      `Wrapped PowerShell 5.1 error output must normalize across CRLF line breaks, got: ${normalizedWrapped}`,
    );
    const realWrapped = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "function Fail-Upgrade { param([string]$m) Write-Error $m }; (Fail-Upgrade '[DF_UPG_FAILED_MIGRATIONS] Detected 1 failed or rolled-back entry(ies) in _prisma_migrations. Resolve manually before upgrading.' 2>&1 | Out-String -Width 50); exit 0",
      ],
      { cwd: repoRoot },
    );
    const normalizedRealWrapped = normalizeOutput(realWrapped.stdout);
    assert(
      normalizedRealWrapped.includes('DF_UPG_FAILED_MIGRATIONS') &&
        /failed or rolled-back entry\(ies\) in _prisma_migrations/i.test(normalizedRealWrapped),
      `Real 50-column Out-String wrapped PowerShell error must match cleanly, got: ${realWrapped.stdout}`,
    );

    // 3. Backup SHA mismatch aborts Apply BEFORE migrate deploy, restores quiesced api & worker, and deletes upgrade.lock
    let backupMismatchAborted = false;
    let backupMismatchExitCode = 0;
    let applyErrOutput = '';
    try {
      fs.writeFileSync(logFile, '');
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-Mode',
          'Apply',
          '-BackupRoot',
          backupRoot,
          '-DockerBin',
          mockDockerCmd,
          '-CurlBin',
          mockCurlCmd,
        ],
        { cwd: repoRoot, env: { ...process.env, MOCK_SHA_MISMATCH: '1' } },
      );
    } catch (err) {
      backupMismatchAborted = true;
      backupMismatchExitCode = typeof err?.code === 'number' ? err.code : 1;
      applyErrOutput = `${err?.stderr || ''}\n${err?.stdout || ''}`;
    }
    const normalizedApplyErr = normalizeOutput(applyErrOutput);
    assert(
      backupMismatchAborted && backupMismatchExitCode !== 0,
      'SHA-256 mismatch between container and host must abort Apply with non-zero exit',
    );
    assert(
      normalizedApplyErr.includes('DF_UPG_BACKUP_SHA_MISMATCH') &&
        /Backup SHA-256 verification failed/i.test(normalizedApplyErr),
      `Expected explicit backup SHA-256 mismatch reason, got: ${applyErrOutput}`,
    );
    assert(!applyErrOutput.includes('TEST_ERROR: CR'), `No CRLF byte may reach Linux stdin: ${applyErrOutput}`);
    assert(!fs.existsSync(path.join(backupRoot, 'upgrade.lock')), 'upgrade.lock must be cleaned up on failure');

    const abortRecords = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const abortCalls = abortRecords.map((r) => r.args.join(' '));
    assert(
      !abortCalls.some((c) => c.endsWith('run --rm --no-deps migrate')),
      `migrate deploy must NOT execute when backup check fails. log=${abortCalls.join(' | ')}`,
    );
    assert(
      abortCalls.some((c) => c.includes('build migrate runtime-runner api worker web')),
      `Images must build before quiescing. log=${abortCalls.join(' | ')}`,
    );
    const findIdx = abortCalls.findIndex((c) => c.includes('--entrypoint find migrate'));
    const stopIdx = abortCalls.findIndex((c) => c.endsWith('stop api worker'));
    assert(findIdx >= 0 && stopIdx > findIdx, 'migrate image migration.sql check must use direct --entrypoint find before quiescing writers');
    assert(
      abortCalls.some((c) => c.endsWith('up -d --no-deps api worker')),
      `api and worker must be restored if Apply aborts before migrate deploy. log=${abortCalls.join(' | ')}`,
    );

    // 4. Full happy Apply path with spaces in BackupRoot, strict LF+UTF8 stdin, matching SHA-256, and lock cleanup
    fs.writeFileSync(logFile, '');
    const applyOk = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-Mode',
        'Apply',
        '-BackupRoot',
        backupRoot,
        '-DockerBin',
        mockDockerCmd,
        '-CurlBin',
        mockCurlCmd,
      ],
      { cwd: repoRoot },
    );
    const normalizedApplyOk = normalizeOutput(applyOk.stdout);
    assert(normalizedApplyOk.includes('Verified 14 migration(s) in built migrate image'), `Expected 14 migrations verified: ${applyOk.stdout}`);
    assert(normalizedApplyOk.includes('Local upgrade completed cleanly.'), `Expected clean completion: ${applyOk.stdout}`);
    assert(!fs.existsSync(path.join(backupRoot, 'upgrade.lock')), 'upgrade.lock must be cleaned up on success');

    const okRecords = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const okCalls = okRecords.map((r) => r.args.join(' '));
    const backupRecord = okRecords.find((r) => r.stdinText.includes('pg_dump'));
    assert(backupRecord && backupRecord.args.includes('-s') && !backupRecord.stdinText.includes('\r'), 'pg_dump sh -s script must use strict LF line endings');
    assert(okCalls.some((c) => c.endsWith('run --rm --no-deps migrate')), 'migrate deploy should run once on pending migrations');
    assert(okCalls.some((c) => c.includes('up -d --no-deps --wait --wait-timeout 120 runtime-runner api worker web')), 'runtime services should be recreated with --wait');
    assert(okCalls.some((c) => c.endsWith('exec -T gateway nginx -t')), 'gateway nginx -t must execute');
    assert(okCalls.some((c) => c.endsWith('exec -T app-gateway nginx -t')), 'app-gateway nginx -t must execute without recreating app-gateway');
    assert(!okCalls.some((c) => c.includes('--force-recreate app-gateway')), 'app-gateway must never be force-recreated during control-plane upgrade');

    console.log('upgrade-script.test.mjs: all assertions passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
