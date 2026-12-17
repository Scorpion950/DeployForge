import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ALLOWED_WEBHOOK_PATH = '/api/v1/webhooks/github';
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
export const DEFAULT_LISTEN_HOST = '127.0.0.1';
export const DEFAULT_LISTEN_PORT = 8099;
export const DEFAULT_UPSTREAM_URL = `http://127.0.0.1:8081${ALLOWED_WEBHOOK_PATH}`;

const FORWARDED_REQUEST_HEADERS = new Set([
  'content-type',
  'x-hub-signature-256',
  'x-github-event',
  'x-github-delivery',
  'x-github-hook-id',
  'x-github-hook-installation-target-id',
  'x-github-hook-installation-target-type',
  'user-agent',
]);

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function sendJsonError(res, statusCode, error, extraHeaders = {}) {
  if (res.headersSent) return;
  const payload = JSON.stringify({ error });
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Validate and normalize the dedicated webhook proxy options so it can only
 * bind loopback addresses and forward to a loopback webhook endpoint.
 */
export function validateProxyOptions(options = {}) {
  const host = (options.host ?? DEFAULT_LISTEN_HOST).trim();
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error(`Webhook ingress proxy must bind to loopback (127.0.0.1 or ::1), got "${host}".`);
  }

  const port = Number(options.port ?? DEFAULT_LISTEN_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid webhook ingress proxy port "${options.port}".`);
  }

  const upstreamRaw = (options.upstreamUrl ?? DEFAULT_UPSTREAM_URL).trim();
  const upstream = new URL(upstreamRaw);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new Error(`Unsupported upstream protocol "${upstream.protocol}".`);
  }
  const normalizedHost = upstream.hostname.replace(/^\[|\]$/g, '');
  if (!isLoopbackHost(normalizedHost)) {
    throw new Error(`Webhook ingress proxy upstream must be loopback, got "${upstream.hostname}".`);
  }
  if (upstream.pathname !== ALLOWED_WEBHOOK_PATH || upstream.search) {
    throw new Error(`Webhook ingress proxy upstream path must be strictly "${ALLOWED_WEBHOOK_PATH}", got "${upstream.pathname}${upstream.search}".`);
  }

  const maxBodyBytes = Number(options.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES);
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0 || maxBodyBytes > MAX_WEBHOOK_BODY_BYTES) {
    throw new Error(`Invalid maxBodyBytes "${options.maxBodyBytes}".`);
  }

  return {
    host,
    port,
    upstream,
    maxBodyBytes,
    upstreamTimeoutMs: Number(options.upstreamTimeoutMs ?? 15_000),
    logger: typeof options.logger === 'function' ? options.logger : () => {},
  };
}

/**
 * Read a request body incrementally while enforcing MAX_WEBHOOK_BODY_BYTES
 * before upstream forwarding to preserve raw bytes for HMAC validation.
 */
function readRawBodyBounded(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (!Number.isInteger(declared) || declared <= 0) {
        reject(Object.assign(new Error('Invalid or empty Content-Length.'), { statusCode: 400 }));
        return;
      }
      if (declared > maxBodyBytes) {
        reject(Object.assign(new Error(`Payload exceeds ${maxBodyBytes} byte limit.`), { statusCode: 413 }));
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finishError = (statusCode, message) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(Object.assign(new Error(message), { statusCode }));
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        finishError(413, `Payload exceeds ${maxBodyBytes} byte limit.`);
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      if (totalBytes === 0) {
        settled = true;
        reject(Object.assign(new Error('Webhook request body must not be empty.'), { statusCode: 400 }));
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(`Failed to read request body: ${err.message}`), { statusCode: 400 }));
    });
  });
}

function buildForwardedHeaders(incomingHeaders, upstreamUrl, rawBodyLength) {
  const out = {
    host: upstreamUrl.host,
    'content-length': String(rawBodyLength),
  };

  for (const [key, value] of Object.entries(incomingHeaders)) {
    const lower = key.toLowerCase();
    if (!FORWARDED_REQUEST_HEADERS.has(lower) || value === undefined) continue;
    if (Array.isArray(value)) {
      if (lower === 'x-hub-signature-256' && value.length > 1) {
        throw Object.assign(new Error('Duplicate X-Hub-Signature-256 header rejected.'), { statusCode: 400 });
      }
      out[lower] = value[0];
    } else {
      out[lower] = value;
    }
  }
  return out;
}

/**
 * Create a loopback-only HTTP reverse proxy exposing strictly POST /api/v1/webhooks/github.
 */
export function createWebhookIngressProxy(options = {}) {
  const cfg = validateProxyOptions(options);

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';

    if (rawUrl !== ALLOWED_WEBHOOK_PATH) {
      cfg.logger({
        action: 'rejected_path',
        method,
        path: rawUrl.slice(0, 128),
        statusCode: 403,
      });
      sendJsonError(res, 403, 'Path not permitted by webhook ingress proxy.');
      return;
    }

    if (method !== 'POST') {
      cfg.logger({
        action: 'rejected_method',
        method,
        path: rawUrl,
        statusCode: 405,
      });
      sendJsonError(res, 405, 'Only POST is permitted on webhook ingress.', { allow: 'POST' });
      return;
    }

    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.toLowerCase().includes('application/json')) {
      cfg.logger({
        action: 'rejected_content_type',
        method,
        path: rawUrl,
        statusCode: 415,
      });
      sendJsonError(res, 415, 'Content-Type must be application/json.');
      return;
    }

    let rawBody;
    try {
      rawBody = await readRawBodyBounded(req, cfg.maxBodyBytes);
    } catch (err) {
      const statusCode = err?.statusCode || 400;
      cfg.logger({
        action: 'rejected_body',
        method,
        path: rawUrl,
        statusCode,
      });
      sendJsonError(res, statusCode, err?.message || 'Invalid webhook payload.');
      return;
    }

    let forwardedHeaders;
    try {
      forwardedHeaders = buildForwardedHeaders(req.headers, cfg.upstream, rawBody.length);
    } catch (err) {
      sendJsonError(res, err?.statusCode || 400, err?.message || 'Invalid headers.');
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.upstreamTimeoutMs);

    try {
      const upstreamRes = await fetch(cfg.upstream, {
        method: 'POST',
        headers: forwardedHeaders,
        body: rawBody,
        redirect: 'manual',
        signal: controller.signal,
      });
      const responseBuf = Buffer.from(await upstreamRes.arrayBuffer());
      const respContentType = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8';
      cfg.logger({
        action: 'forwarded',
        method,
        path: rawUrl,
        statusCode: upstreamRes.status,
        bytes: rawBody.length,
        event: typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'] : null,
        delivery: typeof req.headers['x-github-delivery'] === 'string' ? req.headers['x-github-delivery'] : null,
        hasSignature: typeof req.headers['x-hub-signature-256'] === 'string',
      });
      res.writeHead(upstreamRes.status, {
        'content-type': respContentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-length': responseBuf.length,
      });
      res.end(responseBuf);
    } catch (err) {
      const isTimeout = err?.name === 'AbortError';
      const statusCode = isTimeout ? 504 : 502;
      cfg.logger({
        action: 'upstream_error',
        method,
        path: rawUrl,
        statusCode,
        error: err?.message || 'Upstream request failed',
      });
      sendJsonError(res, statusCode, isTimeout ? 'Upstream gateway timed out.' : 'Upstream gateway unavailable.');
    } finally {
      clearTimeout(timer);
    }
  });

  server.requestTimeout = cfg.upstreamTimeoutMs + 5000;
  server.headersTimeout = 10_000;

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({
            host: addr.address,
            port: addr.port,
            listenUrl: `http://${addr.address}:${addr.port}${ALLOWED_WEBHOOK_PATH}`,
            upstreamUrl: cfg.upstream.toString(),
          });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--upstream' && argv[i + 1]) {
      opts.upstreamUrl = argv[++i];
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === '--quiet') {
      opts.quiet = true;
    }
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const quiet = Boolean(cli.quiet);
  const proxy = createWebhookIngressProxy({
    host: cli.host ?? process.env.WEBHOOK_PROXY_HOST ?? DEFAULT_LISTEN_HOST,
    port: cli.port ?? Number(process.env.WEBHOOK_PROXY_PORT || DEFAULT_LISTEN_PORT),
    upstreamUrl: cli.upstreamUrl ?? process.env.WEBHOOK_PROXY_UPSTREAM ?? DEFAULT_UPSTREAM_URL,
    logger: (entry) => {
      if (!quiet) {
        console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
      }
    },
  });

  proxy
    .start()
    .then((info) => {
      console.log(JSON.stringify({ status: 'listening', ...info }));
    })
    .catch((err) => {
      console.error(`Webhook ingress proxy failed to start: ${err.message}`);
      process.exit(1);
    });

  const shutdown = async () => {
    await proxy.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
