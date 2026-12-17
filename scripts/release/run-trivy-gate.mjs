import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  computeConfigBundleInfo,
  computeMigrationRange,
  evaluateTrivyGateReports,
} from './release-manifest.mjs';

const ws = process.env.WORKSPACE;
if (!ws) {
  throw new Error('WORKSPACE environment variable is required.');
}

const repoRoot = `${ws}/src`;
const commitSha = process.env.RESOLVED_COMMIT_SHA;
const trivyCacheDir = process.env.TRIVY_CACHE_DIR || '/var/cache/trivy';
const failOnCritical = process.env.DF_TRIVY_FAIL_ON_CRITICAL === 'true';
const maxHigh = Number.parseInt(process.env.DF_TRIVY_MAX_HIGH ?? '-1', 10);
const components = (process.env.DF_GATE_COMPONENTS || '')
  .split(/\s+/)
  .map((s) => s.trim())
  .filter(Boolean);

let dbUpdatedAt = null;
try {
  const dbMeta = JSON.parse(fs.readFileSync(`${trivyCacheDir}/db/metadata.json`, 'utf8'));
  dbUpdatedAt = dbMeta.UpdatedAt || null;
} catch {
  dbUpdatedAt = null;
}

const execMetaByComponent = {};
const reportsByComponent = {};
for (const comp of components) {
  const execPath = `${ws}/scans/${comp}-exec.json`;
  if (fs.existsSync(execPath)) {
    execMetaByComponent[comp] = JSON.parse(fs.readFileSync(execPath, 'utf8'));
  }
  const reportPath = `${ws}/scans/${comp}-trivy.json`;
  if (fs.existsSync(reportPath)) {
    reportsByComponent[comp] = fs.readFileSync(reportPath, 'utf8');
  }
}

const { gateBlocked, summaries, missingComponents } = evaluateTrivyGateReports({
  components,
  execMetaByComponent,
  reportsByComponent,
  failOnCritical,
  maxHigh,
  requireAllRequiredComponents: true,
});

for (const summary of summaries) {
  fs.writeFileSync(
    `${ws}/scans/${summary.component}-summary.json`,
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  const osDesc = summary.os
    ? `${summary.os.Family || 'unknown'}:${summary.os.Name || 'unknown'}${summary.os.EOSL ? ' (EOSL)' : ''}`
    : 'unknown';
  console.log(
    `[DF_PLATFORM] Trivy ${summary.component} (${summary.digest.slice(0, 19)} os=${osDesc}): outcome=${summary.policyOutcome} CRITICAL=${summary.criticalCount ?? 'ERR'} HIGH=${summary.highCount ?? 'ERR'} MEDIUM=${summary.mediumCount ?? 'ERR'} LOW=${summary.lowCount ?? 'ERR'}`,
  );
  if (summary.scannerError) {
    console.error(`  [ERROR] ${summary.scannerError}`);
  }
  for (const f of summary.findings) {
    console.log(
      `  [${f.severity}] ${f.vulnerabilityId} | ${f.packageName}@${f.installedVersion} -> ${f.fixedVersion} | ${f.type} | ${f.location}`,
    );
  }
}

if (missingComponents.length > 0) {
  console.error(
    `[DF_PLATFORM] Incomplete scan coverage; missing required components: ${missingComponents.join(', ')}`,
  );
}

const gateReport = {
  generatedAt: new Date().toISOString(),
  commitSha,
  dbUpdatedAt,
  policy: { failOnCritical, maxHigh },
  missingComponents,
  overallOutcome: gateBlocked ? 'BLOCKED' : 'PASSED',
  components: summaries,
};
fs.writeFileSync(
  `${ws}/release-reports/trivy-gate-summary.json`,
  `${JSON.stringify(gateReport, null, 2)}\n`,
);

console.log('');
console.log(
  `[DF_PLATFORM] === Security Gate Summary (dbUpdatedAt=${dbUpdatedAt || 'unknown'}) ===`,
);
for (const s of summaries) {
  console.log(
    `[DF_PLATFORM]   ${s.component.padEnd(16)} ${s.policyOutcome.padEnd(14)} CRIT=${String(s.criticalCount ?? 'ERR').padEnd(4)} HIGH=${String(s.highCount ?? 'ERR').padEnd(4)} MED=${String(s.mediumCount ?? 'ERR').padEnd(4)} LOW=${String(s.lowCount ?? 'ERR').padEnd(4)} ${s.digest}`,
  );
}

if (gateBlocked) {
  console.error(
    '[DF_PLATFORM] Security gate BLOCKED: one or more images failed policy or scanner validation.',
  );
  process.exit(1);
}

const cfg = computeConfigBundleInfo(repoRoot);
const mig = computeMigrationRange(repoRoot);
const images = {};
for (const s of summaries) {
  if (!s.completed || s.policyOutcome !== 'PASSED') {
    throw new Error(`Refusing to add unverified image ${s.component} to release manifest.`);
  }
  images[s.component] = {
    repository: `df-platform-release/${s.component}`,
    quarantineRepository: `df-platform-quarantine/${s.component}`,
    digest: s.digest,
    platform: 'linux/amd64',
    reference: `df-platform-release/${s.component}@${s.digest}`,
    scan: {
      component: s.component,
      digest: s.digest,
      completed: s.completed,
      policyOutcome: s.policyOutcome,
      criticalCount: s.criticalCount,
      highCount: s.highCount,
      mediumCount: s.mediumCount,
      lowCount: s.lowCount,
      unknownCount: s.unknownCount,
    },
  };
}

const manifest = {
  manifestSchemaVersion: 1,
  manifestId: `rel-${commitSha.slice(0, 12)}-b${process.env.BUILD_NUMBER}`,
  buildId: process.env.BUILD_TAG || String(process.env.BUILD_NUMBER),
  commitSha,
  branch: process.env.DF_RELEASE_BRANCH,
  target: 'staging',
  composeProject: 'deployforge-platform-staging',
  status: 'PENDING_PROMOTION',
  createdAt: new Date().toISOString(),
  configBundleSha256: cfg.configBundleSha256,
  configFiles: cfg.files,
  migrationRange: mig,
  images,
};

const json = JSON.stringify(manifest, null, 2);
fs.writeFileSync(`${ws}/release-reports/release-manifest.json`, `${json}\n`);
const manifestSha = crypto.createHash('sha256').update(json).digest('hex');
fs.writeFileSync(`${ws}/release-manifest.sha256`, manifestSha);
