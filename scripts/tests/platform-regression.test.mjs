import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isAllowedDeployerRemoteAddress } from '../../staging-deployer/server.mjs';
import {
  CONFIG_BUNDLE_FILES,
  REQUIRED_RELEASE_COMPONENTS,
  computeConfigBundleInfo,
  evaluateTrivyGateReports,
  verifyRawManifestDigest,
} from '../release/release-manifest.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '../..');

function readText(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function testDatabaseGeneratedClientPackaging() {
  const dbEntry = path.join(repoRoot, 'packages', 'database', 'dist', 'index.js');
  const genClient = path.join(
    repoRoot,
    'packages',
    'database',
    'dist',
    'generated',
    'prisma',
    'client.js',
  );
  const prismaConfig = path.join(repoRoot, 'packages', 'database', 'prisma.config.mjs');
  const migrationsDir = path.join(repoRoot, 'packages', 'database', 'prisma', 'migrations');

  assert.ok(fs.existsSync(dbEntry), `Missing compiled database entrypoint: ${dbEntry}`);
  assert.ok(fs.existsSync(genClient), `Missing compiled generated Prisma client: ${genClient}`);
  assert.ok(fs.existsSync(prismaConfig), `Missing Prisma 7 config: ${prismaConfig}`);

  const migrationCount = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(path.join(migrationsDir, entry.name, 'migration.sql')),
    ).length;
  assert.ok(migrationCount >= 14, `Expected >= 14 SQL migrations, found ${migrationCount}`);

  const db = require(dbEntry);
  assert.equal(typeof db.PrismaClient, 'function', 'Compiled database module must export PrismaClient');

  const prevDatabaseUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    assert.throws(
      () => new db.PrismaClient(),
      /DATABASE_URL is required/,
      'PrismaClient without DATABASE_URL must fail closed',
    );
  } finally {
    if (prevDatabaseUrl !== undefined) {
      process.env.DATABASE_URL = prevDatabaseUrl;
    }
  }

  const client = new db.PrismaClient({
    connectionString: 'postgresql://regression:check@127.0.0.1:5432/regression',
  });
  assert.equal(typeof client.project?.findMany, 'function', 'PrismaClient must expose project delegate');
  assert.equal(typeof client.$disconnect, 'function', 'PrismaClient must expose $disconnect');
  return client.$disconnect();
}

function testDockerfilesHaveNoLegacyPrismaDotDirHack() {
  const dockerfiles = [
    'apps/api/Dockerfile',
    'apps/worker/Dockerfile',
    'apps/infra-worker/Dockerfile',
    'apps/aws-runtime-worker/Dockerfile',
  ];
  for (const relPath of dockerfiles) {
    const content = readText(relPath);
    assert.ok(
      !content.includes('PRISMA_DOT_DIR') && !content.includes('/tmp/prisma-generated'),
      `${relPath} must not retain legacy .prisma pnpm store copy hacks`,
    );
    assert.ok(
      content.includes('./packages/database/dist/index.js'),
      `${relPath} must include non-root compiled database regression check`,
    );
  }

  const apiDockerfile = readText('apps/api/Dockerfile');
  assert.ok(
    apiDockerfile.includes('packages/database/prisma.config.mjs'),
    'apps/api/Dockerfile migrate stage must copy prisma.config.mjs',
  );
  assert.ok(
    apiDockerfile.includes('--config=./packages/database/prisma.config.mjs'),
    'apps/api/Dockerfile migrate CMD must pass --config=./packages/database/prisma.config.mjs',
  );
}

function testLfLineEndings() {
  const lfFiles = [
    'jenkins/agent/entrypoint.sh',
    'jenkins/platform-agent/entrypoint.sh',
    'infra/host-runtime/df-runtime-helper.sh',
  ];
  for (const relPath of lfFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, relPath));
    assert.ok(!raw.includes(0x0d), `${relPath} must use LF line endings only (found CR byte)`);
  }
}

