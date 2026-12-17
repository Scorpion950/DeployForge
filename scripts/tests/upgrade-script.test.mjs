import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(import.meta.dirname, '../..');
const scriptPath = path.join(repoRoot, 'scripts', 'setup', 'upgrade-local.ps1');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-upg test space-'));
  const backupRoot = path.join(tmpDir, 'backup dir');
  const logFile = path.join(tmpDir, 'cmd-calls.log');

  // Mock node-based docker & curl shims so we test path quoting, command ordering, and fail-closed checks
  const mockDockerCmd = path.join(tmpDir, 'mock-docker.cmd');
  const mockDockerJs = path.join(tmpDir, 'mock-docker.mjs');
  const mockCurlCmd = path.join(tmpDir, 'mock-curl.cmd');

  fs.writeFileSync(
    mockDockerJs,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinData = args.includes('sh') ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + (stdinData ? ' :: ' + stdinData.trim() : '') + '\\n');
const full = args.join(' ') + ' ' + stdinData;
if (args.includes('ps') && args.includes('-q')) {
  console.log('mock-pg-container-id');
  process.exit(0);
}
if (full.includes('FROM _prisma_migrations')) {
  if (process.env.MOCK_FAILED_MIGRATION === '1') {
    console.log('0001_init,t\\n0013_bad,f');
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
if (full.includes('ls -1 /repo/packages/database/prisma/migrations')) {
  const migs = fs.readdirSync(${JSON.stringify(path.join(repoRoot, 'packages/database/prisma/migrations'))}).sort();
  console.log(migs.join('\\n'));
  process.exit(0);
}
if (full.includes('pg_dump')) {
  if (process.env.MOCK_BACKUP_FAIL === '1') {
    console.error('pg_dump simulated error');
    process.exit(2);
  }
  console.log('deadbeef'.repeat(8));
  process.exit(0);
}
if (args.includes('cp')) {
  const dst = args[args.length - 1];
  fs.mkdirSync(${JSON.stringify(backupRoot)}, { recursive: true });
  const parent = dst.slice(0, Math.max(dst.lastIndexOf('\\\\'), dst.lastIndexOf('/')));
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(dst, 'mock-binary-dump');
  process.exit(0);
}
process.exit(0);
`,
  );
  fs.writeFileSync(mockDockerCmd, `@echo off\r\nnode "${mockDockerJs}" %*\r\n`);
  fs.writeFileSync(mockCurlCmd, `@echo off\r\necho Content-Security-Policy: default-src 'self'\r\n`);

  try {
    // 1. Dry-run preflight works cleanly with spaces in backup path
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
    assert(res1.stdout.includes('pendingMigrations=[0013_blue_green_rollback_webhooks, 0014_security_audit_monitoring_cloudwatch]'), 'Preflight reports pending 0013 & 0014');

    // 2. Failed migration entry aborts Preflight (non-zero with explicit failed entry reason)
    let failedAborted = false;
    let failedMsg = '';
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
      failedMsg = `${err?.stderr || ''}${err?.stdout || ''}`;
    }
    assert(failedAborted && failedMsg.includes('failed or rolled-back entry'), `Failed entry in _prisma_migrations must abort upgrade explicitly, got: ${failedMsg}`);

    // 3. Backup SHA mismatch aborts Apply before running migrate deploy
    let backupMismatchAborted = false;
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
        { cwd: repoRoot },
      );
    } catch (err) {
      backupMismatchAborted = true;
      applyErrOutput = `${err?.stderr || ''}\n${err?.stdout || ''}`;
    }
    assert(backupMismatchAborted, 'SHA-256 mismatch between container and host must abort Apply');
    const callsBeforeAbort = fs.readFileSync(logFile, 'utf8');
    assert(!callsBeforeAbort.includes('run --rm --no-deps migrate'), `migrate deploy must NOT execute when backup check fails. log=${callsBeforeAbort} err=${applyErrOutput}`);
    assert(callsBeforeAbort.includes('build migrate runtime-runner api worker web'), `Images must build before quiescing. log=${callsBeforeAbort} err=${applyErrOutput}`);
    assert(callsBeforeAbort.indexOf('stop api worker') > callsBeforeAbort.indexOf('ls -1 /repo/packages/database/prisma/migrations'), 'migrate image contents must be inspected before quiescing writers');

    console.log('upgrade-script.test.mjs: all assertions passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
