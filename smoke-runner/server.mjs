import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.SMOKE_RUNNER_PORT || 4010);
const REGISTRY_PULL_HOST = (process.env.SMOKE_REGISTRY_PULL_HOST || '127.0.0.1:5050').trim();
const SMOKE_NETWORK = (process.env.SMOKE_DOCKER_NETWORK || 'deployforge-platform-dev_smoke_net').trim();
const SMOKE_SCOPE = (process.env.SMOKE_SCOPE || 'dev').trim().toLowerCase();
if (!/^[a-z0-9-]{1,16}$/.test(SMOKE_SCOPE)) {
  throw new Error('SMOKE_SCOPE must match /^[a-z0-9-]{1,16}$/.');
}

const VALID_REPO_RE = /^df-[0-9a-f-]{8,64}$/;
const VALID_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

async function runDocker(args, timeoutMs = 45000) {
  return execFileAsync('docker', args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 16 * 1024) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function handleSmokeRequest(body) {
  const imageRepository = String(body.imageRepository || '').trim();
  const imageDigest = String(body.imageDigest || '').trim();
  const containerPort = Number(body.containerPort || 3000);
  const healthCheckPath = String(body.healthCheckPath || '/').trim();
  const timeoutMs = Math.min(35000, Math.max(5000, Number(body.timeoutMs || 20000)));

  if (!VALID_REPO_RE.test(imageRepository)) {
    throw Object.assign(new Error('Invalid imageRepository parameter.'), { statusCode: 400 });
  }
  if (!VALID_DIGEST_RE.test(imageDigest)) {
    throw Object.assign(new Error('Invalid imageDigest parameter.'), { statusCode: 400 });
  }
  if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
    throw Object.assign(new Error('Invalid containerPort parameter.'), { statusCode: 400 });
  }
  if (!healthCheckPath.startsWith('/') || healthCheckPath.length > 200 || /[\s"'`\\]/.test(healthCheckPath)) {
    throw Object.assign(new Error('Invalid healthCheckPath parameter.'), { statusCode: 400 });
  }

  const imageRef = `${REGISTRY_PULL_HOST}/${imageRepository}@${imageDigest}`;
  const containerName = SMOKE_SCOPE === 'dev'
    ? `df-smoke-${crypto.randomUUID().slice(0, 12)}`
    : `df-${SMOKE_SCOPE}-smoke-${crypto.randomUUID().slice(0, 12)}`;
  const startedAt = Date.now();

  await runDocker(['pull', imageRef], 60000);

  let localImageId = null;
  try {
    const inspectOut = await runDocker(['image', 'inspect', '--format', '{{.Id}}', imageRef], 10000);
    localImageId = inspectOut.stdout.trim() || null;
  } catch {
    localImageId = null;
  }

  let containerStarted = false;
  try {
    await runDocker(
      [
        'run',
        '-d',
        '--name',
        containerName,
        '--network',
        SMOKE_NETWORK,
        '--cap-drop=ALL',
        '--security-opt',
        'no-new-privileges:true',
        '--memory=256m',
        '--cpus=0.5',
        '--pids-limit=128',
        '--label',
        'deployforge.smoke=true',
        '--label',
        `deployforge.scope=${SMOKE_SCOPE}`,
        imageRef,
      ],
      20000,
    );
    containerStarted = true;

    const targetUrl = `http://${containerName}:${containerPort}${healthCheckPath}`;
    const deadline = Date.now() + timeoutMs;
    let lastError = 'No HTTP response received from smoke container.';

    while (Date.now() < deadline) {
      const runningState = await runDocker(
        ['inspect', '--format', '{{.State.Running}}', containerName],
        5000,
      ).catch(() => ({ stdout: 'false' }));

      if (runningState.stdout.trim() !== 'true') {
        const logsOut = await runDocker(['logs', '--tail', '15', containerName], 5000).catch(
          () => ({ stdout: '', stderr: '' }),
        );
        const exitTail = `${logsOut.stdout || ''}${logsOut.stderr || ''}`.replace(/\s+/g, ' ').trim().slice(0, 220);
        throw new Error(
          `Smoke container exited before passing health check (${exitTail || 'no container output'}).`,
        );
      }

      try {
        const res = await fetch(targetUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(2500),
        });
        const bodyText = await res.text().catch(() => '');
        if (res.status >= 200 && res.status < 400) {
          const checkedAt = new Date().toISOString();
          const durationMs = Date.now() - startedAt;
          const preview = bodyText.replace(/\s+/g, ' ').trim().slice(0, 140);
          return {
            passed: true,
            httpStatus: res.status,
            localImageId,
            checkedAt,
            durationMs,
            summary: `Smoke container responded HTTP ${res.status} on ${healthCheckPath} (port ${containerPort}) in ${durationMs}ms and was removed.${preview ? ` Preview: ${preview}` : ''}`,
          };
        }
        lastError = `HTTP ${res.status} from ${healthCheckPath}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Request failed';
      }

      await new Promise((r) => setTimeout(r, 500));
    }

    throw new Error(`Smoke test timed out after ${timeoutMs}ms waiting for ${healthCheckPath}: ${lastError}`);
  } finally {
    if (containerStarted) {
      await runDocker(['rm', '-f', containerName], 15000).catch(() => undefined);
    } else {
      await runDocker(['rm', '-f', containerName], 5000).catch(() => undefined);
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && req.url === '/smoke') {
    try {
      const body = await readJsonBody(req);
      const result = await handleSmokeRequest(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 422;
      const message = err instanceof Error ? err.message : 'Smoke test failed.';
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          passed: false,
          httpStatus: null,
          localImageId: null,
          checkedAt: new Date().toISOString(),
          durationMs: 0,
          summary: message,
          errorMessage: message,
        }),
      );
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[DeployForge smoke-runner] listening on :${PORT} (network=${SMOKE_NETWORK})`);
});