function testVersionAndBranchAlignment() {
  const rootPkg = JSON.parse(readText('package.json'));
  assert.match(String(rootPkg.packageManager || ''), /^pnpm@\d+\.\d+\.\d+$/);
  const expectedPnpmVersion = rootPkg.packageManager.replace(/^pnpm@/, '');

  const pnpmConsumers = [
    'apps/api/Dockerfile',
    'apps/worker/Dockerfile',
    'apps/infra-worker/Dockerfile',
    'apps/aws-runtime-worker/Dockerfile',
    'apps/web/Dockerfile',
    'jenkins/platform-agent/Dockerfile',
    'README.md',
  ];
  for (const relPath of pnpmConsumers) {
    const text = readText(relPath);
    assert.ok(
      text.includes(expectedPnpmVersion),
      `${relPath} drifted from packageManager pnpm@${expectedPnpmVersion}`,
    );
  }

  const composeDev = readText('compose.dev.yaml');
  const composeStaging = readText('compose.staging.yaml');
  const pgDevMatch = composeDev.match(/image:\s*(postgres:[^\s]+)/);
  const pgStagingMatch = composeStaging.match(/image:\s*(postgres:[^\s]+)/);
  const redisDevMatch = composeDev.match(/image:\s*(redis:[^\s]+)/);
  const redisStagingMatch = composeStaging.match(/image:\s*(redis:[^\s]+)/);

  assert.ok(pgDevMatch && pgStagingMatch, 'Postgres image pin must exist in both Compose files');
  assert.equal(pgDevMatch[1], pgStagingMatch[1], 'Postgres version drifted between dev and staging Compose');
  assert.ok(redisDevMatch && redisStagingMatch, 'Redis image pin must exist in both Compose files');
  assert.equal(redisDevMatch[1], redisStagingMatch[1], 'Redis version drifted between dev and staging Compose');

  const trivyMatches = [
    readText('jenkins/agent/Dockerfile').match(/aquasec\/trivy:([^\s\\]+)/),
    readText('jenkins/platform-agent/Dockerfile').match(/aquasec\/trivy:([^\s\\]+)/),
  ];
  assert.ok(trivyMatches[0] && trivyMatches[1], 'Both agent Dockerfiles must pin aquasec/trivy');
  assert.equal(trivyMatches[0][1], trivyMatches[1][1], 'Trivy version drifted between agent Dockerfiles');

  const buildkitDev = composeDev.match(/moby\/buildkit:([^\s]+)/);
  const buildkitAgent = readText('jenkins/agent/Dockerfile').match(/moby\/buildkit:([^\s\\]+)/);
  const buildkitPlatformAgent = readText('jenkins/platform-agent/Dockerfile').match(
    /moby\/buildkit:([^\s\\]+)/,
  );
  assert.ok(buildkitDev && buildkitAgent && buildkitPlatformAgent, 'BuildKit must be pinned everywhere');
  assert.equal(buildkitDev[1], buildkitAgent[1], 'BuildKit drifted between compose.dev and jenkins/agent');
  assert.equal(
    buildkitDev[1],
    buildkitPlatformAgent[1],
    'BuildKit drifted between compose.dev and jenkins/platform-agent',
  );

  for (const jdf of [
    'jenkins/controller/Dockerfile',
    'jenkins/agent/Dockerfile',
    'jenkins/platform-agent/Dockerfile',
  ]) {
    assert.ok(readText(jdf).includes('-jdk25'), `${jdf} must stay pinned on Java 25 LTS`);
  }

  for (const ciFile of [
    'jenkins/controller/jenkins.yaml',
    'jenkins/controller/pipelines/platform-release.groovy',
    'docs/jenkins-builds.md',
  ]) {
    assert.ok(
      !readText(ciFile).includes('feat/platform-foundation'),
      `${ciFile} still contains stale feat/platform-foundation default`,
    );
  }
}

