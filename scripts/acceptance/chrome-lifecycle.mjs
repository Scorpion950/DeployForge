import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const RETRYABLE_RM_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EMFILE']);

export class CleanupError extends Error {
  constructor(message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CleanupError';
  }
}

export function resolveChromeBinary(preferredPath = process.env.CHROME_PATH) {
  const candidates = [
    preferredPath,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : null,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return preferredPath || candidates[0];
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : null;
      server.close((err) => {
        if (err) reject(err);
        else if (!port) reject(new Error('Failed to allocate free loopback port.'));
        else resolve(port);
      });
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function waitForProcessExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const onExit = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

export async function closeWebSocketGracefully(ws, timeoutMs = 1500) {
  if (!ws) return;
  if (ws.readyState === WebSocket.CLOSED) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    ws.addEventListener('close', finish, { once: true });
    ws.addEventListener('error', finish, { once: true });
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      } else {
        finish();
      }
    } catch {
      finish();
    }
  });
}

function assertScopedTempDir(userDataDir) {
  const base = path.basename(String(userDataDir || ''));
  if (!base.startsWith('df-chrome-accept-')) {
    throw new CleanupError(
      `Refusing to terminate processes or delete non-test profile directory: "${userDataDir}"`,
    );
  }
}

export async function terminateScopedWindowsProcesses({ pid, userDataDir }) {
  assertScopedTempDir(userDataDir);
  if (process.platform !== 'win32') return;

  if (Number.isInteger(pid) && pid > 0) {
    try {
      await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // Process may already have exited; still check child processes anchored on userDataDir.
    }
  }

  const normalizedDir = path.resolve(userDataDir).replace(/'/g, "''");
  const psScript = [
    `$needle = '${normalizedDir}'`,
    '$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }',
    'foreach ($p in $procs) {',
    '  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}',
    '}',
  ].join('; ');

  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: 5000 },
    );
  } catch {
    // Best-effort process cleanup; removeDirectoryWithRetries enforces final directory removal.
  }
}

export async function removeDirectoryWithRetries(
  targetDir,
  {
    maxAttempts = 12,
    initialDelayMs = 100,
    maxDelayMs = 1000,
    rmImpl = fs.rmSync,
    existsImpl = fs.existsSync,
  } = {},
) {
  assertScopedTempDir(targetDir);
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      rmImpl(targetDir, { recursive: true, force: true });
      if (!existsImpl(targetDir)) {
        return { removed: true, attempts: attempt };
      }
      lastErr = new Error(`Directory still exists after removal attempt ${attempt}: ${targetDir}`);
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (!RETRYABLE_RM_CODES.has(code)) {
        throw new CleanupError(
          `Failed to remove Chrome temporary profile "${targetDir}" (${code || 'UNKNOWN'}): ${err.message}`,
          err,
        );
      }
    }

    if (attempt < maxAttempts) {
      const delayMs = Math.min(maxDelayMs, Math.round(initialDelayMs * 1.5 ** (attempt - 1)));
      await wait(delayMs);
    }
  }

  throw new CleanupError(
    `Failed to remove Chrome temporary profile "${targetDir}" after ${maxAttempts} attempts (${lastErr?.code || 'LOCKED'}): ${lastErr?.message || 'Unknown error'}`,
    lastErr,
  );
}

export async function shutdownAndCleanupChrome({
  ws = null,
  sendBrowserClose = null,
  chrome = null,
  userDataDir,
  graceTimeoutMs = 5000,
  retryOptions = {},
  terminateScopedProcessesImpl = terminateScopedWindowsProcesses,
  removeDirImpl = removeDirectoryWithRetries,
} = {}) {
  assertScopedTempDir(userDataDir);

  if (typeof sendBrowserClose === 'function') {
    try {
      await Promise.race([sendBrowserClose(), wait(1500)]);
    } catch {
      // Fall through to WebSocket close and OS termination if CDP channel already closed.
    }
  }

  await closeWebSocketGracefully(ws, 1500);

  let exited = await waitForProcessExit(chrome, graceTimeoutMs);
  if (!exited && chrome && chrome.exitCode === null) {
    try {
      chrome.kill('SIGTERM');
    } catch {
      // ignore if already gone
    }
    exited = await waitForProcessExit(chrome, 1200);
  }

  if (process.platform === 'win32') {
    if (!exited || (chrome && chrome.pid)) {
      await terminateScopedProcessesImpl({ pid: chrome?.pid, userDataDir });
      await waitForProcessExit(chrome, 1500);
    }
  } else if (!exited && chrome && chrome.exitCode === null) {
    try {
      chrome.kill('SIGKILL');
    } catch {
      // ignore if already gone
    }
    await waitForProcessExit(chrome, 1500);
  }

  return removeDirImpl(userDataDir, retryOptions);
}

export async function runWithBrowserCleanup(testFn, cleanupFn) {
  let result;
  let testError = null;
  let cleanupError = null;

  try {
    result = await testFn();
  } catch (err) {
    testError = err instanceof Error ? err : new Error(String(err));
  } finally {
    try {
      await cleanupFn();
    } catch (err) {
      cleanupError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (testError && cleanupError) {
    const combined = new AggregateError(
      [testError, cleanupError],
      `Browser test failed: ${testError.message} | Cleanup also failed: ${cleanupError.message}`,
    );
    throw combined;
  }
  if (testError) {
    throw testError;
  }
  if (cleanupError) {
    throw cleanupError;
  }
  return result;
}
