import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');

interface ValidationResult {
  valid: boolean;
  errors: string[];
}

interface PromotionOutcome {
  statusCode: number;
  body: {
    code?: string;
    rollback?: { attempted: boolean; restored: boolean; note: string };
  };
}

async function loadReleaseModules(): Promise<{
  computeConfigBundleInfo: (root: string) => { configBundleSha256: string };
  computeMigrationRange: (root: string) => { first: string; last: string; count: number };
  validateReleaseManifest: (
    manifest: unknown,
    opts?: { expectedConfigBundleSha256?: string; expectedMigrationLast?: string },
  ) => ValidationResult;
  promoteStagingManifest: (manifest: unknown, opts: Record<string, unknown>) => Promise<PromotionOutcome>;
}> {
  const manifestMod = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'scripts', 'release', 'release-manifest.mjs')).href
  )) as {
    computeConfigBundleInfo: (root: string) => { configBundleSha256: string };
    computeMigrationRange: (root: string) => { first: string; last: string; count: number };
    validateReleaseManifest: (
      manifest: unknown,
      opts?: { expectedConfigBundleSha256?: string; expectedMigrationLast?: string },
    ) => ValidationResult;
  };
  const deployerMod = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'staging-deployer', 'server.mjs')).href
  )) as {
    promoteStagingManifest: (
      manifest: unknown,
      opts: Record<string, unknown>,
    ) => Promise<PromotionOutcome>;
  };
  return { ...manifestMod, promoteStagingManifest: deployerMod.promoteStagingManifest };
}

function buildValidManifest(
  cfgSha: string,
  mig: { first: string; last: string; count: number },
  overrides: Record<string, unknown> = {},
) {
  const makeImg = (repo: string, hexChar: string) => ({
    repository: `df-platform-release/${repo}`,
    quarantineRepository: `df-platform-quarantine/${repo}`,
    digest: `sha256:${hexChar.repeat(64)}`,
    platform: 'linux/amd64',
    reference: `df-platform-release/${repo}@sha256:${hexChar.repeat(64)}`,
    scan: {
      component: repo,
      completed: true,
      policyOutcome: 'PASSED',
      criticalCount: 0,
      highCount: 0,
    },
  });

  return {
    manifestSchemaVersion: 1,
    manifestId: 'rel-111122223333-b12',
    buildId: 'jenkins-DeployForge-Platform-Release-12',
    commitSha: '1'.repeat(40),
    branch: 'feat/platform-foundation',
    target: 'staging',
    composeProject: 'deployforge-platform-staging',
    status: 'PENDING_PROMOTION',
    createdAt: new Date().toISOString(),
    configBundleSha256: cfgSha,
    migrationRange: mig,
    images: {
      migrate: makeImg('migrate', 'a'),
      api: makeImg('api', 'b'),
      worker: makeImg('worker', 'c'),
      web: makeImg('web', 'd'),
      'runtime-runner': makeImg('runtime-runner', 'e'),
      'smoke-runner': makeImg('smoke-runner', 'f'),
    },
    ...overrides,
  };
}

