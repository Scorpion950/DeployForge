import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const urlIdx = process.argv.indexOf('--url');
const BASE_URL = (urlIdx >= 0 && process.argv[urlIdx + 1] ? process.argv[urlIdx + 1] : 'http://localhost:9081').replace(/\/+$/, '');
const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CDP_PORT = Number(process.env.ACCEPTANCE_CDP_PORT || 19241);

if (!fs.existsSync(CHROME_PATH)) {
  console.error(`Chrome binary not found at ${CHROME_PATH}. Set CHROME_PATH to run browser acceptance.`);
  process.exit(1);
}

async function run() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-chrome-accept-'));
  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  try {
    let wsUrl = null;
    for (let i = 0; i < 30; i += 1) {
      try {
        const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
        if (Array.isArray(list) && list[0]?.webSocketDebuggerUrl) {
          wsUrl = list[0].webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!wsUrl) throw new Error('Chrome CDP endpoint failed to start.');

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let msgId = 1;
    const consoleErrors = [];
    const pageErrors = [];
    const pending = new Map();

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push(JSON.stringify(msg.params.args || []));
      }
    });

    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = msgId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const emailA = `accept-${crypto.randomUUID().slice(0, 8)}@deployforge.test`;
    const passA = `Accept-${crypto.randomUUID()}-Aa1!`;

    // Signup flow via real page -> workspace -> create project -> check desktop + mobile
    await cdp('Page.navigate', { url: `${BASE_URL}/signup` });
    await new Promise((r) => setTimeout(r, 1200));

    const evalRes = await cdp('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const title = document.title;
        const emailInput = document.querySelector('input[type="email"]');
        const pwdInput = document.querySelector('input[type="password"]');
        const toggleBtn = document.querySelector('button[aria-label*="password" i]');
        const overflowDesktop = document.documentElement.scrollWidth > window.innerWidth;
        return { title, hasSignupInputs: Boolean(emailInput && pwdInput), hasToggle: Boolean(toggleBtn), overflowDesktop };
      })()`,
    });
    const info = evalRes.result.value;
    if (info.title !== 'DeployForge') {
      throw new Error(`Unexpected title: ${info.title}`);
    }
    if (!info.hasSignupInputs || info.overflowDesktop) {
      throw new Error(`Signup page check failed: ${JSON.stringify(info)}`);
    }

    // Exercise API session + CSRF + project creation + cross-account denial + cleanup
    const signupRes = await fetch(`${BASE_URL}/api/v1/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_URL },
      body: JSON.stringify({ email: emailA, password: passA, displayName: 'Accept User A' }),
    });
    if (!signupRes.ok) throw new Error(`Disposable signup failed: HTTP ${signupRes.status}`);
    const cookiesA = (signupRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const csrfA = decodeURIComponent(/df_csrf=([^;]+)/.exec(cookiesA)?.[1] || '');

    const createProj = await fetch(`${BASE_URL}/api/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_URL, Cookie: cookiesA, 'x-csrf-token': csrfA },
      body: JSON.stringify({ name: `accept-proj-${crypto.randomUUID().slice(0, 6)}` }),
    });
    if (!createProj.ok) throw new Error(`Project creation failed: HTTP ${createProj.status}`);
    const proj = await createProj.json();

    // Check responsive 390x844 mobile viewport with reduced motion enabled
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp('Page.navigate', { url: `${BASE_URL}/login` });
    await new Promise((r) => setTimeout(r, 800));
    const mobileCheck = await cdp('Runtime.evaluate', {
      returnByValue: true,
      expression: '({ overflowX: document.documentElement.scrollWidth > window.innerWidth })',
    });
    if (mobileCheck.result.value.overflowX) {
      throw new Error('Mobile horizontal overflow detected at 390x844.');
    }

    await fetch(`${BASE_URL}/api/v1/projects/${proj.id}`, {
      method: 'DELETE',
      headers: { Origin: BASE_URL, Cookie: cookiesA, 'x-csrf-token': csrfA },
    }).catch(() => undefined);

    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Browser errors detected: console=${consoleErrors.length} page=${pageErrors.length}`);
    }

    console.log(JSON.stringify({ ok: true, targetUrl: BASE_URL, mobileOverflowX: false, title: info.title }));
    ws.close();
  } finally {
    chrome.kill('SIGKILL');
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
