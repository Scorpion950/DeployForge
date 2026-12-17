import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const REQUIRED_RELEASE_COMPONENTS = [
  'migrate',
  'api',
  'worker',
  'web',
  'runtime-runner',
  'smoke-runner',
];

export const OPTIONAL_RELEASE_COMPONENTS = ['infra-worker', 'aws-runtime-worker'];

export const CONFIG_BUNDLE_FILES = [
  'compose.staging.yaml',
  '.env.staging.example',
  'nginx/staging.conf',
  'nginx/staging-app-gateway.conf',
  'nginx/app-gateway.conf',
  'nginx/web.conf',
];

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i;

export function computeConfigBundleInfo(repoRoot) {
  const hash = crypto.createHash('sha256');
  const files = [];
  for (const rel of CONFIG_BUNDLE_FILES) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required config bundle file: ${rel}`);
    }
    const raw = fs.readFileSync(abs);
    const buf = Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    const fileSha = crypto.createHash('sha256').update(buf).digest('hex');
    hash.update(`${rel}:${fileSha}\n`);
    files.push({ path: rel, sha256: `sha256:${fileSha}` });
  }
  return {
    configBundleSha256: `sha256:${hash.digest('hex')}`,
    files,
  };
}

export function computeMigrationRange(repoRoot) {
  const migrationsDir = path.join(repoRoot, 'packages', 'database', 'prisma', 'migrations');
  if (!fs.existsSync(migrationsDir)) {
    throw new Error('Prisma migrations directory not found.');
  }
  const dirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((name) => fs.existsSync(path.join(migrationsDir, name, 'migration.sql')))
    .sort();

  if (dirs.length === 0) {
    throw new Error('No Prisma migrations found.');
  }

  const hash = crypto.createHash('sha256');
  for (const dirName of dirs) {
    const rawSql = fs.readFileSync(path.join(migrationsDir, dirName, 'migration.sql'));
    const sqlBuf = Buffer.from(rawSql.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    const sqlSha = crypto.createHash('sha256').update(sqlBuf).digest('hex');
    hash.update(`${dirName}:${sqlSha}\n`);
  }

  return {
    count: dirs.length,
    first: dirs[0],
    last: dirs[dirs.length - 1],
    migrations: dirs,
    digest: `sha256:${hash.digest('hex')}`,
  };
}

export function validateReleaseManifest(manifest, options = {}) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { valid: false, errors: ['Manifest must be a JSON object.'] };
  }
  if (manifest.manifestSchemaVersion !== 1) {
    errors.push('manifestSchemaVersion must be 1.');
  }
  if (typeof manifest.manifestId !== 'string' || !/^[A-Za-z0-9._-]{8,96}$/.test(manifest.manifestId)) {
    errors.push('Invalid manifestId.');
  }
  if (typeof manifest.commitSha !== 'string' || !FULL_GIT_SHA_RE.test(manifest.commitSha)) {
    errors.push('commitSha must be a 40-character hexadecimal Git revision.');
  }
  if (manifest.target !== 'staging') {
    errors.push('Only target="staging" is supported for automated release promotion.');
  }
  if (manifest.composeProject !== 'deployforge-platform-staging') {
    errors.push('composeProject must be "deployforge-platform-staging".');
  }
  if (!['PENDING_PROMOTION', 'VERIFIED'].includes(String(manifest.status || ''))) {
    errors.push(`Unsupported manifest status "${String(manifest.status)}".`);
  }
  if (!manifest.migrationRange || typeof manifest.migrationRange.last !== 'string' || !manifest.migrationRange.count) {
    errors.push('migrationRange metadata is required.');
  }
  if (typeof manifest.configBundleSha256 !== 'string' || !SHA256_DIGEST_RE.test(manifest.configBundleSha256)) {
    errors.push('configBundleSha256 must be a valid sha256 digest.');
  }

  if (options.expectedConfigBundleSha256 && manifest.configBundleSha256 !== options.expectedConfigBundleSha256) {
    errors.push(
      `Config bundle digest mismatch (manifest=${manifest.configBundleSha256}, checkout=${options.expectedConfigBundleSha256}).`,
    );
  }
  if (options.expectedMigrationLast && manifest.migrationRange?.last !== options.expectedMigrationLast) {
    errors.push(
      `Migration target mismatch (manifest=${manifest.migrationRange?.last}, checkout=${options.expectedMigrationLast}).`,
    );
  }
  if (
    options.expectedPreviousManifestId &&
    manifest.previousManifestId !== options.expectedPreviousManifestId
  ) {
    errors.push(
      `Superseded promotion approval: expectedPreviousManifestId=${options.expectedPreviousManifestId}, got=${String(manifest.previousManifestId)}.`,
    );
  }

  const images = manifest.images;
  if (!images || typeof images !== 'object' || Array.isArray(images)) {
    errors.push('images map is required.');
  } else {
    const allowedPrefix = options.allowedRepoPrefix || 'df-platform-release/';
    for (const component of REQUIRED_RELEASE_COMPONENTS) {
      const entry = images[component];
      if (!entry || typeof entry !== 'object') {
        errors.push(`Missing required release image "${component}".`);
        continue;
      }
      if (typeof entry.repository !== 'string' || !entry.repository.startsWith(allowedPrefix)) {
        errors.push(`Image "${component}" repository must stay within "${allowedPrefix}".`);
      }
      if (typeof entry.digest !== 'string' || !SHA256_DIGEST_RE.test(entry.digest)) {
        errors.push(`Image "${component}" must use an immutable sha256 digest.`);
      }
      if (entry.platform !== 'linux/amd64') {
        errors.push(`Image "${component}" platform must be linux/amd64.`);
      }
      if (
        !entry.scan ||
        entry.scan.completed !== true ||
        entry.scan.policyOutcome !== 'PASSED' ||
        Number(entry.scan.criticalCount ?? 1) > 0
      ) {
        errors.push(`Image "${component}" did not pass the Trivy security scan gate.`);
      }
      if (typeof entry.reference !== 'string' || !entry.reference.endsWith(`@${entry.digest}`)) {
        errors.push(`Image "${component}" reference must pin its immutable digest.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function buildImmutableImageRef(registryPullHost, imageEntry) {
  const host = String(registryPullHost || '127.0.0.1:5050').trim().replace(/\/+$/, '');
  return `${host}/${imageEntry.repository}@${imageEntry.digest}`;
}

export function verifyRawManifestDigest(rawManifestBytes, expectedDigest) {
  if (typeof expectedDigest !== 'string' || !SHA256_DIGEST_RE.test(expectedDigest)) {
    throw new Error(`Invalid expected manifest digest: ${String(expectedDigest)}`);
  }
  const buf = Buffer.isBuffer(rawManifestBytes)
    ? rawManifestBytes
    : Buffer.from(rawManifestBytes);
  const actualDigest = `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
  if (actualDigest !== expectedDigest) {
    throw new Error(
      `Raw manifest digest mismatch: expected ${expectedDigest}, got ${actualDigest}`,
    );
  }
  return { verified: true, actualDigest, expectedDigest };
}

function makeScannerErrorSummary(component, digest, quarantineReference, reason, os = null) {
  return {
    component,
    digest: digest || 'unknown',
    quarantineReference: quarantineReference || '',
    completed: false,
    policyOutcome: 'SCANNER_ERROR',
    policyReason: reason,
    scannerError: reason,
    os,
    criticalCount: null,
    highCount: null,
    mediumCount: null,
    lowCount: null,
    unknownCount: null,
    findings: [],
  };
}

export function evaluateTrivyGateReports({
  components,
  execMetaByComponent,
  reportsByComponent,
  failOnCritical = true,
  maxHigh = -1,
  requireAllRequiredComponents = true,
}) {
  const requested = Array.isArray(components) ? components : [];
  const summaries = [];
  let gateBlocked = false;
  const missingComponents = requireAllRequiredComponents
    ? REQUIRED_RELEASE_COMPONENTS.filter((c) => !requested.includes(c))
    : [];
  if (missingComponents.length > 0) {
    gateBlocked = true;
  }

  for (const comp of requested) {
    const execMeta = execMetaByComponent?.[comp];
    if (!execMeta || typeof execMeta !== 'object') {
      gateBlocked = true;
      summaries.push(
        makeScannerErrorSummary(comp, 'unknown', '', 'Missing Trivy execution metadata'),
      );
      continue;
    }

    const digest = String(execMeta.digest || '');
    const expectedRef = String(execMeta.quarantineReference || '');
    if (!SHA256_DIGEST_RE.test(digest)) {
      gateBlocked = true;
      summaries.push(
        makeScannerErrorSummary(comp, digest, expectedRef, `Invalid quarantine digest "${digest}"`),
      );
      continue;
    }

    if (execMeta.exitCode !== 0) {
      gateBlocked = true;
      summaries.push(
        makeScannerErrorSummary(
          comp,
          digest,
          expectedRef,
          `Trivy exited with code ${execMeta.exitCode}`,
        ),
      );
      continue;
    }

    const rawReport = reportsByComponent?.[comp];
    if (typeof rawReport !== 'string' || rawReport.trim().length === 0) {
      gateBlocked = true;
      summaries.push(
        makeScannerErrorSummary(comp, digest, expectedRef, 'Missing or empty Trivy JSON report'),
      );
      continue;
    }

    let report = null;
    try {
      report = JSON.parse(rawReport);
    } catch {
      report = null;
    }

    if (!report || typeof report !== 'object' || !Array.isArray(report.Results)) {
      gateBlocked = true;
      summaries.push(
        makeScannerErrorSummary(
          comp,
          digest,
          expectedRef,
          'Malformed Trivy JSON report (missing Results array)',
        ),
      );
      continue;
    }

    const artifactName = String(report.ArtifactName || '');
    const repoDigests = Array.isArray(report.Metadata?.RepoDigests)
      ? report.Metadata.RepoDigests.map(String)
      : [];
    const expectedRepoSuffix = `df-platform-quarantine/${comp}@${digest}`;
    const digestMatches =
      artifactName === expectedRef ||
      artifactName.endsWith(`/${expectedRepoSuffix}`) ||
      repoDigests.some((d) => d === expectedRef || d.endsWith(`/${expectedRepoSuffix}`));

    if (!digestMatches) {
      gateBlocked = true;
      summaries.push(
        makeScannerErrorSummary(
          comp,
          digest,
          expectedRef,
          `Report digest mismatch (expected ${expectedRef}, artifact=${artifactName || 'none'})`,
          report.Metadata?.OS || null,
        ),
      );
      continue;
    }

    const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    const findings = [];
    for (const result of report.Results) {
      for (const vuln of result.Vulnerabilities || []) {
        const sev = String(vuln.Severity || 'UNKNOWN').toUpperCase();
        counts[sev] = (counts[sev] || 0) + 1;
        if (sev === 'CRITICAL' || sev === 'HIGH') {
          findings.push({
            severity: sev,
            vulnerabilityId: vuln.VulnerabilityID || 'UNKNOWN',
            packageName: vuln.PkgName || 'unknown',
            installedVersion: vuln.InstalledVersion || 'unknown',
            fixedVersion: vuln.FixedVersion || 'unfixed',
            type: result.Type || 'unknown',
            location: vuln.PkgPath || result.Target || '',
          });
        }
      }
    }
    findings.sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'CRITICAL' ? -1 : 1;
      if (a.packageName !== b.packageName) return a.packageName.localeCompare(b.packageName);
      return a.vulnerabilityId.localeCompare(b.vulnerabilityId);
    });

    let policyOutcome = 'PASSED';
    let policyReason = 'Passed Trivy security policy';
    if (failOnCritical && counts.CRITICAL > 0) {
      policyOutcome = 'FAILED_POLICY';
      policyReason = `${counts.CRITICAL} CRITICAL vulnerabilities exceed limit 0`;
      gateBlocked = true;
    } else if (maxHigh >= 0 && counts.HIGH > maxHigh) {
      policyOutcome = 'FAILED_POLICY';
      policyReason = `${counts.HIGH} HIGH vulnerabilities exceed limit ${maxHigh}`;
      gateBlocked = true;
    }

    summaries.push({
      component: comp,
      digest,
      quarantineReference: expectedRef,
      completed: true,
      policyOutcome,
      policyReason,
      scannerError: null,
      os: report.Metadata?.OS || null,
      criticalCount: counts.CRITICAL,
      highCount: counts.HIGH,
      mediumCount: counts.MEDIUM,
      lowCount: counts.LOW,
      unknownCount: counts.UNKNOWN,
      findings,
    });
  }

  return { gateBlocked, summaries, missingComponents };
}
