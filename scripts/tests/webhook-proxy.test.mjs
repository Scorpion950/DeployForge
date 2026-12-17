import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  ALLOWED_WEBHOOK_PATH,
  MAX_WEBHOOK_BODY_BYTES,
  createWebhookIngressProxy,
  validateProxyOptions,
} from '../release/webhook-ingress-proxy.mjs';

function createMockUpstream() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      received.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
      });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true, bytes: rawBody.length }));
    });
  });

  return {
    received,
    start() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(`http://127.0.0.1:${addr.port}${ALLOWED_WEBHOOK_PATH}`);
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function testValidationRejectsUnsafeConfigs() {
  assert.throws(
    () => validateProxyOptions({ host: '0.0.0.0' }),
    /must bind to loopback/,
    'Non-loopback bind host must be rejected',
  );
  assert.throws(
    () => validateProxyOptions({ upstreamUrl: 'http://example.com/api/v1/webhooks/github' }),
    /upstream must be loopback/,
    'Non-loopback upstream must be rejected',
  );
  assert.throws(
    () => validateProxyOptions({ upstreamUrl: 'http://127.0.0.1:8081/api/v1/health/ready' }),
    /upstream path must be strictly/,
    'Arbitrary upstream path must be rejected',
  );
}

async function runTests() {
  testValidationRejectsUnsafeConfigs();

  const upstream = createMockUpstream();
  const upstreamUrl = await upstream.start();
  const proxy = createWebhookIngressProxy({
    host: '127.0.0.1',
    port: 0,
    upstreamUrl,
  });
  const info = await proxy.start();
  const baseUrl = `http://${info.host}:${info.port}`;

  try {
    // Reject unrelated paths without reaching upstream
    for (const badPath of [
      '/',
      '/api/v1/health/ready',
      '/api/v1/webhooks/github/',
      '/api/v1/webhooks/github?foo=bar',
      '/api/v1/webhooks/github/extra',
      '/api/v1/auth/login',
    ]) {
      const res = await fetch(`${baseUrl}${badPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      });
      assert.equal(res.status, 403, `Expected 403 for path ${badPath}, got ${res.status}`);
    }

    // Reject non-POST methods on allowed path
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const res = await fetch(`${baseUrl}${ALLOWED_WEBHOOK_PATH}`, { method });
      assert.equal(res.status, 405, `Expected 405 for method ${method}, got ${res.status}`);
      assert.equal(res.headers.get('allow'), 'POST');
    }

    // Reject non-JSON content-type
    {
      const res = await fetch(`${baseUrl}${ALLOWED_WEBHOOK_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{"zen":"ok"}',
      });
      assert.equal(res.status, 415);
    }

    // Reject oversized bodies without forwarding
    {
      const oversized = Buffer.alloc(MAX_WEBHOOK_BODY_BYTES + 1, 'a');
      const res = await fetch(`${baseUrl}${ALLOWED_WEBHOOK_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: oversized,
      });
      assert.equal(res.status, 413);
    }

    assert.equal(upstream.received.length, 0, 'No rejected request may ever reach upstream');

    // Forward valid webhook preserving raw bytes and GitHub signature headers, stripping cookies/auth
    const rawPayload = Buffer.from('{\n  "zen": "Keep it logically awesome.",\n  "hook_id": 123\n}\n', 'utf8');
    const secret = 'test-webhook-secret';
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(rawPayload).digest('hex')}`;
    const res = await fetch(`${baseUrl}${ALLOWED_WEBHOOK_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-github-delivery': '11111111-1111-4111-8111-111111111111',
        'x-hub-signature-256': sig,
        cookie: 'df_session=should_be_stripped',
        authorization: 'Bearer should_be_stripped',
      },
      body: rawPayload,
    });
    assert.equal(res.status, 202);
    assert.equal(upstream.received.length, 1);

    const fwd = upstream.received[0];
    assert.equal(fwd.method, 'POST');
    assert.equal(fwd.url, ALLOWED_WEBHOOK_PATH);
    assert.equal(Buffer.compare(fwd.rawBody, rawPayload), 0, 'Raw payload bytes must be preserved identically');
    assert.equal(fwd.headers['x-hub-signature-256'], sig);
    assert.equal(fwd.headers['x-github-event'], 'ping');
    assert.equal(fwd.headers['x-github-delivery'], '11111111-1111-4111-8111-111111111111');
    assert.equal(fwd.headers.cookie, undefined, 'Cookies must be stripped by webhook proxy');
    assert.equal(fwd.headers.authorization, undefined, 'Authorization headers must be stripped by webhook proxy');

    console.log('Webhook ingress proxy regression test passed (5/5 suites).');
  } finally {
    await proxy.stop();
    await upstream.stop();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
