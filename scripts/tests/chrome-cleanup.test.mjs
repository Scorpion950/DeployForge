import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CleanupError,
  removeDirectoryWithRetries,
  runWithBrowserCleanup,
  shutdownAndCleanupChrome,
} from '../acceptance/chrome-lifecycle.mjs';

async function testRetryOnTransientWindowsLocks() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-chrome-accept-test-retry-'));
  const transientCodes = ['EPERM', 'EBUSY', 'ENOTEMPTY'];
  let calls = 0;

  const result = await removeDirectoryWithRetries(tmpDir, {
    maxAttempts: 5,
    initialDelayMs: 5,
    maxDelayMs: 20,
    rmImpl: (dir, opts) => {
      calls += 1;
      if (calls <= transientCodes.length) {
        const err = new Error(`Simulated ${transientCodes[calls - 1]}`);
        err.code = transientCodes[calls - 1];
        throw err;
      }
      fs.rmSync(dir, opts);
    },
  });

  assert.equal(result.removed, true);
  assert.equal(result.attempts, 4);
  assert.equal(fs.existsSync(tmpDir), false);
}

async function testExhaustedRetriesThrowsCleanupError() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-chrome-accept-test-fail-'));
  let calls = 0;

  try {
    await assert.rejects(
      () =>
        removeDirectoryWithRetries(tmpDir, {
          maxAttempts: 3,
          initialDelayMs: 5,
          maxDelayMs: 10,
          rmImpl: () => {
            calls += 1;
            const err = new Error('Still locked');
            err.code = 'EPERM';
            throw err;
          },
        }),
      (err) => {
        assert.ok(err instanceof CleanupError);
        assert.match(err.message, /after 3 attempts \(EPERM\)/);
        return true;
      },
    );
    assert.equal(calls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testRefusesNonScopedPersonalProfileDirs() {
  const fakePersonalDir = path.join(os.tmpdir(), 'Default');
  await assert.rejects(
    () =>
      removeDirectoryWithRetries(fakePersonalDir, {
        maxAttempts: 1,
      }),
    (err) => err instanceof CleanupError && /Refusing/.test(err.message),
  );

  await assert.rejects(
    () =>
      shutdownAndCleanupChrome({
        userDataDir: fakePersonalDir,
      }),
    (err) => err instanceof CleanupError && /Refusing/.test(err.message),
  );
}

async function testPrimaryErrorIsNotMaskedByCleanupFailure() {
  await assert.rejects(
    () =>
      runWithBrowserCleanup(
        async () => {
          throw new Error('Primary browser assertion failed');
        },
        async () => {
          throw new CleanupError('Simulated EPERM during cleanup');
        },
      ),
    (err) => {
      assert.ok(err instanceof AggregateError);
      assert.equal(err.errors[0].message, 'Primary browser assertion failed');
      assert.equal(err.errors[1].message, 'Simulated EPERM during cleanup');
      return true;
    },
  );

  await assert.rejects(
    () =>
      runWithBrowserCleanup(
        async () => 'ok',
        async () => {
          throw new CleanupError('Cleanup only failure');
        },
      ),
    (err) => err instanceof CleanupError && err.message === 'Cleanup only failure',
  );
}

async function testGracefulShutdownAndSubprocessFileLockCleanup() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-chrome-accept-test-proc-'));
  const lockFile = path.join(tmpDir, 'lockfile');

  // Subprocess opens an exclusive file handle inside tmpDir and exits gracefully when stdin closes
  // (or remains open up to 10s unless shutdown kills ONLY this test's spawned PID/tree).
  const childScript = `
    const fs = require('fs');
    const fd = fs.openSync(${JSON.stringify(lockFile)}, 'w');
    fs.writeSync(fd, 'locked');
    process.stdin.resume();
    process.stdin.on('end', () => {
      setTimeout(() => { fs.closeSync(fd); process.exit(0); }, 150);
    });
  `;
  const child = spawn(process.execPath, ['-e', childScript], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });

  // Wait briefly for lockfile creation
  for (let i = 0; i < 30 && !fs.existsSync(lockFile); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(lockFile), 'Subprocess must create lockfile inside scoped temp dir');

  let browserCloseCalled = false;
  const result = await shutdownAndCleanupChrome({
    ws: null,
    sendBrowserClose: async () => {
      browserCloseCalled = true;
      child.stdin.end();
    },
    chrome: child,
    userDataDir: tmpDir,
    graceTimeoutMs: 2000,
  });

  assert.equal(browserCloseCalled, true);
  assert.equal(result.removed, true);
  assert.equal(fs.existsSync(tmpDir), false);
}

async function main() {
  await testRetryOnTransientWindowsLocks();
  await testExhaustedRetriesThrowsCleanupError();
  await testRefusesNonScopedPersonalProfileDirs();
  await testPrimaryErrorIsNotMaskedByCleanupFailure();
  await testGracefulShutdownAndSubprocessFileLockCleanup();
  console.log('chrome-cleanup.test.mjs: all assertions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
