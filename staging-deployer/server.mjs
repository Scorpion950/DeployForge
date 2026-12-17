import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  REQUIRED_RELEASE_COMPONENTS,
  buildImmutableImageRef,
  computeConfigBundleInfo,
  computeMigrationRange,
  validateReleaseManifest,
} from '../scripts/release/release-manifest.mjs';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.STAGING_DEPLOYER_PORT || 4030);
const REPO_ROOT = path.resolve(process.env.DEPLOYFORGE_REPO_ROOT || path.resolve(import.meta.dirname, '..'));
const COMPOSE_FILE = path.join(REPO_ROOT, 'compose.staging.yaml');
const ENV_FILE = path.join(REPO_ROOT, '.env.staging');
const MANIFEST_STATE_DIR = path.resolve(
  process.env.STAGING_MANIFEST_STATE_DIR || path.join(REPO_ROOT, '.local-secrets', 'staging', 'manifests'),
);
const BACKUP_DIR = path.resolve(
  process.env.STAGING_BACKUP_DIR || path.join(REPO_ROOT, '.local-secrets', 'staging', 'backups'),
);
const TOKEN_FILE = (
  process.env.STAGING_DEPLOYER_TOKEN_FILE || '/run/secrets/jenkins/staging_deployer_token'
).trim();
const REGISTRY_PULL_HOST = (process.env.STAGING_REGISTRY_PULL_HOST || '127.0.0.1:5050').trim();
const STAGING_GATEWAY_URL = (process.env.STAGING_GATEWAY_URL || 'http://127.0.0.1:9081').trim();
const STAGING_GATEWAY_PORT = Number(process.env.STAGING_GATEWAY_PORT || 9081);

