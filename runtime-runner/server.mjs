import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.RUNTIME_RUNNER_PORT || 4020);
const REGISTRY_PULL_HOST = (process.env.RUNTIME_REGISTRY_PULL_HOST || '127.0.0.1:5050').trim();
const ROUTES_DIR = (process.env.RUNTIME_ROUTES_DIR || '/etc/app-routes').trim();
const APP_GATEWAY_CONTAINER = (
  process.env.APP_GATEWAY_CONTAINER || 'deployforge-platform-dev-app-gateway-1'
).trim();
const RUNTIME_RUNNER_CONTAINER = (
  process.env.RUNTIME_RUNNER_CONTAINER || 'deployforge-platform-dev-runtime-runner-1'
).trim();
const APP_GATEWAY_HOST = (process.env.APP_GATEWAY_HOST || 'app-gateway').trim();
const APP_GATEWAY_PORT = Number(process.env.APP_GATEWAY_INTERNAL_PORT || 80);
const TOKEN_FILE = (process.env.RUNTIME_RUNNER_TOKEN_FILE || '/run/secrets/runtime/runner_token').trim();
const RUNTIME_SCOPE = (process.env.RUNTIME_SCOPE || 'dev').trim().toLowerCase();
if (!/^[a-z0-9-]{1,16}$/.test(RUNTIME_SCOPE)) {
  throw new Error('RUNTIME_SCOPE must match /^[a-z0-9-]{1,16}$/.');
}
const IS_DEFAULT_DEV_SCOPE = RUNTIME_SCOPE === 'dev';
const ROUTE_FILE_PREFIX = IS_DEFAULT_DEV_SCOPE ? 'df-route-' : `df-${RUNTIME_SCOPE}-route-`;

const VALID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_REPO_RE = /^df-[0-9a-f-]{8,64}$/;
const VALID_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VALID_HOSTNAME_RE = /^[a-z0-9][a-z0-9-]{1,61}\.localhost$/;
const VALID_FRAMEWORK_RE = /^(REACT_VITE|NODE_SERVICE|DOCKERFILE)$/;
const VALID_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