describe('Platform release manifest validation & staging promotion rollback', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('rejects manifests with blocked Trivy scans, mutable/quarantine repos, or wrong config digests', async () => {
    const { computeConfigBundleInfo, computeMigrationRange, validateReleaseManifest } =
      await loadReleaseModules();
    const cfg = computeConfigBundleInfo(REPO_ROOT);
    const mig = computeMigrationRange(REPO_ROOT);
    const valid = buildValidManifest(cfg.configBundleSha256, mig);

    expect(
      validateReleaseManifest(valid, {
        expectedConfigBundleSha256: cfg.configBundleSha256,
        expectedMigrationLast: mig.last,
      }).valid,
    ).toBe(true);

    const blockedScan = buildValidManifest(cfg.configBundleSha256, mig);
    blockedScan.images.api.scan.policyOutcome = 'FAILED_POLICY';
    blockedScan.images.api.scan.criticalCount = 2;
    const scanRes = validateReleaseManifest(blockedScan);
    expect(scanRes.valid).toBe(false);
    expect(scanRes.errors.some((e: string) => e.includes('Trivy security scan gate'))).toBe(true);

    const unpromotedRepo = buildValidManifest(cfg.configBundleSha256, mig);
    unpromotedRepo.images.worker.repository = 'df-platform-quarantine/worker';
    const repoRes = validateReleaseManifest(unpromotedRepo);
    expect(repoRes.valid).toBe(false);
    expect(repoRes.errors.some((e: string) => e.includes('df-platform-release/'))).toBe(true);

    const configDrift = buildValidManifest(cfg.configBundleSha256, mig, {
      configBundleSha256: `sha256:${'0'.repeat(64)}`,
    });
    const cfgRes = validateReleaseManifest(configDrift, {
      expectedConfigBundleSha256: cfg.configBundleSha256,
    });
    expect(cfgRes.valid).toBe(false);
    expect(cfgRes.errors.some((e: string) => e.includes('Config bundle digest mismatch'))).toBe(true);
  });

  it('restores previous verified staging manifest digests on promotion verification failure without touching dev', async () => {
    const { computeConfigBundleInfo, computeMigrationRange, promoteStagingManifest } =
      await loadReleaseModules();
    const cfg = computeConfigBundleInfo(REPO_ROOT);
    const mig = computeMigrationRange(REPO_ROOT);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-stg-prom-'));
    dirs.push(tmp);
    const stateDir = path.join(tmp, 'manifests');
    process.env.STAGING_MANIFEST_STATE_DIR = stateDir;
    process.env.STAGING_BACKUP_DIR = path.join(tmp, 'backups');

    const prevManifest = buildValidManifest(cfg.configBundleSha256, mig, {
      manifestId: 'rel-000011112222-b10',
      commitSha: '0'.repeat(40),
      status: 'VERIFIED',
    });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'current-good.json'), JSON.stringify(prevManifest, null, 2));

    const envStagingPath = path.join(REPO_ROOT, '.env.staging');
    const hadEnvStaging = fs.existsSync(envStagingPath);
    if (!hadEnvStaging) {
      fs.writeFileSync(envStagingPath, 'POSTGRES_DB=deployforge_staging\nPOSTGRES_PASSWORD=test\n');
    }

    try {
      const invokedComposeEnvs: string[] = [];
      const candidate = buildValidManifest(cfg.configBundleSha256, mig, {
        manifestId: 'rel-111122223333-b11',
        previousManifestId: 'rel-000011112222-b10',
      });

      let verifyCount = 0;
      const outcome = await promoteStagingManifest(candidate, {
        repoRoot: REPO_ROOT,
        manifestStateDir: stateDir,
        expectedPreviousManifestId: 'rel-000011112222-b10',
        deps: {
          composeCmd: async (args: string[], env: Record<string, string | undefined>) => {
            invokedComposeEnvs.push(`${args[0]}:${env.DF_IMAGE_API || ''}`);
            return { stdout: '', stderr: '' };
          },
          backupStagingDatabase: async () => ({
            skipped: false,
            archivePath: 'mock.dump',
            sha256: 'a'.repeat(64),
            bytes: 1024,
          }),
          verifyStagingSmoke: async () => {
            verifyCount += 1;
            if (verifyCount === 1) {
              throw new Error('Staging UI served stale digest during verification');
            }
            return { readyRes: { status: 'ready' }, verifiedAt: new Date().toISOString() };
          },
        },
      });

      expect(outcome.statusCode).toBe(500);
      expect(outcome.body.code).toBe('STAGING_PROMOTION_FAILED');
      expect(outcome.body.rollback?.attempted).toBe(true);
      expect(outcome.body.rollback?.restored).toBe(true);
      expect(fs.existsSync(path.join(stateDir, 'failed-rel-111122223333-b11.json'))).toBe(true);
      expect(invokedComposeEnvs.some((e) => e.startsWith('up:'))).toBe(true);
    } finally {
      if (!hadEnvStaging && fs.existsSync(envStagingPath)) {
        fs.rmSync(envStagingPath, { force: true });
      }
      delete process.env.STAGING_MANIFEST_STATE_DIR;
      delete process.env.STAGING_BACKUP_DIR;
    }
  });
});
