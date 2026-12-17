import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const MODE = argValue('--mode', 'sample');
const RUNS = Math.max(1, Number(argValue('--runs', MODE === 'repeated' ? '3' : '1')));
const API_URL = argValue('--api-url', 'http://localhost:8081').replace(/\/+$/, '');
const APP_URL = argValue('--app-url', '');
const APP_HOST = argValue('--app-host', '');
const PROBE_COUNT = Math.min(200, Math.max(5, Number(argValue('--probes', MODE === 'repeated' ? '40' : '15'))));
const PROBE_INTERVAL_MS = Math.max(100, Number(argValue('--interval-ms', '250')));
const CACHE_MODE = argValue('--cache-mode', 'existing');

function percentile(sorted, q) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function cmdVersion(bin, args) {
  try {
    const res = await execFileAsync(bin, args, { timeout: 5000 });
    return res.stdout.trim();
  } catch {
    return 'unavailable';
  }
}

async function measureApiReadinessLatency() {
  const samplesMs = [];
  let errorCount = 0;
  for (let i = 0; i < RUNS * 5; i += 1) {
    const start = performance.now();
    try {
      const res = await fetch(`${API_URL}/api/v1/health/ready`, {
        signal: AbortSignal.timeout(3000),
      });
      const elapsed = performance.now() - start;
      samplesMs.push(Number(elapsed.toFixed(2)));
      if (!res.ok) errorCount += 1;
    } catch {
      errorCount += 1;
      samplesMs.push(Number((performance.now() - start).toFixed(2)));
    }
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    sampleCount: samplesMs.length,
    errorCount,
    errorRatePercent: Number(((errorCount / samplesMs.length) * 100).toFixed(2)),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    rawSamplesMs: samplesMs,
  };
}

function probeUrl(targetUrl, hostHeader, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(
      parsed,
      {
        method: 'GET',
        headers: hostHeader ? { Host: hostHeader } : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 400,
            releaseMarker:
              typeof res.headers['x-deployforge-release'] === 'string'
                ? res.headers['x-deployforge-release']
                : null,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}

async function measureAppProbes() {
  if (!APP_URL) {
    return {
      status: 'pending',
      reason: 'Pass --app-url http://127.0.0.1:8083 --app-host <hostname>.localhost to measure routed availability probes.',
    };
  }
  const samples = [];
  let failedCount = 0;
  let maxOutageMs = 0;
  let currentOutageStart = null;
  for (let i = 0; i < PROBE_COUNT; i += 1) {
    const ts = Date.now();
    const start = performance.now();
    try {
      const res = await probeUrl(APP_URL, APP_HOST, 2000);
      const ok = res.ok;
      const ms = Number((performance.now() - start).toFixed(2));
      samples.push({
        observedAt: new Date(ts).toISOString(),
        ok,
        status: res.status,
        releaseMarker: res.releaseMarker,
        durationMs: ms,
      });
      if (!ok) {
        failedCount += 1;
        currentOutageStart = currentOutageStart ?? ts;
        maxOutageMs = Math.max(maxOutageMs, ts - currentOutageStart);
      } else {
        currentOutageStart = null;
      }
    } catch {
      failedCount += 1;
      currentOutageStart = currentOutageStart ?? ts;
      maxOutageMs = Math.max(maxOutageMs, ts - currentOutageStart);
      samples.push({
        observedAt: new Date(ts).toISOString(),
        ok: false,
        status: 0,
        releaseMarker: null,
        durationMs: Number((performance.now() - start).toFixed(2)),
      });
    }
    if (i + 1 < PROBE_COUNT) {
      await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS));
    }
  }
  return {
    status: 'measured',
    probeCount: samples.length,
    probeIntervalMs: PROBE_INTERVAL_MS,
    failedProbes: failedCount,
    observedOutageWindowMs: maxOutageMs,
    note: 'Zero failed probes proves availability only at discrete sample timestamps within interval granularity.',
    rawSamples: samples,
  };
}

async function main() {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const outDir = path.join(repoRoot, '.local-secrets', 'benchmarks');
  fs.mkdirSync(outDir, { recursive: true });

  const [gitRevision, dockerVersion] = await Promise.all([
    cmdVersion('git', ['rev-parse', 'HEAD']),
    cmdVersion('docker', ['--version']),
  ]);

  const cpuInfo = os.cpus();
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode: MODE,
    runs: RUNS,
    cacheCondition: CACHE_MODE,
    gitRevision,
    software: {
      node: process.version,
      docker: dockerVersion,
      platform: `${os.platform()} ${os.release()}`,
    },
    hardware: {
      cpuModel: cpuInfo[0]?.model || 'unknown',
      logicalCores: cpuInfo.length,
      totalMemoryMiB: Math.round(os.totalmem() / (1024 * 1024)),
    },
    measurements: {
      apiReadiness: await measureApiReadinessLatency(),
      routedAvailabilityProbes: await measureAppProbes(),
      sequentialVsConcurrentDeployments: 'pending (requires authorized project build/deploy opt-in)',
      coldVsWarmBuild: 'pending (requires isolated BuildKit cache measurement run)',
      workerRecoveryLatency: 'pending (measured separately by disposable failure drill)',
      awsProvisionAndCosts: 'pending (AWS external acceptance not authorized in offline mode)',
    },
    limitations: [
      'Local Docker Desktop hardware metrics reflect host Desktop VM resource ceilings rather than AWS c7i-flex.large or t3.micro hardware.',
      'Periodic availability probing detects outages longer than one probe interval; discrete zero-failure results do not claim mathematical zero-downtime.',
      'Shared BuildKit and Trivy caches were not pruned.',
    ],
  };

  const outFile = path.join(outDir, `bench-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 6)}.json`);
  fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ok: true, outputPath: outFile, apiReadiness: report.measurements.apiReadiness, routedAvailabilityProbes: { status: report.measurements.routedAvailabilityProbes.status } }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