let gatewayQueue = Promise.resolve();
function withGatewayLock(fn) {
  const run = gatewayQueue.then(fn, fn);
  gatewayQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function loadRunnerToken() {
  if (TOKEN_FILE) {
    try {
      const value = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (value) return value;
    } catch {
      // Fallback below
    }
  }
  return (process.env.RUNTIME_RUNNER_TOKEN || '').trim();
}

function projectShortId(projectId) {
  return projectId.replace(/-/g, '').slice(0, 12).toLowerCase();
}

function networkNameForProject(projectId) {
  return IS_DEFAULT_DEV_SCOPE
    ? `df-net-${projectShortId(projectId)}`
    : `df-${RUNTIME_SCOPE}-net-${projectShortId(projectId)}`;
}

function containerNameForGeneration(projectId, generation) {
  return IS_DEFAULT_DEV_SCOPE
    ? `df-app-${projectShortId(projectId)}-g${generation}`
    : `df-${RUNTIME_SCOPE}-app-${projectShortId(projectId)}-g${generation}`;
}

function routeFilePathForProject(projectId) {
  return path.join(ROUTES_DIR, `${ROUTE_FILE_PREFIX}${projectId.toLowerCase()}.conf`);
}

function containerNameRegexForScope() {
  return IS_DEFAULT_DEV_SCOPE
    ? /^df-app-[a-f0-9]{12}-g\d+$/
    : new RegExp(`^df-${RUNTIME_SCOPE}-app-[a-f0-9]{12}-g\\d+$`);
}

function containerPrefixForProject(projectId) {
  return IS_DEFAULT_DEV_SCOPE
    ? `df-app-${projectShortId(projectId)}-g`
    : `df-${RUNTIME_SCOPE}-app-${projectShortId(projectId)}-g`;
}

async function runDocker(args, timeoutMs = 45_000) {
  return execFileAsync('docker', args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 256 * 1024) {
        reject(Object.assign(new Error('Request payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function validateHealthPath(raw) {
  const healthPath = String(raw || '/').trim();
  if (
    !healthPath.startsWith('/') ||
    healthPath.length > 256 ||
    /[\s\r\n"'`\\]/.test(healthPath) ||
    healthPath.includes('..') ||
    /^\/\/+/i.test(healthPath)
  ) {
    throw Object.assign(new Error('Invalid healthCheckPath parameter.'), { statusCode: 400 });
  }
  return healthPath;
}

function validatePort(raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('Invalid internalPort parameter.'), { statusCode: 400 });
  }
  return port;
}

function httpGetDirect({ host, port, pathName, hostHeader, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        path: pathName,
        method: 'GET',
        headers: hostHeader ? { Host: hostHeader } : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          if (bytes < 4096) {
            chunks.push(chunk);
            bytes += chunk.length;
          }
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            bodyPreview: Buffer.concat(chunks).toString('utf8').slice(0, 512),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP probe timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function ensureProjectNetworkConnected(networkName) {
  let exists = false;
  try {
    await runDocker(['network', 'inspect', networkName], 5000);
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    await runDocker(
      [
        'network',
        'create',
        '--driver',
        'bridge',
        '--internal',
        '--label',
        'deployforge.managed=true',
        '--label',
        `deployforge.scope=${RUNTIME_SCOPE}`,
        networkName,
      ],
      10_000,
    );
  }

  for (const serviceContainer of [APP_GATEWAY_CONTAINER, RUNTIME_RUNNER_CONTAINER]) {
    if (!serviceContainer) continue;
    await runDocker(['network', 'connect', networkName, serviceContainer], 10_000).catch((err) => {
      const msg = String(err?.stderr || err?.message || '');
      if (!msg.includes('already exists in network')) {
        throw err;
      }
    });
  }
}

async function disconnectServicesAndRemoveNetwork(networkName) {
  for (const serviceContainer of [APP_GATEWAY_CONTAINER, RUNTIME_RUNNER_CONTAINER]) {
    if (!serviceContainer) continue;
    await runDocker(['network', 'disconnect', '-f', networkName, serviceContainer], 8000).catch(
      () => undefined,
    );
  }
  await runDocker(['network', 'rm', networkName], 10_000).catch(() => undefined);
}

async function listOwnedProjectContainers(projectId) {
  const args = [
    'ps',
    '-a',
    '--filter',
    'label=deployforge.managed=true',
    '--filter',
    `label=deployforge.project_id=${projectId}`,
  ];
  if (!IS_DEFAULT_DEV_SCOPE) {
    args.push('--filter', `label=deployforge.scope=${RUNTIME_SCOPE}`);
  }
  args.push(
    '--format',
    '{{.ID}}|{{.Names}}|{{.State}}|{{.Label "deployforge.generation"}}|{{.Label "deployforge.runtime_id"}}|{{.Label "deployforge.hostname"}}|{{.Label "deployforge.scope"}}',
  );
  const { stdout } = await runDocker(args, 10_000);

  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, name, state, generation, runtimeId, hostname, scope] = line.split('|');
      return {
        id,
        name,
        state,
        generation: Number.parseInt(generation || '0', 10) || 0,
        runtimeId: runtimeId || null,
        hostname: hostname || null,
        scope: scope || '',
      };
    })
    .filter((entry) =>
      IS_DEFAULT_DEV_SCOPE
        ? !entry.scope || entry.scope === 'dev'
        : entry.scope === RUNTIME_SCOPE,
    );
}

function resolveOwnedContainerName(projectId, generation, requestedContainerName) {
  const expected = containerNameForGeneration(projectId, generation);
  if (typeof requestedContainerName !== 'string') {
    return expected;
  }
  const trimmed = requestedContainerName.trim();
  if (
    trimmed.startsWith(containerPrefixForProject(projectId)) &&
    containerNameRegexForScope().test(trimmed)
  ) {
    return trimmed;
  }
  return expected;
}

function resolveSafeReleaseMarker(rawMarker, generation) {
  const trimmed = String(rawMarker || '').trim();
  if (/^(df-rel-[a-z0-9-]{4,64}|legacy-g[0-9]{1,8})$/.test(trimmed)) {
    return trimmed;
  }
  return `df-rel-local-g${generation}`;
}

async function handleStartRuntime(body) {
  const projectId = String(body.projectId || '').trim();
  const runtimeId = String(body.runtimeId || '').trim();
  const deploymentRunId = String(body.deploymentRunId || '').trim();
  const generation = Number(body.generation);
  const framework = String(body.framework || 'NODE_SERVICE').trim();
  const imageRepository = String(body.imageRepository || '').trim();
  const imageDigest = String(body.imageDigest || '').trim();
  const expectedLocalImageId =
    typeof body.expectedLocalImageId === 'string' && body.expectedLocalImageId.trim()
      ? body.expectedLocalImageId.trim()
      : null;
  const slot = body.slot === 'GREEN' ? 'GREEN' : 'BLUE';
  const releaseMarker = resolveSafeReleaseMarker(body.releaseMarker, generation);
  const internalPort = validatePort(body.internalPort);
  const routeHostname = String(body.routeHostname || '').trim().toLowerCase();
  const envVars =
    body.envVars && typeof body.envVars === 'object' && !Array.isArray(body.envVars)
      ? body.envVars
      : {};

  if (!VALID_UUID_RE.test(projectId) || !VALID_UUID_RE.test(runtimeId) || !VALID_UUID_RE.test(deploymentRunId)) {
    throw Object.assign(new Error('Invalid UUID identifier.'), { statusCode: 400 });
  }
  if (!Number.isInteger(generation) || generation < 1 || generation > 1000000) {
    throw Object.assign(new Error('Invalid generation counter.'), { statusCode: 400 });
  }
  if (!VALID_FRAMEWORK_RE.test(framework)) {
    throw Object.assign(new Error('Invalid framework.'), { statusCode: 400 });
  }
  if (!VALID_REPO_RE.test(imageRepository) || !VALID_DIGEST_RE.test(imageDigest)) {
    throw Object.assign(new Error('Invalid immutable artifact reference.'), { statusCode: 400 });
  }
  if (!VALID_HOSTNAME_RE.test(routeHostname)) {
    throw Object.assign(new Error('Invalid application route hostname.'), { statusCode: 400 });
  }

  const imageRef = `${REGISTRY_PULL_HOST}/${imageRepository}@${imageDigest}`;
  const networkName = networkNameForProject(projectId);
  const containerName = containerNameForGeneration(projectId, generation);

  await runDocker(['pull', imageRef], 90_000);

  const inspectRaw = await runDocker(
    ['image', 'inspect', '--format', '{{.Id}}|{{json .RepoDigests}}', imageRef],
    10_000,
  );
  const [imageIdRaw, digestsJson] = inspectRaw.stdout.trim().split('|');
  const localImageId = (imageIdRaw || '').trim();
  const repoDigests = JSON.parse(digestsJson || '[]');
  const digestMatched =
    Array.isArray(repoDigests) &&
    repoDigests.some((d) => typeof d === 'string' && d.endsWith(`@${imageDigest}`));

  if (!digestMatched) {
    throw new Error(`Pulled image digest verification failed for ${imageRef}.`);
  }
  if (expectedLocalImageId && localImageId && expectedLocalImageId !== localImageId) {
    throw new Error(
      `Pulled image config ID (${localImageId}) does not match recorded artifact identity (${expectedLocalImageId}).`,
    );
  }

  await ensureProjectNetworkConnected(networkName);

  // Remove any stale failed candidate container carrying the exact same generation name
  await runDocker(['rm', '-f', containerName], 8000).catch(() => undefined);

  const envLines = [`PORT=${internalPort}`, `DEPLOYFORGE_TARGET=LOCAL`];
  for (const [k, v] of Object.entries(envVars)) {
    if (!VALID_ENV_KEY_RE.test(k)) {
      throw Object.assign(new Error(`Invalid environment variable key "${k}".`), { statusCode: 400 });
    }
    if (k === 'PORT' || k === 'HOST') {
      continue;
    }
    const strVal = String(v ?? '');
    if (/[\r\n\0]/.test(strVal)) {
      throw Object.assign(
        new Error(`Environment variable "${k}" contains unsupported control characters.`),
        { statusCode: 400 },
      );
    }
    envLines.push(`${k}=${strVal}`);
  }
  // Ensure apps binding 0.0.0.0 work across frameworks
  if (!Object.prototype.hasOwnProperty.call(envVars, 'HOSTNAME')) {
    envLines.push('HOSTNAME=0.0.0.0');
  }

  const tmpEnvFile = path.join(os.tmpdir(), `df-env-${crypto.randomUUID()}.env`);
  try {
    fs.writeFileSync(tmpEnvFile, envLines.join('\n') + '\n', { mode: 0o600 });

    const createArgs = [
      'create',
      '--name',
      containerName,
      '--network',
      networkName,
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--memory=256m',
      '--cpus=0.5',
      '--pids-limit=128',
      '--restart=unless-stopped',
      '--log-driver=json-file',
      '--log-opt',
      'max-size=5m',
      '--log-opt',
      'max-file=2',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=64m,mode=1777',
      '--env-file',
      tmpEnvFile,
      '--label',
      'deployforge.managed=true',
      '--label',
      `deployforge.scope=${RUNTIME_SCOPE}`,
      '--label',
      'deployforge.target=LOCAL',
      '--label',
      `deployforge.project_id=${projectId}`,
      '--label',
      `deployforge.runtime_id=${runtimeId}`,
      '--label',
      `deployforge.deployment_run_id=${deploymentRunId}`,
      '--label',
      `deployforge.generation=${generation}`,
      '--label',
      `deployforge.slot=${slot}`,
      '--label',
      `deployforge.release_marker=${releaseMarker}`,
      '--label',
      `deployforge.hostname=${routeHostname}`,
    ];

    if (framework === 'REACT_VITE') {
      createArgs.push(
        '--read-only',
        '--tmpfs',
        '/var/cache/nginx:rw,noexec,nosuid,size=64m,uid=101,gid=101,mode=0755',
        '--tmpfs',
        '/var/log/nginx:rw,noexec,nosuid,size=16m,uid=101,gid=101,mode=0755',
        '--tmpfs',
        '/var/run:rw,noexec,nosuid,size=16m,uid=101,gid=101,mode=0755',
      );
    } else if (framework === 'NODE_SERVICE') {
      createArgs.push(
        '--read-only',
        '--tmpfs',
        '/home/node/.npm:rw,nosuid,size=32m,uid=1000,gid=1000,mode=0755',
      );
    }

    createArgs.push(imageRef);

    const { stdout: createdId } = await runDocker(createArgs, 25_000);
    await runDocker(['start', containerName], 20_000);

    return {
      containerId: createdId.trim() || containerName,
      containerName,
      networkName,
      imageId: localImageId,
      imageRef,
    };
  } finally {
    fs.rmSync(tmpEnvFile, { force: true });
  }
}

async function handleProbeDirect(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  const internalPort = validatePort(body.internalPort);
  const healthCheckPath = validateHealthPath(body.healthCheckPath);
  const timeoutMs = Math.min(45_000, Math.max(2000, Number(body.timeoutMs || 20_000)));
  const requiredConsecutive = Math.min(5, Math.max(1, Number(body.consecutiveSuccesses || 2)));
  const expectedName = containerNameForGeneration(projectId, generation);
  const customContainer = resolveOwnedContainerName(projectId, generation, body.containerName);

  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }

  const containerName = customContainer;
  const networkName = networkNameForProject(projectId);
  await ensureProjectNetworkConnected(networkName);

  const deadline = Date.now() + timeoutMs;
  let lastError = 'Health probe has not received a response yet.';
  let lastHttpStatus = null;
  let consecutiveOk = 0;

  while (Date.now() < deadline) {
    const inspectOut = await runDocker(
      ['inspect', '--format', '{{.State.Running}}|{{.State.ExitCode}}|{{.Image}}', containerName],
      5000,
    ).catch(() => ({ stdout: 'false|1|' }));
    const [runningStr, exitCodeStr, runningImageId] = inspectOut.stdout.trim().split('|');

    if (runningStr !== 'true') {
      const logsOut = await runDocker(['logs', '--tail', '20', containerName], 5000).catch(
        () => ({ stdout: '', stderr: '' }),
      );
      const tail = `${logsOut.stdout || ''} ${logsOut.stderr || ''}`.replace(/\s+/g, ' ').trim().slice(0, 240);
      return {
        healthy: false,
        httpStatus: null,
        running: false,
        exitCode: Number.parseInt(exitCodeStr || '1', 10),
        imageId: runningImageId || null,
        errorMessage: `Container exited with code ${exitCodeStr || '1'}${tail ? ` (${tail})` : ''}.`,
      };
    }

    try {
      const res = await httpGetDirect({
        host: containerName,
        port: internalPort,
        pathName: healthCheckPath,
        timeoutMs: 2500,
      });
      lastHttpStatus = res.statusCode;
      if (res.statusCode >= 200 && res.statusCode < 400) {
        consecutiveOk += 1;
        if (consecutiveOk >= requiredConsecutive) {
          return {
            healthy: true,
            httpStatus: res.statusCode,
            running: true,
            exitCode: 0,
            imageId: runningImageId || null,
            errorMessage: null,
          };
        }
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      consecutiveOk = 0;
      lastError = `Health endpoint ${healthCheckPath} returned HTTP ${res.statusCode}.`;
    } catch (err) {
      consecutiveOk = 0;
      lastError = err instanceof Error ? err.message : 'Connection failed';
    }

    await new Promise((r) => setTimeout(r, 450));
  }

  return {
    healthy: false,
    httpStatus: lastHttpStatus,
    running: true,
    exitCode: null,
    imageId: null,
    errorMessage: `Health check timed out after ${timeoutMs}ms waiting for ${requiredConsecutive} consecutive HTTP 2xx/3xx responses on ${healthCheckPath}: ${lastError}`,
  };
}

function buildNginxRouteConfig({
  projectId,
  generation,
  slot,
  releaseMarker,
  containerName,
  internalPort,
  routeHostname,
}) {
  const safeSlot = slot === 'GREEN' ? 'GREEN' : 'BLUE';
  const safeMarker = resolveSafeReleaseMarker(releaseMarker, generation);
  return [
    `# DeployForge managed local route (${projectId}, gen ${generation}, slot ${safeSlot})`,
    'server {',
    '    listen 80;',
    `    server_name ${routeHostname};`,
    '',
    '    resolver 127.0.0.11 valid=5s ipv6=off;',
    `    set $df_upstream "http://${containerName}:${internalPort}";`,
    '',
    '    add_header X-DeployForge-Managed "local-nginx" always;',
    `    add_header X-DeployForge-Release "${safeMarker}" always;`,
    `    add_header X-DeployForge-Slot "${safeSlot}" always;`,
    '',
    '    location = /__deployforge_health {',
    '        access_log off;',
    '        default_type application/json;',
    '        add_header X-DeployForge-Managed "local-nginx" always;',
    `        add_header X-DeployForge-Release "${safeMarker}" always;`,
    `        return 200 '{"status":"ok","release":"${safeMarker}","slot":"${safeSlot}","generation":${generation}}';`,
    '    }',
    '',
    '    location / {',
    '        proxy_pass $df_upstream;',
    '        proxy_http_version 1.1;',
    '        proxy_set_header Upgrade $http_upgrade;',
    '        proxy_set_header Connection $df_connection_upgrade;',
    '        proxy_set_header Host $http_host;',
    '        proxy_set_header Cookie $df_clean_cookie;',
    '        proxy_set_header X-Real-IP $remote_addr;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '        proxy_set_header X-Forwarded-Proto $scheme;',
    '        proxy_set_header X-DeployForge-Target "local";',
    '        proxy_hide_header X-DeployForge-Release;',
    '        proxy_hide_header X-DeployForge-Managed;',
    '        proxy_hide_header X-DeployForge-Slot;',
    '        proxy_read_timeout 120s;',
    '        proxy_connect_timeout 5s;',
    '    }',
    '}',
    '',
  ].join('\n');
}

async function handleActivateRoute(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  const slot = body.slot === 'GREEN' ? 'GREEN' : 'BLUE';
  const releaseMarker = resolveSafeReleaseMarker(body.releaseMarker, generation);
  const internalPort = validatePort(body.internalPort);
  const healthCheckPath = validateHealthPath(body.healthCheckPath);
  const routeHostname = String(body.routeHostname || '').trim().toLowerCase();
  const upstreamGeneration =
    body.upstreamGeneration !== undefined && body.upstreamGeneration !== null
      ? Number(body.upstreamGeneration)
      : generation;

  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1 || !Number.isInteger(upstreamGeneration) || upstreamGeneration < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }
  if (!VALID_HOSTNAME_RE.test(routeHostname)) {
    throw Object.assign(new Error('Invalid routeHostname.'), { statusCode: 400 });
  }

  const containerName = resolveOwnedContainerName(projectId, upstreamGeneration, body.containerName);
  const networkName = networkNameForProject(projectId);
  await ensureProjectNetworkConnected(networkName);

  const inspectTarget = await runDocker(
    ['inspect', '--format', '{{.State.Running}}', containerName],
    5000,
  ).catch(() => ({ stdout: 'false' }));
  if (inspectTarget.stdout.trim() !== 'true') {
    throw Object.assign(
      new Error(`Target runtime container ${containerName} is not running.`),
      { statusCode: 409 },
    );
  }

  const routePath = routeFilePathForProject(projectId);
  const previousContent = fs.existsSync(routePath) ? fs.readFileSync(routePath, 'utf8') : null;
  const nextContent = buildNginxRouteConfig({
    projectId,
    generation,
    slot,
    releaseMarker,
    containerName,
    internalPort,
    routeHostname,
  });

  return withGatewayLock(async () => {
    fs.mkdirSync(ROUTES_DIR, { recursive: true });
    fs.writeFileSync(routePath, nextContent, 'utf8');

    try {
      await runDocker(['exec', APP_GATEWAY_CONTAINER, 'nginx', '-t'], 10_000);
      await runDocker(['exec', APP_GATEWAY_CONTAINER, 'nginx', '-s', 'reload'], 10_000);
      await new Promise((r) => setTimeout(r, 250));
    } catch (err) {
      if (previousContent !== null) {
        fs.writeFileSync(routePath, previousContent, 'utf8');
      } else {
        fs.rmSync(routePath, { force: true });
      }
      await runDocker(['exec', APP_GATEWAY_CONTAINER, 'nginx', '-s', 'reload'], 8000).catch(
        () => undefined,
      );
      const detail = err?.stderr ? String(err.stderr).trim() : err?.message || 'nginx validation failed';
      throw Object.assign(new Error(`Gateway route activation failed: ${detail}`), {
        statusCode: 502,
      });
    }

    // Verify real routed HTTP check AND gateway-controlled release marker through app-gateway
    let routedStatus = 0;
    let routedErr = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const routedRes = await httpGetDirect({
          host: APP_GATEWAY_HOST,
          port: APP_GATEWAY_PORT,
          pathName: healthCheckPath,
          hostHeader: routeHostname,
          timeoutMs: 3000,
        });
        routedStatus = routedRes.statusCode;
        const headerMarker = String(routedRes.headers?.['x-deployforge-release'] || '').trim();
        if (routedStatus >= 200 && routedStatus < 300 && headerMarker === releaseMarker) {
          return {
            activated: true,
            httpStatus: routedStatus,
            releaseMarker,
            slot,
            routeHostname,
            containerName,
          };
        }
        routedErr =
          headerMarker !== releaseMarker
            ? `Gateway release marker mismatch (expected ${releaseMarker}, got ${headerMarker || 'none'})`
            : `Routed check returned HTTP ${routedStatus}`;
      } catch (err) {
        routedErr = err instanceof Error ? err.message : 'Routed check failed';
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    // Restore previous working route if live routed verification fails
    if (previousContent !== null) {
      fs.writeFileSync(routePath, previousContent, 'utf8');
    } else {
      fs.rmSync(routePath, { force: true });
    }
    await runDocker(['exec', APP_GATEWAY_CONTAINER, 'nginx', '-s', 'reload'], 8000).catch(
      () => undefined,
    );

    throw Object.assign(
      new Error(`Routed verification via http://${routeHostname} failed: ${routedErr}`),
      { statusCode: 502 },
    );
  });
}

async function handleProbeRouted(body) {
  const projectId = String(body.projectId || '').trim();
  const routeHostname = String(body.routeHostname || '').trim().toLowerCase();
  const healthCheckPath = validateHealthPath(body.healthCheckPath);
  const expectedReleaseMarker = String(body.expectedReleaseMarker || '').trim();

  if (!VALID_UUID_RE.test(projectId) || !VALID_HOSTNAME_RE.test(routeHostname)) {
    throw Object.assign(new Error('Invalid projectId or routeHostname.'), { statusCode: 400 });
  }

  try {
    const res = await httpGetDirect({
      host: APP_GATEWAY_HOST,
      port: APP_GATEWAY_PORT,
      pathName: healthCheckPath,
      hostHeader: routeHostname,
      timeoutMs: 3000,
    });
    const observedMarker = String(res.headers?.['x-deployforge-release'] || '').trim() || null;
    const managedBy = String(res.headers?.['x-deployforge-managed'] || '').trim() || null;
    const ok =
      res.statusCode >= 200 &&
      res.statusCode < 300 &&
      (!expectedReleaseMarker || observedMarker === expectedReleaseMarker);
    return {
      ok,
      httpStatus: res.statusCode,
      observedMarker,
      managedBy,
      errorMessage: ok
        ? null
        : expectedReleaseMarker && observedMarker !== expectedReleaseMarker
          ? `Expected marker ${expectedReleaseMarker}, observed ${observedMarker || 'none'}`
          : `Gateway probe returned HTTP ${res.statusCode}`,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      observedMarker: null,
      managedBy: null,
      errorMessage: err instanceof Error ? err.message : 'Routed probe failed.',
    };
  }
}

async function handleInspectRoute(body) {
  const projectId = String(body.projectId || '').trim();
  if (!VALID_UUID_RE.test(projectId)) {
    throw Object.assign(new Error('Invalid projectId.'), { statusCode: 400 });
  }
  const routePath = routeFilePathForProject(projectId);
  if (!fs.existsSync(routePath)) {
    return { exists: false, generation: null, slot: null, releaseMarker: null, routeHostname: null };
  }
  const content = fs.readFileSync(routePath, 'utf8');
  const genMatch = /gen (\d+)/.exec(content);
  const slotMatch = /slot (BLUE|GREEN)/.exec(content);
  const markerMatch = /X-DeployForge-Release "([^"]+)"/.exec(content);
  const hostMatch = /server_name ([^;]+);/.exec(content);
  return {
    exists: true,
    generation: genMatch ? Number.parseInt(genMatch[1], 10) : null,
    slot: slotMatch ? slotMatch[1] : null,
    releaseMarker: markerMatch ? markerMatch[1] : null,
    routeHostname: hostMatch ? hostMatch[1].trim() : null,
  };
}

