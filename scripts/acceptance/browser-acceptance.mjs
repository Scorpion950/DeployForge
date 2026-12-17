import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getFreePort,
  resolveChromeBinary,
  runWithBrowserCleanup,
  shutdownAndCleanupChrome,
} from './chrome-lifecycle.mjs';

const urlIdx = process.argv.indexOf('--url');
const BASE_URL = (
  urlIdx >= 0 && process.argv[urlIdx + 1] ? process.argv[urlIdx + 1] : 'http://localhost:9081'
).replace(/\/+$/, '');
const CHROME_PATH = resolveChromeBinary();

if (!fs.existsSync(CHROME_PATH)) {
  console.error(
    `Chrome binary not found at ${CHROME_PATH}. Set CHROME_PATH to run browser acceptance.`,
  );
  process.exit(1);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(fn, description, timeoutMs = 10000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      lastValue = await fn();
      if (lastValue) {
        return lastValue;
      }
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await wait(intervalMs);
  }
  const suffix = lastError
    ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
    : '';
  throw new Error(`Timed out waiting for ${description}${suffix}`);
}

async function checkTargetReachable(baseUrl) {
  const healthUrl = `${baseUrl}/api/v1/health/ready`;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (err) {
    throw new Error(
      `Target DeployForge application is not ready at ${healthUrl}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

async function run() {
  await checkTargetReachable(BASE_URL);

  const cdpPort = process.env.ACCEPTANCE_CDP_PORT
    ? Number(process.env.ACCEPTANCE_CDP_PORT)
    : await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-chrome-accept-'));
  let chromeStderr = '';

  const chrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--metrics-recording-only',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  chrome.stderr?.on('data', (chunk) => {
    if (chromeStderr.length < 4096) {
      chromeStderr += chunk.toString('utf8');
    }
  });

  let ws = null;
  let sendBrowserClose = null;
  let createdProjectId = null;
  let apiSession = null;
  const emailA = `accept-${crypto.randomUUID().slice(0, 8)}@deployforge.test`;
  const passA = `Accept-${crypto.randomUUID()}-Aa1!`;

  await runWithBrowserCleanup(
    async () => {
      let wsUrl = null;
      for (let i = 0; i < 40; i += 1) {
        if (chrome.exitCode !== null) {
          throw new Error(
            `Chrome exited prematurely with code ${chrome.exitCode}: ${chromeStderr.trim() || 'no stderr'}`,
          );
        }
        try {
          const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
          if (Array.isArray(list) && list[0]?.webSocketDebuggerUrl) {
            wsUrl = list[0].webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until CDP listens
        }
        await wait(200);
      }
      if (!wsUrl) {
        throw new Error(
          `Chrome CDP endpoint failed to start on port ${cdpPort}: ${chromeStderr.trim() || 'timeout'}`,
        );
      }

      ws = new WebSocket(wsUrl);
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', (ev) => reject(new Error(`CDP WebSocket error: ${ev.type}`)), {
          once: true,
        });
      });

      let msgId = 1;
      const pending = new Map();
      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      const requestInfo = new Map();
      let allowExpectedPreAuth401 = false;

      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          pageErrors.push(
            msg.params?.exceptionDetails?.exception?.description ||
              msg.params?.exceptionDetails?.text ||
              'Uncaught exception',
          );
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          consoleErrors.push(JSON.stringify(msg.params.args || []));
        } else if (msg.method === 'Network.requestWillBeSent') {
          requestInfo.set(msg.params.requestId, {
            url: msg.params.request?.url || '',
            method: msg.params.request?.method || 'GET',
          });
        } else if (msg.method === 'Network.responseReceived') {
          const req = requestInfo.get(msg.params.requestId) || {
            url: msg.params.response?.url || '',
            method: 'GET',
          };
          const status = msg.params.response?.status ?? 0;
          if (status >= 400 && req.url.startsWith(BASE_URL)) {
            const isExpectedAuthProbe =
              allowExpectedPreAuth401 &&
              req.method === 'GET' &&
              req.url === `${BASE_URL}/api/v1/auth/session` &&
              status === 401;
            if (!isExpectedAuthProbe) {
              failedRequests.push(`${req.method} ${req.url} -> HTTP ${status}`);
            }
          }
        } else if (msg.method === 'Network.loadingFailed') {
          const req = requestInfo.get(msg.params.requestId) || { url: 'unknown', method: 'GET' };
          if (!msg.params.canceled && req.url.startsWith(BASE_URL)) {
            failedRequests.push(
              `${req.method} ${req.url} -> ${msg.params.errorText || 'loading failed'}`,
            );
          }
        }
      });

      const cdp = (method, params = {}) =>
        new Promise((resolve, reject) => {
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            reject(new Error(`CDP socket not open for ${method}`));
            return;
          }
          const id = msgId++;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });

      sendBrowserClose = () => cdp('Browser.close');

      const evalInPage = async (expression) => {
        const res = await cdp('Runtime.evaluate', {
          awaitPromise: true,
          returnByValue: true,
          expression,
        });
        if (res.exceptionDetails) {
          throw new Error(
            res.exceptionDetails.exception?.description ||
              res.exceptionDetails.text ||
              'Page evaluation threw an exception',
          );
        }
        return res.result?.value;
      };

      const assertNoHorizontalOverflow = async (contextLabel) => {
        const overflow = await evalInPage(
          '({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, overflowX: document.documentElement.scrollWidth > window.innerWidth })',
        );
        if (overflow.overflowX) {
          throw new Error(
            `Horizontal overflow detected (${contextLabel}): scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`,
          );
        }
      };

      const setInputValue = async (selector, value) => {
        const ok = await evalInPage(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false;
          const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (!setter) return false;
          el.focus();
          setter.call(el, ${JSON.stringify(value)});
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
        if (!ok) throw new Error(`Input element not found: ${selector}`);
      };

      const clickElement = async (jsFinderExpression, description) => {
        const clicked = await evalInPage(`(() => {
          const el = (${jsFinderExpression});
          if (!el) return false;
          el.click();
          return true;
        })()`);
        if (!clicked) throw new Error(`Clickable element not found: ${description}`);
      };

      await cdp('Page.enable');
      await cdp('Runtime.enable');
      await cdp('Network.enable');
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });

      allowExpectedPreAuth401 = true;
      await cdp('Page.navigate', { url: `${BASE_URL}/` });
      await waitForCondition(
        () =>
          evalInPage(
            `document.title === 'DeployForge' && /From\\s+code\\s+to\\s+container\\./i.test(document.body.innerText)`,
          ),
        'landing page hydration',
      );
      await assertNoHorizontalOverflow('landing-desktop');

      // Test interactive tab on landing showcase
      await clickElement(
        `Array.from(document.querySelectorAll('[role="tab"]')).find((b) => b.textContent?.includes('Live logs'))`,
        'Live logs landing tab',
      );
      await waitForCondition(
        () => evalInPage(`Boolean(document.querySelector('input[placeholder="Search logs..."]'))`),
        'Live logs tab search input',
      );

      // Navigate via real link to /signup
      await clickElement(
        `Array.from(document.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/signup')`,
        'Get started link to /signup',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/signup' && Boolean(document.querySelector('input[name="email"]')) && Boolean(document.querySelector('input[name="password"]'))`,
          ),
        '/signup form inputs',
      );
      await assertNoHorizontalOverflow('signup-desktop');

      // Toggle password visibility and check input type toggles back and forth cleanly
      await clickElement(
        `document.querySelector('button[aria-label*="password" i]')`,
        'password visibility toggle',
      );
      const pwdTypeVisible = await evalInPage(
        `document.querySelector('input[name="password"]')?.type`,
      );
      if (pwdTypeVisible !== 'text') {
        throw new Error(`Expected password field to become visible text, got "${pwdTypeVisible}"`);
      }
      await clickElement(
        `document.querySelector('button[aria-label*="password" i]')`,
        'password visibility hide toggle',
      );

      // Sign up disposable account via real UI form (uses real GET /api/v1/auth/csrf + POST /api/v1/auth/signup)
      await setInputValue('input[name="displayName"]', 'Accept User');
      await setInputValue('input[name="email"]', emailA);
      await setInputValue('input[name="password"]', passA);
      await clickElement(`document.querySelector('form button[type="submit"]')`, 'signup submit');

      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/workspace' && document.body.innerText.includes('Projects')`,
          ),
        'post-signup redirect to /workspace',
      );
      allowExpectedPreAuth401 = false;
      await assertNoHorizontalOverflow('workspace-desktop');

      // Create disposable project via UI (/projects/new)
      const projectName = `accept-proj-${crypto.randomUUID().slice(0, 6)}`;
      await clickElement(
        `Array.from(document.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/projects/new')`,
        'Create project CTA',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/projects/new' && Boolean(document.querySelector('input[name="name"]'))`,
          ),
        '/projects/new form',
      );
      await setInputValue('input[name="name"]', projectName);
      await setInputValue('textarea[name="description"]', 'Disposable browser acceptance project');
      await clickElement(
        `document.querySelector('form button[type="submit"]')`,
        'create project submit',
      );

      await waitForCondition(
        () =>
          evalInPage(
            `/^\\/projects\\/[0-9a-f-]+$/i.test(window.location.pathname) && document.body.innerText.includes(${JSON.stringify(projectName)})`,
          ),
        'redirect to created project detail page',
      );
      const projectPath = await evalInPage('window.location.pathname');
      createdProjectId = projectPath.split('/').pop();
      await assertNoHorizontalOverflow('project-detail-desktop');

      // Switch tabs across project dashboard (Builds -> Monitoring -> Environment -> Settings)
      await clickElement(
        `Array.from(document.querySelectorAll('[role="tab"]')).find((b) => b.textContent?.includes('Builds'))`,
        'Builds tab',
      );
      await waitForCondition(
        () => evalInPage(`Boolean(document.querySelector('#project-tabpanel-builds'))`),
        'Builds tab panel',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('[role="tab"]')).find((b) => b.textContent?.includes('Monitoring'))`,
        'Monitoring tab',
      );
      await waitForCondition(
        () => evalInPage(`Boolean(document.querySelector('#project-tabpanel-monitoring'))`),
        'Monitoring tab panel',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('[role="tab"]')).find((b) => b.textContent?.includes('Environment'))`,
        'Environment tab',
      );
      await waitForCondition(
        () => evalInPage(`Boolean(document.querySelector('#project-tabpanel-environment'))`),
        'Environment tab panel',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('[role="tab"]')).find((b) => b.textContent?.includes('Settings'))`,
        'Settings tab',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `Boolean(document.querySelector('#project-tabpanel-settings')) && document.body.innerText.includes('Delete project')`,
          ),
        'Settings tab Delete project card',
      );

      // Navigate via sidebar to Notifications and verify filter toggle
      await clickElement(
        `Array.from(document.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/notifications')`,
        'Notifications sidebar link',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/notifications' && document.body.innerText.includes('Notifications') && document.body.innerText.includes('Unread only')`,
          ),
        '/notifications page',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Unread only')`,
        'Unread only filter button',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `Array.from(document.querySelectorAll('button')).some((b) => b.getAttribute('aria-pressed') === 'true' && b.textContent?.includes('Showing unread'))`,
          ),
        'Notifications unread filter toggle state',
      );
      await assertNoHorizontalOverflow('notifications-desktop');

      // Mobile 390x844 responsive + reduced motion + mobile drawer check
      await cdp('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await wait(150);
      await assertNoHorizontalOverflow('notifications-mobile');

      await clickElement(
        `document.querySelector('button[aria-label="Workspace menu"]')`,
        'mobile Workspace menu drawer button',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `Boolean(document.querySelector('nav[aria-label="Mobile workspace navigation"]'))`,
          ),
        'mobile navigation drawer',
      );
      await clickElement(
        `document.querySelector('nav[aria-label="Mobile workspace navigation"] a[href="/workspace"]')`,
        'mobile drawer Projects link',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/workspace' && document.body.innerText.includes(${JSON.stringify(projectName)})`,
          ),
        'mobile navigation back to /workspace',
      );
      await assertNoHorizontalOverflow('workspace-mobile');

      // Restore desktop viewport, open project Settings and delete disposable project via UI modal
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await clickElement(
        `Array.from(document.querySelectorAll('a')).find((a) => a.getAttribute('href') === ${JSON.stringify(projectPath)})`,
        'project link on /workspace',
      );
      await waitForCondition(
        () => evalInPage(`window.location.pathname === ${JSON.stringify(projectPath)}`),
        'project detail revisit',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('[role="tab"]')).find((b) => b.textContent?.includes('Settings'))`,
        'Settings tab for deletion',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `Array.from(document.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Delete project')`,
          ),
        'Delete project trigger button',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete project')`,
        'Delete project trigger',
      );
      await waitForCondition(
        () => evalInPage(`Boolean(document.querySelector('[role="dialog"]'))`),
        'Delete project confirmation modal',
      );
      await clickElement(
        `Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => b.textContent?.trim() === 'Delete project')`,
        'Confirm Delete project modal button',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/workspace' && !document.body.innerText.includes(${JSON.stringify(projectName)})`,
          ),
        'redirect to /workspace after project deletion',
      );
      const deletedProjectId = createdProjectId;
      createdProjectId = null;

      // Navigate to Account settings, verify /account overflow, and sign out via UI
      await clickElement(
        `Array.from(document.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/account')`,
        'Account settings link',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/account' && document.body.innerText.includes('Current session')`,
          ),
        '/account page',
      );
      await assertNoHorizontalOverflow('account-desktop');

      allowExpectedPreAuth401 = true;
      await clickElement(
        `Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Sign out')`,
        'Sign out button on /account',
      );
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/' || window.location.pathname === '/login'`,
          ),
        'sign out navigation',
      );

      await cdp('Page.navigate', { url: `${BASE_URL}/login` });
      await waitForCondition(
        () =>
          evalInPage(
            `window.location.pathname === '/login' && Boolean(document.querySelector('input[name="email"]'))`,
          ),
        '/login page',
      );
      await assertNoHorizontalOverflow('login-desktop');

      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await wait(150);
      await assertNoHorizontalOverflow('login-mobile');

      await setInputValue('input[name="email"]', emailA);
      await setInputValue('input[name="password"]', passA);
      await clickElement(`document.querySelector('form button[type="submit"]')`, 'login submit');
      await waitForCondition(
        () => evalInPage(`window.location.pathname === '/workspace'`),
        'post-login redirect to /workspace',
      );

      // Verify API CSRF enforcement & deleted project 404 using a separate clean HTTP check (preserving browser session)
      const unauthCsrfCheck = await fetch(`${BASE_URL}/api/v1/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: BASE_URL },
        body: JSON.stringify({
          email: `csrf-${crypto.randomUUID().slice(0, 6)}@deployforge.test`,
          password: passA,
          displayName: 'CSRF Check',
        }),
      });
      if (unauthCsrfCheck.status !== 403) {
        throw new Error(`Expected 403 for signup without CSRF token, got HTTP ${unauthCsrfCheck.status}`);
      }

      const csrfRes = await fetch(`${BASE_URL}/api/v1/auth/csrf`);
      if (!csrfRes.ok) throw new Error(`CSRF endpoint failed: HTTP ${csrfRes.status}`);
      const preCookies = (csrfRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      const { csrfToken: preCsrf } = await csrfRes.json();

      const loginApi = await fetch(`${BASE_URL}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: BASE_URL,
          Cookie: preCookies,
          'x-csrf-token': preCsrf,
        },
        body: JSON.stringify({ email: emailA, password: passA }),
      });
      if (!loginApi.ok) {
        throw new Error(`Disposable API login check failed: HTTP ${loginApi.status}`);
      }
      const sessionCookies = (loginApi.headers.getSetCookie?.() ?? [])
        .map((c) => c.split(';')[0])
        .join('; ');
      const sessionCsrf = decodeURIComponent(/df_csrf=([^;]+)/.exec(sessionCookies)?.[1] || '');
      apiSession = { cookies: sessionCookies, csrf: sessionCsrf };

      const missingProjRes = await fetch(`${BASE_URL}/api/v1/projects/${deletedProjectId}`, {
        headers: { Cookie: sessionCookies },
      });
      if (missingProjRes.status !== 404) {
        throw new Error(`Expected deleted project to return 404, got HTTP ${missingProjRes.status}`);
      }

      if (consoleErrors.length > 0 || pageErrors.length > 0 || failedRequests.length > 0) {
        throw new Error(
          `Browser runtime errors detected: consoleErrors=${JSON.stringify(consoleErrors)} pageErrors=${JSON.stringify(pageErrors)} failedRequests=${JSON.stringify(failedRequests)}`,
        );
      }

      console.log(
        JSON.stringify({
          ok: true,
          targetUrl: BASE_URL,
          desktopOverflowX: false,
          mobileOverflowX: false,
          consoleErrors: 0,
          pageErrors: 0,
          failedRequests: 0,
        }),
      );
    },
    async () => {
      if (createdProjectId) {
        try {
          if (!apiSession) {
            const csrfRes = await fetch(`${BASE_URL}/api/v1/auth/csrf`);
            if (csrfRes.ok) {
              const preCookies = (csrfRes.headers.getSetCookie?.() ?? [])
                .map((c) => c.split(';')[0])
                .join('; ');
              const { csrfToken: preCsrf } = await csrfRes.json();
              const loginRes = await fetch(`${BASE_URL}/api/v1/auth/login`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Origin: BASE_URL,
                  Cookie: preCookies,
                  'x-csrf-token': preCsrf,
                },
                body: JSON.stringify({ email: emailA, password: passA }),
              });
              if (loginRes.ok) {
                const cookies = (loginRes.headers.getSetCookie?.() ?? [])
                  .map((c) => c.split(';')[0])
                  .join('; ');
                const csrf = decodeURIComponent(/df_csrf=([^;]+)/.exec(cookies)?.[1] || '');
                apiSession = { cookies, csrf };
              }
            }
          }
          if (apiSession) {
            await fetch(`${BASE_URL}/api/v1/projects/${createdProjectId}`, {
              method: 'DELETE',
              headers: {
                Origin: BASE_URL,
                Cookie: apiSession.cookies,
                'x-csrf-token': apiSession.csrf,
              },
            });
          }
        } catch {
          // Best-effort disposable project cleanup; never mask primary error or skip Chrome cleanup
        }
      }
      await shutdownAndCleanupChrome({
        ws,
        sendBrowserClose,
        chrome,
        userDataDir,
      });
    },
  );
}

run().catch((err) => {
  console.error('[BROWSER_ACCEPTANCE_FAILED]');
  if (err instanceof AggregateError) {
    console.error('Primary browser error:', err.errors[0]);
    console.error('Cleanup error:', err.errors[1]);
  } else {
    console.error(err);
  }
  process.exit(1);
});