let promotionInFlight = false;

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function loadToken() {
  if (TOKEN_FILE) {
    try {
      const value = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (value) return value;
    } catch {
      // Fallback to env below
    }
  }
  return (process.env.STAGING_DEPLOYER_TOKEN || '').trim();
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function composeEnvFromManifest(manifest, baseEnv = process.env) {
  const img = manifest.images;
  return {
    ...baseEnv,
    COMPOSE_PROJECT_NAME: 'deployforge-platform-staging',
    STAGING_GATEWAY_PORT: String(STAGING_GATEWAY_PORT),
    DF_IMAGE_MIGRATE: buildImmutableImageRef(REGISTRY_PULL_HOST, img.migrate),
    DF_IMAGE_API: buildImmutableImageRef(REGISTRY_PULL_HOST, img.api),
    DF_IMAGE_WORKER: buildImmutableImageRef(REGISTRY_PULL_HOST, img.worker),
    DF_IMAGE_WEB: buildImmutableImageRef(REGISTRY_PULL_HOST, img.web),
    DF_IMAGE_RUNTIME_RUNNER: buildImmutableImageRef(REGISTRY_PULL_HOST, img['runtime-runner']),
    DF_IMAGE_SMOKE_RUNNER: buildImmutableImageRef(REGISTRY_PULL_HOST, img['smoke-runner']),
  };
}

async function execCommand(bin, args, options = {}) {
  return execFileAsync(bin, args, {
    cwd: REPO_ROOT,
    timeout: options.timeoutMs || 180_000,
    maxBuffer: 8 * 1024 * 1024,
    env: options.env || process.env,
  });
}

async function composeCmd(args, env, timeoutMs = 180_000) {
  return execCommand(
    'docker',
    ['compose', '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args],
    { env, timeoutMs },
  );
}

async function backupStagingDatabase(env) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const pgCheck = await composeCmd(['ps', '-q', 'postgres'], env, 15_000).catch(() => ({ stdout: '' }));
  if (!pgCheck.stdout.trim()) {
    return { skipped: true, reason: 'Fresh staging postgres database not started yet.' };
  }

  let pgReady = false;
  for (let i = 0; i < 20; i += 1) {
    try {
      await composeCmd(
        ['exec', '-T', 'postgres', 'sh', '-c', 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
        env,
        10_000,
      );
      pgReady = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!pgReady) {
    throw new Error('Staging postgres did not become ready before pre-migration backup.');
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpInside = `/tmp/df-staging-${stamp}.dump`;
  const hostOut = path.join(BACKUP_DIR, `deployforge_staging-${stamp}.dump`);

  const script = `umask 077 && pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f "${tmpInside}" && pg_restore --list "${tmpInside}" >/dev/null && sha256sum "${tmpInside}" | awk '{print $1}'`;
  const dumpRes = await composeCmd(['exec', '-T', 'postgres', 'sh', '-c', script], env, 120_000);
  const containerSha = dumpRes.stdout.trim().split(/\s+/).pop();

  try {
    await composeCmd(['cp', `postgres:${tmpInside}`, hostOut], env, 120_000);
  } finally {
    await composeCmd(['exec', '-T', 'postgres', 'rm', '-f', tmpInside], env, 15_000).catch(() => undefined);
  }

  const stat = fs.statSync(hostOut);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error('Staging database backup archive is empty.');
  }
  const hostSha = sha256File(hostOut);
  if (hostSha !== containerSha) {
    throw new Error(`Staging backup SHA-256 mismatch (container=${containerSha}, host=${hostSha}).`);
  }
  return { skipped: false, archivePath: hostOut, sha256: hostSha, bytes: stat.size };
}

async function verifyStagingSmoke(manifest, env) {
  // 1. Nginx gateway readiness + DB connectivity
  let readyRes = null;
  for (let i = 0; i < 24; i += 1) {
    try {
      const res = await fetch(`${STAGING_GATEWAY_URL}/api/v1/health/ready`, {
        signal: AbortSignal.timeout(4000),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.status === 'ready') {
        readyRes = json;
        break;
      }
    } catch {
      // Retry until deadline
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  if (!readyRes) {
    throw new Error(`Staging readiness check timed out at ${STAGING_GATEWAY_URL}/api/v1/health/ready.`);
  }

  // 2. Web UI index HTML + strict CSP + asset retrieval
  const uiRes = await fetch(`${STAGING_GATEWAY_URL}/`, { signal: AbortSignal.timeout(5000) });
  if (!uiRes.ok) {
    throw new Error(`Staging UI index returned HTTP ${uiRes.status}.`);
  }
  const csp = uiRes.headers.get('content-security-policy') || '';
  if (!csp.includes("default-src 'self'")) {
    throw new Error('Staging gateway response missing strict Content-Security-Policy header.');
  }
  const html = await uiRes.text();
  if (!html.includes('<title>DeployForge</title>')) {
    throw new Error('Staging UI served unexpected HTML title.');
  }
  const assetMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
  if (!assetMatch) {
    throw new Error('Staging UI index HTML missing compiled JS bundle asset.');
  }
  const assetRes = await fetch(`${STAGING_GATEWAY_URL}${assetMatch[1]}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!assetRes.ok) {
    throw new Error(`Staging UI JS asset ${assetMatch[1]} returned HTTP ${assetRes.status}.`);
  }

  // 3. Staging Redis worker heartbeat check (allow brief startup settling after compose up)
  let workerHeartbeatFound = false;
  for (let i = 0; i < 8; i += 1) {
    const hbRaw = await composeCmd(
      ['exec', '-T', 'redis', 'redis-cli', 'GET', 'df:worker:heartbeat'],
      env,
      10_000,
    ).catch(() => ({ stdout: '' }));
    if (hbRaw.stdout && !hbRaw.stdout.includes('(nil)') && hbRaw.stdout.trim().length > 0) {
      workerHeartbeatFound = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!workerHeartbeatFound) {
    throw new Error('Staging worker heartbeat key is missing in isolated staging Redis.');
  }

  // 4. Verify deployed container images match manifest immutable digests
  const serviceMap = {
    api: manifest.images.api,
    worker: manifest.images.worker,
    web: manifest.images.web,
    'runtime-runner': manifest.images['runtime-runner'],
    'smoke-runner': manifest.images['smoke-runner'],
  };
  for (const [svc, imgEntry] of Object.entries(serviceMap)) {
    const cidRes = await composeCmd(['ps', '-q', svc], env, 10_000);
    const cid = cidRes.stdout.trim();
    if (!cid) {
      throw new Error(`Staging service "${svc}" has no running container ID.`);
    }
    const containerInspect = await execCommand(
      'docker',
      ['inspect', '--format', '{{.Image}}|{{.Config.Image}}', cid],
      { timeoutMs: 10_000 },
    );
    const [imageId, configImage] = containerInspect.stdout.trim().split('|');
    if (!imageId) {
      throw new Error(`Staging container "${svc}" reported no backing image ID.`);
    }
    const imageInspect = await execCommand(
      'docker',
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageId],
      { timeoutMs: 10_000 },
    );
    const repoDigests = JSON.parse(imageInspect.stdout.trim() || '[]');
    const matched =
      (Array.isArray(repoDigests) && repoDigests.some((d) => String(d).endsWith(`@${imgEntry.digest}`))) ||
      (typeof configImage === 'string' && configImage.endsWith(`@${imgEntry.digest}`));
    if (!matched) {
      throw new Error(`Staging container "${svc}" digest does not match manifest digest ${imgEntry.digest}.`);
    }
  }

  // 5. Disposable authenticated project workflow against staging API (cleanup in finally)
  const smokeEmail = `stg-smoke-${crypto.randomUUID().slice(0, 8)}@deployforge.test`;
  const smokePass = `StgSmoke-${crypto.randomUUID()}-Aa1!`;
  const preCsrfRes = await fetch(`${STAGING_GATEWAY_URL}/api/v1/auth/csrf`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!preCsrfRes.ok) {
    throw new Error(`Staging pre-auth CSRF endpoint failed (HTTP ${preCsrfRes.status}).`);
  }
  const preCookies = (preCsrfRes.headers.getSetCookie?.() ?? [])
    .map((c) => c.split(';')[0])
    .join('; ');
  const preCsrfPayload = await preCsrfRes.json();
  const preCsrfToken = String(preCsrfPayload.csrfToken || '');
  if (!preCookies || !preCsrfToken) {
    throw new Error('Staging CSRF initialization did not return cookie and token.');
  }

  const signupRes = await fetch(`${STAGING_GATEWAY_URL}/api/v1/auth/signup`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: STAGING_GATEWAY_URL,
      Cookie: preCookies,
      'x-csrf-token': preCsrfToken,
    },
    body: JSON.stringify({
      email: smokeEmail,
      password: smokePass,
      displayName: 'Staging Smoke Verifier',
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!signupRes.ok) {
    throw new Error(`Staging authenticated smoke signup failed (HTTP ${signupRes.status}).`);
  }
  const cookies = signupRes.headers.getSetCookie?.() ?? [];
  const signupBody = await signupRes.json();
  const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
  const csrfToken = String(signupBody.csrfToken || preCsrfToken);
  if (!cookieHeader || !csrfToken) {
    throw new Error('Staging signup did not return session and CSRF cookies.');
  }

  let createdProjId = null;
  try {
    const createProjRes = await fetch(`${STAGING_GATEWAY_URL}/api/v1/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: STAGING_GATEWAY_URL,
        Cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        name: `stg-smoke-${crypto.randomUUID().slice(0, 6)}`,
        description: 'Disposable staging verification project',
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!createProjRes.ok) {
      throw new Error(`Staging authenticated project creation failed (HTTP ${createProjRes.status}).`);
    }
    const createdProj = await createProjRes.json();
    createdProjId = createdProj.id;
  } finally {
    if (createdProjId) {
      await fetch(`${STAGING_GATEWAY_URL}/api/v1/projects/${createdProjId}`, {
        method: 'DELETE',
        headers: {
          Origin: STAGING_GATEWAY_URL,
          Cookie: cookieHeader,
          'x-csrf-token': csrfToken,
        },
        signal: AbortSignal.timeout(8000),
      }).catch(() => undefined);
    }
    await fetch(`${STAGING_GATEWAY_URL}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        Origin: STAGING_GATEWAY_URL,
        Cookie: cookieHeader,
        'x-csrf-token': csrfToken,
      },
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  }

  return { readyRes, verifiedAt: new Date().toISOString() };
}

export async function promoteStagingManifest(rawManifest, opts = {}) {
  if (promotionInFlight) {
    return { statusCode: 409, body: { error: 'Another staging promotion is currently in progress.' } };
  }
  promotionInFlight = true;

  const manifestStateDir = path.resolve(
    opts.manifestStateDir || process.env.STAGING_MANIFEST_STATE_DIR || MANIFEST_STATE_DIR,
  );
  const currentGoodPath = path.join(manifestStateDir, 'current-good.json');
  const previousGoodPath = path.join(manifestStateDir, 'previous-good.json');
  const currentGood = readJsonIfExists(currentGoodPath);

  try {
    const repoRoot = path.resolve(opts.repoRoot || REPO_ROOT);
    const configInfo = computeConfigBundleInfo(repoRoot);
    const migRange = computeMigrationRange(repoRoot);
    const validation = validateReleaseManifest(rawManifest, {
      expectedConfigBundleSha256: configInfo.configBundleSha256,
      expectedMigrationLast: migRange.last,
      expectedPreviousManifestId: opts.expectedPreviousManifestId ?? undefined,
    });
    if (!validation.valid) {
      return {
        statusCode: 400,
        body: { code: 'INVALID_RELEASE_MANIFEST', errors: validation.errors },
      };
    }

    if (!fs.existsSync(COMPOSE_FILE) || !fs.existsSync(ENV_FILE)) {
      return {
        statusCode: 409,
        body: {
          code: 'STAGING_CONFIG_MISSING',
          error: 'compose.staging.yaml or .env.staging is missing on host; initialize staging secrets first.',
        },
      };
    }

    // Idempotent check if exact same manifestId + digests already verified current
    if (currentGood?.manifestId === rawManifest.manifestId && currentGood?.status === 'VERIFIED') {
      return {
        statusCode: 200,
        body: { ok: true, idempotent: true, manifest: currentGood },
      };
    }

    const runner = opts.deps || {
      composeCmd,
      backupStagingDatabase,
      verifyStagingSmoke,
    };

    const env = composeEnvFromManifest(rawManifest);
    let schemaChanged = false;
    let backupInfo = null;

    try {
      await runner.composeCmd(['up', '-d', '--wait', 'postgres', 'redis'], env, 90_000);
      backupInfo = await runner.backupStagingDatabase(env);

      // Run schema compatibility & pending migrations once using the release's exact migrate digest
      await runner.composeCmd(['pull', 'migrate'], env, 120_000);
      await runner.composeCmd(['run', '--rm', '--no-deps', 'migrate'], env, 120_000);
      schemaChanged = true;

      for (const svc of ['api', 'worker', 'web', 'runtime-runner', 'smoke-runner']) {
        await runner.composeCmd(['pull', svc], env, 180_000);
      }
      await runner.composeCmd(
        ['up', '-d', '--no-deps', 'smoke-runner', 'runtime-runner', 'api', 'worker', 'web', 'gateway', 'app-gateway'],
        env,
        180_000,
      );
      await runner.composeCmd(['exec', '-T', 'gateway', 'nginx', '-t'], env, 15_000);

      const smoke = await runner.verifyStagingSmoke(rawManifest, env);

      const verifiedManifest = {
        ...rawManifest,
        status: 'VERIFIED',
        verifiedAt: smoke.verifiedAt,
        backupSha256: backupInfo?.sha256 ?? null,
      };
      if (currentGood) {
        writeJsonAtomic(previousGoodPath, currentGood);
      }
      writeJsonAtomic(currentGoodPath, verifiedManifest);

      return {
        statusCode: 200,
        body: { ok: true, manifest: verifiedManifest, backup: backupInfo },
      };
    } catch (err) {
      const failureMsg = err instanceof Error ? err.message : 'Staging promotion failed.';
      const failedReport = {
        manifestId: rawManifest.manifestId,
        commitSha: rawManifest.commitSha,
        failedAt: new Date().toISOString(),
        schemaChanged,
        error: failureMsg,
      };
      writeJsonAtomic(
        path.join(manifestStateDir, `failed-${rawManifest.manifestId}.json`),
        failedReport,
      );

      // Safe rollback by digest only when a compatible prior manifest exists; never reverse DB schema automatically.
      let rollbackResult = { attempted: false, restored: false, note: 'No previous verified release exists.' };
      if (currentGood) {
        const schemaCompatible =
          !schemaChanged || currentGood.migrationRange?.last === rawManifest.migrationRange?.last;
        if (!schemaCompatible) {
          // Keep unsafe writers stopped rather than pairing old code with newer schema blindly.
          await runner.composeCmd(['stop', 'worker', 'api'], env, 30_000).catch(() => undefined);
          rollbackResult = {
            attempted: false,
            restored: false,
            note: `Schema advanced (${currentGood.migrationRange?.last} -> ${rawManifest.migrationRange?.last}); unsafe writers stopped. Restore backup or apply a forward fix.`,
          };
        } else {
          rollbackResult.attempted = true;
          try {
            const prevEnv = composeEnvFromManifest(currentGood);
            await runner.composeCmd(
              ['up', '-d', '--no-deps', 'smoke-runner', 'runtime-runner', 'api', 'worker', 'web', 'gateway', 'app-gateway'],
              prevEnv,
              180_000,
            );
            await runner.verifyStagingSmoke(currentGood, prevEnv);
            rollbackResult.restored = true;
            rollbackResult.note = `Restored previous verified manifest ${currentGood.manifestId} by immutable digest.`;
          } catch (rbErr) {
            rollbackResult.note = rbErr instanceof Error ? rbErr.message : 'Staging digest rollback failed.';
          }
        }
      }

      return {
        statusCode: 500,
        body: {
          ok: false,
          code: 'STAGING_PROMOTION_FAILED',
          error: failureMsg,
          rollback: rollbackResult,
          failedReport,
        },
      };
    }
  } finally {
    promotionInFlight = false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 512 * 1024) {
        reject(Object.assign(new Error('Manifest payload exceeds 512 KiB.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function isAllowedDeployerRemoteAddress(remoteAddress) {
  const addr = String(remoteAddress || '').trim().toLowerCase();
  if (!addr) return false;
  const ipv4 = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  if (ipv4 === '::1' || ipv4 === '127.0.0.1' || ipv4.startsWith('127.')) return true;
  if (ipv4.startsWith('10.') || ipv4.startsWith('192.168.')) return true;
  const m172 = /^172\.(\d+)\./.exec(ipv4);
  if (m172) {
    const second = Number(m172[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

export function createStagingDeployerServer() {
  return http.createServer(async (req, res) => {
    if (!isAllowedDeployerRemoteAddress(req.socket?.remoteAddress)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: staging deployer accepts local/internal bridge callers only.' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, target: 'deployforge-platform-staging' }));
      return;
    }

    const expected = loadToken();
    const auth = String(req.headers.authorization || '').trim();
    const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (
      !expected ||
      provided.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided))
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized staging deployer request.' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/api/staging/status') {
      const current = readJsonIfExists(path.join(MANIFEST_STATE_DIR, 'current-good.json'));
      const previous = readJsonIfExists(path.join(MANIFEST_STATE_DIR, 'previous-good.json'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ current, previous, promotionInFlight }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/staging/promote') {
      try {
        const body = await readJsonBody(req);
        const manifest = body.manifest ?? body;
        const result = await promoteStagingManifest(manifest, {
          expectedPreviousManifestId: body.expectedPreviousManifestId,
        });
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
      } catch (err) {
        const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Promotion request error.' }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const cliPromoteIdx = process.argv.indexOf('--cli-promote');
  if (cliPromoteIdx >= 0 && process.argv[cliPromoteIdx + 1]) {
    const manifestPath = path.resolve(process.argv[cliPromoteIdx + 1]);
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    promoteStagingManifest(raw)
      .then((out) => {
        console.log(JSON.stringify(out.body, null, 2));
        process.exit(out.statusCode >= 200 && out.statusCode < 300 ? 0 : 1);
      })
      .catch((err) => {
        console.error(err);
        process.exit(1);
      });
  } else {
    const server = createStagingDeployerServer();
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`[DeployForge staging-deployer] listening on :${PORT} (target=deployforge-platform-staging)`);
    });
  }
}