async function handleDeactivateRoute(body) {
  const projectId = String(body.projectId || '').trim();
  if (!VALID_UUID_RE.test(projectId)) {
    throw Object.assign(new Error('Invalid projectId.'), { statusCode: 400 });
  }
  const routePath = routeFilePathForProject(projectId);
  return withGatewayLock(async () => {
    if (fs.existsSync(routePath)) {
      fs.rmSync(routePath, { force: true });
      await runDocker(['exec', APP_GATEWAY_CONTAINER, 'nginx', '-t'], 10_000).catch(() => undefined);
      await runDocker(['exec', APP_GATEWAY_CONTAINER, 'nginx', '-s', 'reload'], 10_000).catch(
        () => undefined,
      );
    }
    return { deactivated: true };
  });
}

async function handleStopRuntime(body) {
  const projectId = String(body.projectId || '').trim();
  const timeoutSec = Math.min(30, Math.max(2, Number(body.timeoutSec || 10)));
  if (!VALID_UUID_RE.test(projectId)) {
    throw Object.assign(new Error('Invalid projectId.'), { statusCode: 400 });
  }
  const containers = await listOwnedProjectContainers(projectId);
  for (const c of containers) {
    if (c.state === 'running' || c.state === 'restarting') {
      await runDocker(['stop', '-t', String(timeoutSec), c.name], (timeoutSec + 10) * 1000).catch(
        () => undefined,
      );
    }
  }
  return { stoppedCount: containers.length };
}

