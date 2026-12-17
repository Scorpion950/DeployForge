import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { PrismaClient } from '@deployforge/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CryptoService } from '../src/crypto/crypto.service';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DATABASE_PKG_DIR = path.join(REPO_ROOT, 'packages', 'database');
const PRISMA_SCHEMA = path.join(DATABASE_PKG_DIR, 'prisma', 'schema.prisma');
const PRISMA_CLI_JS = require.resolve('prisma/build/index.js', {
  paths: [DATABASE_PKG_DIR, REPO_ROOT],
});
const MIGRATIONS_DIR = path.join(DATABASE_PKG_DIR, 'prisma', 'migrations');

function parseBaseDbUrl(): string {
  const url = process.env.DATABASE_URL || '';
  if (!url || url.includes('deployforge_dev')) {
    throw new Error(
      'Refusing to run upgrade-and-isolation.spec.ts without an isolated disposable DATABASE_URL.',
    );
  }
  return url;
}

async function getHostBinaryMajorVersion(bin: string): Promise<number | null> {
  try {
    const res = await execFileAsync(bin, ['--version'], { windowsHide: true });
    const match = /\b(\d+)\.\d+/.exec(res.stdout);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function findPublishedPostgresContainer(host: string, port: string): Promise<string | null> {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return null;
  }
  try {
    const res = await execFileAsync(
      'docker',
      ['ps', '--filter', `publish=${port}`, '--format', '{{.Names}}'],
      { windowsHide: true },
    );
    const names = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return names[0] ?? null;
  } catch {
    return null;
  }
}

describe('Prisma upgrade compatibility (0012 -> 0014 with g2 runtime) and backup/restore rehearsal', () => {
  const baseUrl = parseBaseDbUrl();
  const parsed = new URL(baseUrl);
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';

  const upgradeDbName = `df_upg_${crypto.randomUUID().slice(0, 8)}`;
  const restoreDbName = `df_rst_${crypto.randomUUID().slice(0, 8)}`;
  const upgradeUrl = new URL(baseUrl);
  upgradeUrl.pathname = `/${upgradeDbName}`;
  upgradeUrl.searchParams.delete('schema');
  const restoreUrl = new URL(baseUrl);
  restoreUrl.pathname = `/${restoreDbName}`;
  restoreUrl.searchParams.delete('schema');

  const prismaAdmin = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
  let prismaUpgrade: PrismaClient;
  let prismaRestore: PrismaClient;
  let pgExecContainer: string | null = null;

  beforeAll(async () => {
    await prismaAdmin.$connect();
    await prismaAdmin.$executeRawUnsafe(`CREATE DATABASE "${upgradeDbName}"`);
    await prismaAdmin.$executeRawUnsafe(`CREATE DATABASE "${restoreDbName}"`);
    prismaUpgrade = new PrismaClient({ datasources: { db: { url: upgradeUrl.toString() } } });
    prismaRestore = new PrismaClient({ datasources: { db: { url: restoreUrl.toString() } } });
    await prismaUpgrade.$connect();
    await prismaRestore.$connect();

    const versionRows = await prismaAdmin.$queryRawUnsafe<Array<{ server_version: string }>>(
      'SHOW server_version',
    );
    const serverMajorMatch = /^(\d+)/.exec(versionRows[0]?.server_version || '');
    const serverMajor = serverMajorMatch ? Number(serverMajorMatch[1]) : null;
    const hostDumpMajor = await getHostBinaryMajorVersion('pg_dump');
    const hostRestoreMajor = await getHostBinaryMajorVersion('pg_restore');

    if (
      serverMajor !== null &&
      (hostDumpMajor !== serverMajor || hostRestoreMajor !== serverMajor)
    ) {
      const port = parsed.port || '5432';
      pgExecContainer = await findPublishedPostgresContainer(parsed.hostname, port);
    }
  });

  afterAll(async () => {
    await prismaUpgrade?.$disconnect().catch(() => undefined);
    await prismaRestore?.$disconnect().catch(() => undefined);
    await prismaAdmin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${upgradeDbName}" WITH (FORCE)`).catch(() => undefined);
    await prismaAdmin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${restoreDbName}" WITH (FORCE)`).catch(() => undefined);
    await prismaAdmin.$disconnect().catch(() => undefined);
  });

  it('upgrades a 0012 schema carrying active_generation=2 safely through 0014, stays idempotent, and restores with secret decryption intact', async () => {
    const host = parsed.hostname;
    const port = parsed.port || '5432';
    const user = decodeURIComponent(parsed.username);
    const pass = decodeURIComponent(parsed.password);

    // 1. Seed 0001..0012 manually using the checked-in SQL files + _prisma_migrations entries
    const allMigs = fs
      .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(MIGRATIONS_DIR, d.name, 'migration.sql')))
      .map((d) => d.name)
      .sort();
    const pre0013 = allMigs.filter((name) => name < '0013_');
    expect(pre0013.length).toBeGreaterThanOrEqual(12);

    await prismaUpgrade.$executeRawUnsafe(`
      CREATE TABLE "_prisma_migrations" (
        "id" VARCHAR(36) PRIMARY KEY,
        "checksum" VARCHAR(64) NOT NULL,
        "finished_at" TIMESTAMPTZ,
        "migration_name" VARCHAR(255) NOT NULL,
        "logs" TEXT,
        "rolled_back_at" TIMESTAMPTZ,
        "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "applied_steps_count" INTEGER NOT NULL DEFAULT 1
      );
    `);

    for (const mig of pre0013) {
      const sqlPath = path.join(MIGRATIONS_DIR, mig, 'migration.sql');
      const sql = fs.readFileSync(sqlPath, 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');

      if (pgExecContainer) {
        const psqlProc = execFileAsync(
          'docker',
          ['exec', '-i', pgExecContainer, 'psql', '-U', user, '-d', upgradeDbName, '-v', 'ON_ERROR_STOP=1'],
          { windowsHide: true },
        );
        psqlProc.child.stdin?.end(sql);
        await psqlProc;
      } else {
        await execFileAsync(
          'psql',
          ['-h', host, '-p', port, '-U', user, '-d', upgradeDbName, '-v', 'ON_ERROR_STOP=1', '-f', sqlPath],
          {
            env: { ...process.env, PGPASSWORD: pass },
            windowsHide: true,
          },
        );
      }

      await prismaUpgrade.$executeRawUnsafe(
        `INSERT INTO "_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES ($1, $2, now(), $3, 1)`,
        crypto.randomUUID(),
        checksum,
        mig,
      );
    }

    // 2. Seed pre-0013 owner, project, encrypted variable, prepared snapshot, run, artifact, and g2 runtime
    const ownerId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const prepId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const artifactId = crypto.randomUUID();
    const runtimeId = crypto.randomUUID();
    const cryptoSvc = new CryptoService();
    const aad = `var:${projectId}:LOCAL:API_TOKEN`;
    const encSecret = cryptoSvc.encrypt('super-secret-db-var-2026', aad);

    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO users (id, email, password_hash, display_name, role, created_at, updated_at) VALUES ($1::uuid, 'owner-g2@deployforge.test', 'hash', 'Owner G2', 'DEVELOPER', now(), now())`,
      ownerId,
    );
    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO projects (id, owner_id, name, slug, created_at, updated_at) VALUES ($1::uuid, $2::uuid, 'Sample G2 App', 'sample-g2-app', now(), now())`,
      projectId,
      ownerId,
    );
    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO project_variables (id, project_id, target, key, is_secret, encrypted_value, version, created_at, updated_at) VALUES ($1::uuid, $2::uuid, 'LOCAL', 'API_TOKEN', true, $3, 1, now(), now())`,
      crypto.randomUUID(),
      projectId,
      encSecret,
    );
    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO prepared_deployments (id, project_id, requested_by_user_id, idempotency_key, target, status, github_repo_id, repo_full_name, branch, commit_sha, config_version, config_snapshot, variable_refs, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'prep-g2', 'LOCAL', 'PREPARED', '1', 'Scorpion950/DeployForge', 'main', $4, 1, '{"framework":"NODE_SERVICE","repoRoot":".","containerPort":3000,"healthCheckPath":"/"}'::jsonb, '[]'::jsonb, now())`,
      prepId,
      projectId,
      ownerId,
      'a'.repeat(40),
    );
    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO deployment_runs (id, project_id, prepared_deployment_id, requested_by_user_id, idempotency_key, correlation_id, auto_start_build, deploy_after_build, target, status, github_repo_id, repo_full_name, branch, commit_sha, config_version, config_snapshot, variable_refs, attempt_number, build_attempt_number, max_attempts, queued_at, created_at, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'run-g2', 'corr-g2', true, true, 'LOCAL', 'RUNNING', '1', 'Scorpion950/DeployForge', 'main', $5, 1, '{"framework":"NODE_SERVICE","repoRoot":".","containerPort":3000,"healthCheckPath":"/"}'::jsonb, '[]'::jsonb, 1, 1, 3, now(), now(), now())`,
      runId,
      projectId,
      prepId,
      ownerId,
      'a'.repeat(40),
    );
    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO build_artifacts (id, project_id, deployment_run_id, prepared_deployment_id, github_repo_id, repo_full_name, commit_sha, build_attempt_number, framework, registry_type, image_repository, image_tag, image_reference, image_digest, size_bytes, build_duration_ms, smoke_test_status, verified_at, retained, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, '1', 'Scorpion950/DeployForge', $5, 1, 'NODE_SERVICE', 'LOCAL_REGISTRY', $6, 'v2', $7, $8, 12345, 500, 'PASSED', now(), true, now())`,
      artifactId,
      projectId,
      runId,
      prepId,
      'a'.repeat(40),
      `df-${projectId}`,
      `127.0.0.1:5050/df-${projectId}@sha256:${'b'.repeat(64)}`,
      `sha256:${'b'.repeat(64)}`,
    );
    await prismaUpgrade.$executeRawUnsafe(
      `INSERT INTO application_runtimes (id, project_id, target, route_hostname, route_port, application_url, desired_state, observed_state, active_deployment_run_id, active_artifact_id, active_prepared_deployment_id, active_repo_full_name, active_branch, active_commit_sha, active_framework, active_image_digest, active_image_reference, active_config_version, active_generation, next_generation, current_container_name, internal_port, health_check_path, health_status, created_at, updated_at) VALUES ($1::uuid, $2::uuid, 'LOCAL', 'demo-sample-app-6a337ed4.localhost', 8083, 'http://demo-sample-app-6a337ed4.localhost:8083', 'RUNNING', 'RUNNING', $3::uuid, $4::uuid, $5::uuid, 'Scorpion950/DeployForge', 'main', $6, 'NODE_SERVICE', $7, $8, 1, 2, 2, 'df-app-6a337ed4bdb9-g2', 3000, '/', 'HEALTHY', now(), now())`,
      runtimeId,
      projectId,
      runId,
      artifactId,
      prepId,
      'a'.repeat(40),
      `sha256:${'b'.repeat(64)}`,
      `127.0.0.1:5050/df-${projectId}@sha256:${'b'.repeat(64)}`,
    );

    // 3. Apply pending migrations (0013 + 0014) via prisma migrate deploy, then re-run to verify idempotence
    const runPrismaMigrateDeploy = () =>
      execFileAsync(process.execPath, [PRISMA_CLI_JS, 'migrate', 'deploy', '--schema', PRISMA_SCHEMA], {
        cwd: DATABASE_PKG_DIR,
        env: { ...process.env, DATABASE_URL: upgradeUrl.toString() },
        windowsHide: true,
      });

    await runPrismaMigrateDeploy();
    await runPrismaMigrateDeploy();

    const upgradedRt = await prismaUpgrade.applicationRuntime.findUniqueOrThrow({ where: { id: runtimeId } });
    expect(upgradedRt.activeGeneration).toBe(2);
    expect(upgradedRt.nextGeneration).toBe(2);
    expect(upgradedRt.currentContainerName).toBe('df-app-6a337ed4bdb9-g2');
    expect(upgradedRt.routeGeneration).toBe(2);

    const releases = await prismaUpgrade.deploymentRelease.findMany({ where: { projectId } });
    expect(releases).toHaveLength(1);
    expect(releases[0]!.generation).toBe(2);
    expect(releases[0]!.status).toBe('ACTIVE');
    expect(releases[0]!.rollbackEligibility).toBe('ELIGIBLE');
    expect(releases[0]!.releaseMarker).toBe('legacy-g2');

    // 4. Backup via pg_dump and restore into disposable restoreDbName, then verify secret decryption
    const dumpRes = pgExecContainer
      ? await execFileAsync(
          'docker',
          ['exec', '-i', pgExecContainer, 'pg_dump', '-U', user, '-d', upgradeDbName, '-Fc'],
          { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        )
      : await execFileAsync(
          'pg_dump',
          ['-h', host, '-p', port, '-U', user, '-d', upgradeDbName, '-Fc'],
          {
            env: { ...process.env, PGPASSWORD: pass },
            encoding: 'buffer',
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true,
          },
        );
    expect(dumpRes.stdout.length).toBeGreaterThan(0);

    const restoreProc = pgExecContainer
      ? execFileAsync(
          'docker',
          [
            'exec',
            '-i',
            pgExecContainer,
            'pg_restore',
            '--no-owner',
            '--no-acl',
            '--exit-on-error',
            '-U',
            user,
            '-d',
            restoreDbName,
          ],
          { windowsHide: true },
        )
      : execFileAsync(
          'pg_restore',
          ['--no-owner', '--no-acl', '--exit-on-error', '-h', host, '-p', port, '-U', user, '-d', restoreDbName],
          { env: { ...process.env, PGPASSWORD: pass }, windowsHide: true },
        );
    restoreProc.child.stdin?.end(dumpRes.stdout);
    await restoreProc;

    const restoredVar = await prismaRestore.projectVariable.findFirstOrThrow({
      where: { projectId, key: 'API_TOKEN' },
    });
    expect(cryptoSvc.decrypt(restoredVar.encryptedValue!, aad)).toBe('super-secret-db-var-2026');
  });
});