function testTrivyGateCompletenessAndRawDigestChecks() {
  const mkDigest = (ch) => `sha256:${ch.repeat(64)}`;
  const mkExec = (comp, digest, exitCode = 0) => ({
    component: comp,
    digest,
    quarantineReference: `registry:5000/df-platform-quarantine/${comp}@${digest}`,
    exitCode,
  });
  const mkReport = (comp, digest, vulns = []) =>
    JSON.stringify({
      ArtifactName: `registry:5000/df-platform-quarantine/${comp}@${digest}`,
      Metadata: {
        OS: { Family: 'alpine', Name: '3.24.4', EOSL: false },
        RepoDigests: [`registry:5000/df-platform-quarantine/${comp}@${digest}`],
      },
      Results: [{ Target: comp, Type: 'alpine', Vulnerabilities: vulns }],
    });

  // 1. Complete clean pass
  const execPass = {};
  const reportsPass = {};
  for (let i = 0; i < REQUIRED_RELEASE_COMPONENTS.length; i += 1) {
    const comp = REQUIRED_RELEASE_COMPONENTS[i];
    const d = mkDigest(String(i + 1));
    execPass[comp] = mkExec(comp, d, 0);
    reportsPass[comp] = mkReport(comp, d, []);
  }
  const passResult = evaluateTrivyGateReports({
    components: REQUIRED_RELEASE_COMPONENTS,
    execMetaByComponent: execPass,
    reportsByComponent: reportsPass,
  });
  assert.equal(passResult.gateBlocked, false);
  assert.equal(passResult.missingComponents.length, 0);
  assert.equal(passResult.summaries.length, REQUIRED_RELEASE_COMPONENTS.length);

  // 2. Incomplete component coverage fails closed
  const partialComponents = REQUIRED_RELEASE_COMPONENTS.slice(0, 5);
  const partialResult = evaluateTrivyGateReports({
    components: partialComponents,
    execMetaByComponent: execPass,
    reportsByComponent: reportsPass,
  });
  assert.equal(partialResult.gateBlocked, true);
  assert.deepEqual(partialResult.missingComponents, [REQUIRED_RELEASE_COMPONENTS[5]]);

  // 3. First component fails CRITICAL policy, remaining components are STILL scanned/reported
  const d0 = mkDigest('1');
  reportsPass.migrate = mkReport('migrate', d0, [
    {
      Severity: 'CRITICAL',
      VulnerabilityID: 'CVE-2026-0001',
      PkgName: 'openssl',
      InstalledVersion: '3.0.0',
      FixedVersion: '3.0.1',
    },
  ]);
  const blockedResult = evaluateTrivyGateReports({
    components: REQUIRED_RELEASE_COMPONENTS,
    execMetaByComponent: execPass,
    reportsByComponent: reportsPass,
  });
  assert.equal(blockedResult.gateBlocked, true);
  assert.equal(blockedResult.summaries[0].policyOutcome, 'FAILED_POLICY');
  assert.equal(blockedResult.summaries[1].completed, true);
  assert.equal(blockedResult.summaries[1].policyOutcome, 'PASSED');

  // 4. Scanner errors: nonzero exit, malformed JSON, and digest mismatch fail closed
  const dApi = mkDigest('2');
  execPass.migrate = mkExec('migrate', d0, 2);
  reportsPass.api = '{not valid json';
  reportsPass.worker = mkReport('worker', mkDigest('f'), []); // wrong digest for worker!
  const errResult = evaluateTrivyGateReports({
    components: REQUIRED_RELEASE_COMPONENTS,
    execMetaByComponent: execPass,
    reportsByComponent: reportsPass,
  });
  assert.equal(errResult.gateBlocked, true);
  assert.equal(errResult.summaries[0].policyOutcome, 'SCANNER_ERROR');
  assert.match(errResult.summaries[0].scannerError, /exited with code 2/);
  assert.equal(errResult.summaries[1].policyOutcome, 'SCANNER_ERROR');
  assert.match(errResult.summaries[1].scannerError, /Malformed Trivy JSON/);
  assert.equal(errResult.summaries[2].policyOutcome, 'SCANNER_ERROR');
  assert.match(errResult.summaries[2].scannerError, /digest mismatch/);
  assert.ok(dApi.length === 71);

  // 5. Raw manifest digest verification & single-byte tamper rejection
  const rawManifest = Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [] }), 'utf8');
  const expectedManifestDigest = `sha256:${crypto.createHash('sha256').update(rawManifest).digest('hex')}`;
  const verified = verifyRawManifestDigest(rawManifest, expectedManifestDigest);
  assert.equal(verified.verified, true);
  assert.equal(verified.actualDigest, expectedManifestDigest);

  const tamperedManifest = Buffer.from(rawManifest);
  tamperedManifest[0] = tamperedManifest[0] === 0x7b ? 0x20 : 0x7b;
  assert.throws(
    () => verifyRawManifestDigest(tamperedManifest, expectedManifestDigest),
    /Raw manifest digest mismatch/,
  );
}