async function handleStartExistingRuntime(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }
  const containerName = resolveOwnedContainerName(projectId, generation, body.containerName);
  const networkName = networkNameForProject(projectId);
  await ensureProjectNetworkConnected(networkName);
  await runDocker(['start', containerName], 20_000);
  const inspectOut = await runDocker(
    ['inspect', '--format', '{{.Id}}|{{.Image}}|{{.State.Running}}', containerName],
    8000,
  );
  const [containerId, imageId, running] = inspectOut.stdout.trim().split('|');
  return {
    containerId: containerId || containerName,
    containerName,
    imageId: imageId || null,
    running: running === 'true',
  };
}

async function handleRestartRuntime(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  const timeoutSec = Math.min(30, Math.max(2, Number(body.timeoutSec || 10)));
  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }
  const containerName = resolveOwnedContainerName(projectId, generation, body.containerName);
  const networkName = networkNameForProject(projectId);
  await ensureProjectNetworkConnected(networkName);
  await runDocker(['restart', '-t', String(timeoutSec), containerName], (timeoutSec + 20) * 1000);
  return { restarted: true, containerName };
}

async function handleRemoveRuntime(body) {
  const projectId = String(body.projectId || '').trim();
  const keepGeneration =
    body.keepGeneration !== undefined && body.keepGeneration !== null
      ? Number(body.keepGeneration)
      : null;
  const keepContainerName =
    typeof body.keepContainerName === 'string' && body.keepContainerName.trim()
      ? body.keepContainerName.trim()
      : null;

  if (!VALID_UUID_RE.test(projectId)) {
    throw Object.assign(new Error('Invalid projectId.'), { statusCode: 400 });
  }

  if (keepGeneration === null && keepContainerName === null) {
    await handleDeactivateRoute({ projectId });
  }

  const containers = await listOwnedProjectContainers(projectId);
  const removedContainers = [];
  for (const c of containers) {
    if (keepGeneration !== null && c.generation === keepGeneration) {
      continue;
    }
    if (keepContainerName !== null && c.name === keepContainerName) {
      continue;
    }
    await runDocker(['stop', '-t', '5', c.name], 15_000).catch(() => undefined);
    await runDocker(['rm', '-f', c.name], 15_000).catch(() => undefined);
    removedContainers.push(c.name);
  }

  if (keepGeneration === null && keepContainerName === null) {
    const net = networkNameForProject(projectId);
    await disconnectServicesAndRemoveNetwork(net);
  }

  return { removedContainers };
}

