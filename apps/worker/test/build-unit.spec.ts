import { describe, expect, it } from 'vitest';
import {
  formatStructuredLog,
  redactSensitiveText,
} from '@deployforge/contracts';
import { buildStagedContextPlan } from '../src/build-templates';
import { createTarGzBuffer, sanitizeTarballBuffer } from '../src/tar-archive';

describe('Container build isolation, templates, and redaction unit checks', () => {
  it('sanitizes GitHub tarballs: strips top-level folder, excludes .git/.env/keys, and rejects path traversal', () => {
    const validTar = createTarGzBuffer([
      { path: 'org-repo-abc1234/app/package.json', content: Buffer.from('{"name":"app"}') },
      { path: 'org-repo-abc1234/app/server.js', content: Buffer.from('console.log(1)') },
      { path: 'org-repo-abc1234/.git/config', content: Buffer.from('secret') },
      { path: 'org-repo-abc1234/.env', content: Buffer.from('DB_PASS=123') },
      { path: 'org-repo-abc1234/.env.example', content: Buffer.from('DB_PASS=') },
      { path: 'org-repo-abc1234/private.pem', content: Buffer.from('KEY') },
    ]);

    const cleaned = sanitizeTarballBuffer(validTar, {
      maxExtractedBytes: 1024 * 1024,
      stripTopLevelDir: true,
    });
    const paths = cleaned.map((e) => e.path);
    expect(paths).toContain('app/package.json');
    expect(paths).toContain('app/server.js');
    expect(paths).toContain('.env.example');
    expect(paths).not.toContain('.git/config');
    expect(paths).not.toContain('.env');
    expect(paths).not.toContain('private.pem');

    const traversalTar = createTarGzBuffer([
      { path: 'org-repo-abc1234/../../etc/passwd', content: Buffer.from('x') },
    ]);
    expect(() =>
      sanitizeTarballBuffer(traversalTar, { maxExtractedBytes: 1024 * 1024 }),
    ).toThrow(/traversal/i);
  });

  it('generates controlled multi-stage Dockerfiles for REACT_VITE (public VITE_* only), NODE_SERVICE, and DOCKERFILE', () => {
    // REACT_VITE with pnpm lockfile and real test script
    const vitePlan = buildStagedContextPlan({
      entries: [
        {
          path: 'web/package.json',
          type: 'file',
          mode: 0o644,
          content: Buffer.from(
            JSON.stringify({
              name: 'web',
              scripts: { test: 'vitest run', build: 'vite build' },
            }),
          ),
        },
        {
          path: 'web/pnpm-lock.yaml',
          type: 'file',
          mode: 0o644,
          content: Buffer.from('lockfileVersion: 9.0'),
        },
      ],
      config: {
        framework: 'REACT_VITE',
        repoRoot: 'web',
        buildCommand: 'pnpm build',
        outputDirectory: 'dist',
        startCommand: null,
        containerPort: null,
        dockerfilePath: null,
        healthCheckPath: null,
      },
      variableRefs: [
        { key: 'VITE_API_URL', isSecret: false, version: 1 },
        { key: 'PRIVATE_API_KEY', isSecret: true, version: 1 },
        { key: 'RUNTIME_ONLY', isSecret: false, version: 1 },
      ],
      plainVariablesByKey: new Map([
        ['VITE_API_URL', 'https://api.example.com'],
        ['RUNTIME_ONLY', 'should-not-be-build-arg'],
      ]),
    });

    expect(vitePlan.packageManager).toBe('pnpm');
    expect(vitePlan.hasRealTestScript).toBe(true);
    expect(vitePlan.publicBuildArgs).toEqual({
      VITE_API_URL: 'https://api.example.com',
    });
    const viteDf = vitePlan.contextFiles
      .find((f) => f.path === 'control/Dockerfile')!
      .content.toString('utf8');
    expect(viteDf).toContain('pnpm install --frozen-lockfile');
    expect(viteDf).toContain('pnpm test');
    expect(viteDf).toContain('try_files $uri $uri/ /index.html;');
    expect(viteDf).not.toContain('PRIVATE_API_KEY');
    expect(viteDf).not.toContain('RUNTIME_ONLY');

    // NODE_SERVICE with npm default placeholder test script (like app/package.json)
    const nodePlan = buildStagedContextPlan({
      entries: [
        {
          path: 'app/package.json',
          type: 'file',
          mode: 0o644,
          content: Buffer.from(
            JSON.stringify({
              name: 'app',
              scripts: {
                test: 'echo "Error: no test specified" && exit 1',
                start: 'node server.js',
              },
            }),
          ),
        },
      ],
      config: {
        framework: 'NODE_SERVICE',
        repoRoot: 'app',
        buildCommand: null,
        outputDirectory: null,
        startCommand: 'npm start',
        containerPort: 3000,
        dockerfilePath: null,
        healthCheckPath: '/',
      },
      variableRefs: [{ key: 'DB_PASSWORD', isSecret: true, version: 1 }],
      plainVariablesByKey: new Map(),
    });

    expect(nodePlan.packageManager).toBe('npm');
    expect(nodePlan.hasRealTestScript).toBe(false);
    const nodeDf = nodePlan.contextFiles
      .find((f) => f.path === 'control/Dockerfile')!
      .content.toString('utf8');
    expect(nodeDf).toContain('USER node');
    expect(nodeDf).toContain('EXPOSE 3000');
    expect(nodeDf).toContain('[DF_STAGE:TESTS] [SKIPPED]');
    expect(nodeDf).not.toContain('DB_PASSWORD');

    // Missing Dockerfile throws
    expect(() =>
      buildStagedContextPlan({
        entries: [
          { path: 'README.md', type: 'file', mode: 0o644, content: Buffer.from('hi') },
        ],
        config: {
          framework: 'DOCKERFILE',
          repoRoot: '.',
          buildCommand: null,
          outputDirectory: null,
          startCommand: null,
          containerPort: 8080,
          dockerfilePath: 'missing/Dockerfile',
          healthCheckPath: null,
        },
        variableRefs: [],
        plainVariablesByKey: new Map(),
      }),
    ).toThrow(/MISSING_DOCKERFILE|was not found/i);
  });

  it('redacts tokens, ANSI escapes, and secrets in structured logs', () => {
    const raw =
      '\x1b[31mError\x1b[0m calling https://x-access-token:secret123@github.com with ghs_abc1234567890xyz and my-secret-val';
    const sanitized = redactSensitiveText(raw, ['my-secret-val']);
    expect(sanitized).not.toContain('\x1b[');
    expect(sanitized).not.toContain('ghs_abc1234567890xyz');
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).not.toContain('my-secret-val');

    const log = formatStructuredLog({
      deploymentId: 'prep-1',
      runId: 'run-1',
      projectId: 'proj-1',
      attemptNumber: 1,
      stage: 'BUILDING',
      severity: 'INFO',
      message: 'Token ghp_secret99999999 redacted',
      correlationId: 'corr-1',
    });
    expect(log).toMatchObject({
      deploymentId: 'prep-1',
      runId: 'run-1',
      projectId: 'proj-1',
      attemptNumber: 1,
      stage: 'BUILDING',
      severity: 'INFO',
      correlationId: 'corr-1',
    });
    expect(log.message).not.toContain('ghp_secret99999999');
  });
});