function testStagingIsolationAndDeployerGuards() {
  assert.equal(isAllowedDeployerRemoteAddress('127.0.0.1'), true);
  assert.equal(isAllowedDeployerRemoteAddress('::1'), true);
  assert.equal(isAllowedDeployerRemoteAddress('::ffff:172.19.0.4'), true);
  assert.equal(isAllowedDeployerRemoteAddress('192.168.65.254'), true);
  assert.equal(isAllowedDeployerRemoteAddress('8.8.8.8'), false);
  assert.equal(isAllowedDeployerRemoteAddress('::ffff:203.0.113.10'), false);

  const stagingEnvExample = readText('.env.staging.example');
  assert.ok(stagingEnvExample.includes('COOKIE_SECURE=false'), '.env.staging.example must set COOKIE_SECURE=false');
  assert.ok(
    stagingEnvExample.includes('SESSION_COOKIE_NAME=df_staging_session'),
    '.env.staging.example must set isolated SESSION_COOKIE_NAME=df_staging_session',
  );
  assert.ok(
    stagingEnvExample.includes('CSRF_COOKIE_NAME=df_staging_csrf'),
    '.env.staging.example must set isolated CSRF_COOKIE_NAME=df_staging_csrf',
  );

  const stgGatewayConf = readText('nginx/staging-app-gateway.conf');
  for (const name of ['df_session', 'df_csrf', 'df_staging_session', 'df_staging_csrf']) {
    assert.ok(stgGatewayConf.includes(name), `nginx/staging-app-gateway.conf must strip ${name}`);
  }

  // Verify configBundleSha256 is invariant across LF and CRLF checkouts
  const tmpCfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'df-cfg-eol-'));
  try {
    for (const rel of CONFIG_BUNDLE_FILES) {
      const srcContent = readText(rel);
      const dst = path.join(tmpCfgRoot, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, srcContent.replace(/\r?\n/g, '\n'), 'utf8');
    }
    const lfInfo = computeConfigBundleInfo(tmpCfgRoot);
    for (const rel of CONFIG_BUNDLE_FILES) {
      const dst = path.join(tmpCfgRoot, rel);
      const lfContent = fs.readFileSync(dst, 'utf8');
      fs.writeFileSync(dst, lfContent.replace(/\n/g, '\r\n'), 'utf8');
    }
    const crlfInfo = computeConfigBundleInfo(tmpCfgRoot);
    assert.equal(
      crlfInfo.configBundleSha256,
      lfInfo.configBundleSha256,
      'configBundleSha256 must match across LF (Linux agent) and CRLF (Windows host)',
    );
  } finally {
    fs.rmSync(tmpCfgRoot, { recursive: true, force: true });
  }
}

async function main() {
  await testDatabaseGeneratedClientPackaging();
  testDockerfilesHaveNoLegacyPrismaDotDirHack();
  testLfLineEndings();
  testVersionAndBranchAlignment();
  testTrivyGateCompletenessAndRawDigestChecks();
  testStagingIsolationAndDeployerGuards();
  console.log('platform-regression.test.mjs: all assertions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