async function handleInspectRuntime(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }
  const containerName = resolveOwnedContainerName(projectId, generation, body.containerName);
  try {
    const { stdout } = await runDocker(
      [
        'inspect',
        '--format',
        '{{.Id}}|{{.State.Running}}|{{.State.Status}}|{{.State.ExitCode}}|{{.RestartCount}}|{{.Image}}|{{.State.StartedAt}}',
        containerName,
      ],
      8000,
    );
    const [containerId, runningStr, status, exitCodeStr, restartCountStr, imageId, startedAt] =
      stdout.trim().split('|');
    return {
      exists: true,
      containerId,
      containerName,
      running: runningStr === 'true',
      status: status || 'unknown',
      exitCode: Number.parseInt(exitCodeStr || '0', 10) || 0,
      restartCount: Number.parseInt(restartCountStr || '0', 10) || 0,
      imageId: imageId || null,
      startedAt: startedAt || null,
    };
  } catch {
    return {
      exists: false,
      containerId: null,
      containerName,
      running: false,
      status: 'missing',
      exitCode: null,
      restartCount: 0,
      imageId: null,
      startedAt: null,
    };
  }
}

function parseDockerTimestampLine(rawLine, stream) {
  const idx = rawLine.indexOf(' ');
  if (idx > 0 && /^\d{4}-\d{2}-\d{2}T/.test(rawLine.slice(0, idx))) {
    return {
      timestamp: rawLine.slice(0, idx),
      stream,
      message: rawLine.slice(idx + 1),
    };
  }
  return {
    timestamp: new Date().toISOString(),
    stream,
    message: rawLine,
  };
}

