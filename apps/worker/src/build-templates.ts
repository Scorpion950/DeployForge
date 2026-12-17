import * as path from 'node:path';
import type {
  PreparedConfigSnapshotDto,
  PreparedVariableRefDto,
} from '@deployforge/contracts';
import { PreflightError } from './github-preflight.client';
import type { SanitizedArchiveEntry } from './tar-archive';

export type PackageManagerKind = 'pnpm' | 'yarn' | 'npm-ci' | 'npm';

export interface StagedBuildPlan {
  contextFiles: Array<{ path: string; mode?: number; content: Buffer }>;
  dockerfileRelativePath: string;
  contextRelativePath: string;
  publicBuildArgs: Record<string, string>;
  packageManager: PackageManagerKind | null;
  hasRealTestScript: boolean;
}

function joinContextPath(root: string, rel: string): string {
  if (root === '.' || root === '') {
    return rel;
  }
  return `${root}/${rel}`;
}

export function detectPackageManager(
  entriesByPath: Map<string, SanitizedArchiveEntry>,
  repoRoot: string,
): PackageManagerKind {
  if (entriesByPath.has(joinContextPath(repoRoot, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  if (entriesByPath.has(joinContextPath(repoRoot, 'yarn.lock'))) {
    return 'yarn';
  }
  if (entriesByPath.has(joinContextPath(repoRoot, 'package-lock.json'))) {
    return 'npm-ci';
  }
  return 'npm';
}

export function hasConfiguredTestScript(packageJsonBuffer: Buffer): boolean {
  try {
    const pkg = JSON.parse(packageJsonBuffer.toString('utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const testScript = pkg.scripts?.test;
    if (typeof testScript !== 'string') {
      return false;
    }
    const trimmed = testScript.trim();
    if (!trimmed) {
      return false;
    }
    if (trimmed.includes('no test specified')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getInstallCommands(pm: PackageManagerKind): string[] {
  switch (pm) {
    case 'pnpm':
      return ['corepack enable', 'pnpm install --frozen-lockfile'];
    case 'yarn':
      return ['corepack enable', 'yarn install --frozen-lockfile'];
    case 'npm-ci':
      return ['npm ci'];
    case 'npm':
      return ['npm install'];
  }
}

function getTestCommand(pm: PackageManagerKind): string {
  switch (pm) {
    case 'pnpm':
      return 'pnpm test';
    case 'yarn':
      return 'yarn test';
    case 'npm-ci':
    case 'npm':
      return 'npm test';
  }
}

function escapeDockerfileJsonArg(val: string): string {
  return JSON.stringify(val);
}

export function buildStagedContextPlan(params: {
  entries: SanitizedArchiveEntry[];
  config: PreparedConfigSnapshotDto;
  variableRefs: PreparedVariableRefDto[];
  plainVariablesByKey: Map<string, string>;
}): StagedBuildPlan {
  const { entries, config, variableRefs, plainVariablesByKey } = params;
  const entriesByPath = new Map<string, SanitizedArchiveEntry>();
  for (const entry of entries) {
    entriesByPath.set(entry.path, entry);
  }

  const repoRoot = config.repoRoot || '.';
  if (repoRoot !== '.') {
    const prefix = `${repoRoot}/`;
    const rootExists =
      entriesByPath.has(repoRoot) ||
      entries.some((e) => e.path.startsWith(prefix));
    if (!rootExists) {
      throw new PreflightError(
        'MISSING_REPO_ROOT',
        `Configured repository root "${repoRoot}" does not exist in the selected commit.`,
        false,
      );
    }
  }

  // Scope staged context files cleanly under context/ and generated control files under control/
  const stagedFiles: Array<{ path: string; mode?: number; content: Buffer }> = [];
  for (const entry of entries) {
    if (entry.type === 'file') {
      stagedFiles.push({
        path: `context/${entry.path}`,
        mode: entry.mode,
        content: entry.content,
      });
    }
  }

  const contextRelativePath =
    repoRoot === '.' ? 'context' : `context/${repoRoot}`;

  if (config.framework === 'DOCKERFILE') {
    const dockerfileRel = config.dockerfilePath || 'Dockerfile';
    if (!entriesByPath.has(dockerfileRel)) {
      throw new PreflightError(
        'MISSING_DOCKERFILE',
        `Configured Dockerfile "${dockerfileRel}" was not found in the selected commit.`,
        false,
      );
    }

    const contextPrefix = repoRoot === '.' ? '' : `${repoRoot}/`;
    const normalizedDfDir = path.posix.dirname(dockerfileRel);
    if (
      repoRoot !== '.' &&
      dockerfileRel !== `${repoRoot}/Dockerfile` &&
      !dockerfileRel.startsWith(contextPrefix) &&
      normalizedDfDir === '.'
    ) {
      // Allow Dockerfile outside repoRoot inside sanitized repo archive
    }

    return {
      contextFiles: stagedFiles,
      dockerfileRelativePath: `context/${dockerfileRel}`,
      contextRelativePath,
      publicBuildArgs: {},
      packageManager: null,
      hasRealTestScript: false,
    };
  }

  const pkgPath = joinContextPath(repoRoot, 'package.json');
  const pkgEntry = entriesByPath.get(pkgPath);

  if (config.framework === 'REACT_VITE' && !pkgEntry) {
    throw new PreflightError(
      'MISSING_PACKAGE_JSON',
      `No package.json found at "${pkgPath}" for ${config.framework} application.`,
      false,
    );
  }

  let hasZeroDependencies: boolean;
  if (pkgEntry) {
    try {
      const parsedPkg = JSON.parse(pkgEntry.content.toString('utf8')) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      const depCount =
        Object.keys(parsedPkg.dependencies || {}).length +
        Object.keys(parsedPkg.devDependencies || {}).length;
      hasZeroDependencies = depCount === 0;
    } catch {
      hasZeroDependencies = false;
    }
  } else {
    hasZeroDependencies = true;
  }

  const pm = pkgEntry ? detectPackageManager(entriesByPath, repoRoot) : 'npm';
  const hasLockfile =
    entriesByPath.has(joinContextPath(repoRoot, 'pnpm-lock.yaml')) ||
    entriesByPath.has(joinContextPath(repoRoot, 'yarn.lock')) ||
    entriesByPath.has(joinContextPath(repoRoot, 'package-lock.json'));
  const hasRealTest = pkgEntry ? hasConfiguredTestScript(pkgEntry.content) : false;
  const installCmds = getInstallCommands(pm);
  const testCmd = getTestCommand(pm);

  if (config.framework === 'REACT_VITE') {
    const buildCmd = config.buildCommand || 'npm run build';
    const outputDir = config.outputDirectory || 'dist';

    // Public VITE_* non-secret build variables only; NEVER pass secret or non-VITE variables.
    const publicBuildArgs: Record<string, string> = {};
    for (const ref of variableRefs) {
      if (!ref.isSecret && ref.key.startsWith('VITE_')) {
        const val = plainVariablesByKey.get(ref.key);
        if (val !== undefined) {
          publicBuildArgs[ref.key] = val;
        }
      }
    }

    const argLines = Object.keys(publicBuildArgs).map((k) => `ARG ${k}\nENV ${k}=$${k}`);
    const skipReactDepInstall = !hasLockfile && hasZeroDependencies;
    const runtimeLines: string[] = [
      '# syntax=docker/dockerfile:1',
      'FROM node:24-alpine AS builder',
      'WORKDIR /app',
      'COPY . .',
      skipReactDepInstall
        ? 'RUN echo "[DF_STAGE:DEPENDENCY_INSTALL] [SKIPPED] No dependencies declared in package.json"'
        : `RUN echo "[DF_STAGE:DEPENDENCY_INSTALL] Installing dependencies via ${pm}" && ${installCmds.join(' && ')}`,
      hasRealTest
        ? `RUN echo "[DF_STAGE:TESTS] Running application test suite" && ${testCmd}`
        : 'RUN echo "[DF_STAGE:TESTS] [SKIPPED] No test suite configured in package.json"',
      ...argLines,
      `RUN echo "[DF_STAGE:APP_BUILD] Building static application" && sh -c ${escapeDockerfileJsonArg(buildCmd)} && test -d ${escapeDockerfileJsonArg(outputDir)} && [ "$(ls -A ${escapeDockerfileJsonArg(outputDir)})" ]`,
      'FROM nginx:stable-alpine AS runtime',
      'RUN echo "[DF_STAGE:IMAGE_GENERATION] Packaging unprivileged static SPA image"',
      `COPY --from=builder /app/${outputDir} /usr/share/nginx/html`,
      `RUN rm -f /docker-entrypoint.d/10-listen-on-ipv6-by-default.sh && sed -i 's|/run/nginx.pid|/tmp/nginx.pid|' /etc/nginx/nginx.conf && chown -R nginx:nginx /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /usr/share/nginx/html`,
      `COPY <<'EOF' /etc/nginx/conf.d/default.conf`,
      'server {',
      '    listen 8080;',
      '    server_name _;',
      '    root /usr/share/nginx/html;',
      '    index index.html;',
      '    location / {',
      '        try_files $uri $uri/ /index.html;',
      '    }',
      '}',
      'EOF',
      'USER nginx',
      'EXPOSE 8080',
      'CMD ["nginx", "-g", "daemon off;"]',
      '',
    ];

    stagedFiles.push({
      path: 'control/Dockerfile',
      mode: 0o644,
      content: Buffer.from(runtimeLines.join('\n'), 'utf8'),
    });

    return {
      contextFiles: stagedFiles,
      dockerfileRelativePath: 'control/Dockerfile',
      contextRelativePath,
      publicBuildArgs,
      packageManager: pm,
      hasRealTestScript: hasRealTest,
    };
  }

  // NODE_SERVICE
  const startCmd = config.startCommand || 'npm start';
  const port = config.containerPort || 3000;
  const buildCmd = config.buildCommand;
  const skipDependencyInstall = !hasLockfile && hasZeroDependencies;

  if (!pkgEntry && /^\s*(npm|pnpm|yarn)\b/.test(startCmd)) {
    throw new PreflightError(
      'MISSING_PACKAGE_JSON',
      `No package.json found at "${pkgPath}" while start command "${startCmd}" requires a Node package script.`,
      false,
    );
  }

  const nodeLines: string[] = [
    '# syntax=docker/dockerfile:1',
    'FROM node:24-alpine AS builder',
    'WORKDIR /app',
    'COPY . .',
    skipDependencyInstall
      ? 'RUN echo "[DF_STAGE:DEPENDENCY_INSTALL] [SKIPPED] Dependency-free Node project (no dependencies declared)"'
      : `RUN echo "[DF_STAGE:DEPENDENCY_INSTALL] Installing dependencies via ${pm}" && ${installCmds.join(' && ')}`,
    hasRealTest
      ? `RUN echo "[DF_STAGE:TESTS] Running application test suite" && ${testCmd}`
      : 'RUN echo "[DF_STAGE:TESTS] [SKIPPED] No test suite configured in package.json"',
    buildCmd
      ? `RUN echo "[DF_STAGE:APP_BUILD] Running build command" && sh -c ${escapeDockerfileJsonArg(buildCmd)}`
      : 'RUN echo "[DF_STAGE:APP_BUILD] [SKIPPED] No build command configured"',
    'FROM node:24-alpine AS runtime',
    'WORKDIR /app',
    'RUN echo "[DF_STAGE:IMAGE_GENERATION] Packaging Node.js service image with non-root user"',
    'COPY --from=builder --chown=node:node /app /app',
    `ENV NODE_ENV=production PORT=${port}`,
    `EXPOSE ${port}`,
    'USER node',
    `CMD ["sh", "-c", ${escapeDockerfileJsonArg(startCmd)}]`,
    '',
  ];

  stagedFiles.push({
    path: 'control/Dockerfile',
    mode: 0o644,
    content: Buffer.from(nodeLines.join('\n'), 'utf8'),
  });

  return {
    contextFiles: stagedFiles,
    dockerfileRelativePath: 'control/Dockerfile',
    contextRelativePath,
    publicBuildArgs: {},
    packageManager: pm,
    hasRealTestScript: hasRealTest,
  };
}