function parseByteSize(raw) {
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([KMGT]?i?B)$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  const unit = m[2].toLowerCase();
  const multipliers = {
    b: 1,
    kb: 1000,
    kib: 1024,
    mb: 1000 ** 2,
    mib: 1024 ** 2,
    gb: 1000 ** 3,
    gib: 1024 ** 3,
    tb: 1000 ** 4,
    tib: 1024 ** 4,
  };
  return Math.round(val * (multipliers[unit] ?? 1));
}

async function handleGetStats(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }
  const containerName = resolveOwnedContainerName(projectId, generation, body.containerName);

  try {
    const inspect = await handleInspectRuntime(body);
    if (!inspect.exists || !inspect.running) {
      return {
        exists: inspect.exists,
        running: false,
        containerName,
        restartCount: inspect.restartCount ?? 0,
        cpuPercent: null,
        memoryUsedBytes: null,
        memoryLimitBytes: null,
        pids: null,
      };
    }

    const { stdout } = await runDocker(
      ['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}|{{.PIDs}}', containerName],
      8000,
    );
    const firstLine = stdout.trim().split(/\r?\n/)[0] || '';
    const [cpuRaw, memRaw, pidsRaw] = firstLine.split('|');
    const cpuNum = Number.parseFloat(String(cpuRaw || '').replace('%', '').trim());
    const [usedStr, limitStr] = String(memRaw || '').split('/').map((s) => s.trim());
    const memoryUsedBytes = parseByteSize(usedStr);
    const memoryLimitBytes = parseByteSize(limitStr);
    const pids = Number.parseInt(String(pidsRaw || '').trim(), 10);

    return {
      exists: true,
      running: true,
      containerName,
      restartCount: inspect.restartCount ?? 0,
      cpuPercent: Number.isFinite(cpuNum) ? Number(cpuNum.toFixed(2)) : null,
      memoryUsedBytes,
      memoryLimitBytes,
      pids: Number.isFinite(pids) ? pids : null,
    };
  } catch {
    return {
      exists: false,
      running: false,
      containerName,
      restartCount: 0,
      cpuPercent: null,
      memoryUsedBytes: null,
      memoryLimitBytes: null,
      pids: null,
    };
  }
}

async function handleGetLogs(body) {
  const projectId = String(body.projectId || '').trim();
  const generation = Number(body.generation);
  const sinceIso = typeof body.since === 'string' && body.since.trim() ? body.since.trim() : null;
  const tail = Math.min(500, Math.max(10, Number(body.tail || 200)));

  if (!VALID_UUID_RE.test(projectId) || !Number.isInteger(generation) || generation < 1) {
    throw Object.assign(new Error('Invalid projectId or generation.'), { statusCode: 400 });
  }
  const containerName = resolveOwnedContainerName(projectId, generation, body.containerName);

  const args = ['logs', '--timestamps', '--tail', String(tail)];
  if (sinceIso) {
    args.push('--since', sinceIso);
  }
  args.push(containerName);

  try {
    const { stdout, stderr } = await runDocker(args, 10_000);
    const entries = [];
    for (const line of String(stdout || '').split(/\r?\n/)) {
      if (line.length > 0) entries.push(parseDockerTimestampLine(line, 'stdout'));
    }
    for (const line of String(stderr || '').split(/\r?\n/)) {
      if (line.length > 0) entries.push(parseDockerTimestampLine(line, 'stderr'));
    }
    entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return { entries };
  } catch {
    return { entries: [] };
  }
}

async function handleListManaged() {
  const args = [
    'ps',
    '-a',
    '--filter',
    'label=deployforge.managed=true',
  ];
  if (!IS_DEFAULT_DEV_SCOPE) {
    args.push('--filter', `label=deployforge.scope=${RUNTIME_SCOPE}`);
  }
  args.push(
    '--format',
    '{{.ID}}|{{.Names}}|{{.State}}|{{.Label "deployforge.project_id"}}|{{.Label "deployforge.runtime_id"}}|{{.Label "deployforge.generation"}}|{{.Label "deployforge.hostname"}}|{{.Label "deployforge.scope"}}',
  );
  const { stdout } = await runDocker(args, 10_000);
  const containers = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, name, state, projectId, runtimeId, genStr, hostname, scope] = line.split('|');
      return {
        id,
        name,
        state,
        projectId: projectId || null,
        runtimeId: runtimeId || null,
        generation: Number.parseInt(genStr || '0', 10) || 0,
        hostname: hostname || null,
        scope: scope || '',
      };
    })
    .filter((entry) =>
      IS_DEFAULT_DEV_SCOPE
        ? !entry.scope || entry.scope === 'dev'
        : entry.scope === RUNTIME_SCOPE,
    );

  let routeFiles = [];
  try {
    routeFiles = fs
      .readdirSync(ROUTES_DIR)
      .filter((f) => f.startsWith(ROUTE_FILE_PREFIX) && f.endsWith('.conf'));
  } catch {
    routeFiles = [];
  }

  return { containers, routeFiles, scope: RUNTIME_SCOPE };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const expectedToken = loadRunnerToken();
  const providedToken = String(req.headers['x-deployforge-runner-token'] || '').trim();
  if (
    !expectedToken ||
    providedToken.length !== expectedToken.length ||
    !crypto.timingSafeEqual(Buffer.from(expectedToken), Buffer.from(providedToken))
  ) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized runner request.' }));
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  try {
    const body = await readJsonBody(req);
    let result;
    switch (req.url) {
      case '/runtimes/start':
        result = await handleStartRuntime(body);
        break;
      case '/runtimes/probe':
        result = await handleProbeDirect(body);
        break;
      case '/routes/activate':
        result = await handleActivateRoute(body);
        break;
      case '/routes/probe':
        result = await handleProbeRouted(body);
        break;
      case '/routes/inspect':
        result = await handleInspectRoute(body);
        break;
      case '/routes/deactivate':
        result = await handleDeactivateRoute(body);
        break;
      case '/runtimes/stop':
        result = await handleStopRuntime(body);
        break;
      case '/runtimes/start-existing':
        result = await handleStartExistingRuntime(body);
        break;
      case '/runtimes/restart':
        result = await handleRestartRuntime(body);
        break;
      case '/runtimes/remove':
        result = await handleRemoveRuntime(body);
        break;
      case '/runtimes/inspect':
        result = await handleInspectRuntime(body);
        break;
      case '/runtimes/stats':
        result = await handleGetStats(body);
        break;
      case '/runtimes/logs':
        result = await handleGetLogs(body);
        break;
      case '/runtimes/list-managed':
        result = await handleListManaged();
        break;
      default:
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown runtime operation.' }));
        return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Runtime execution failed.';
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: message }));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[DeployForge runtime-runner] listening on :${PORT}`);
});
