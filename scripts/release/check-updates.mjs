import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '../..');

function readText(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function collectPinnedInventory() {
  const pkg = JSON.parse(readText('package.json'));
  const composeDev = readText('compose.dev.yaml');
  const composeStaging = readText('compose.staging.yaml');
  const jenkinsDf = readText('jenkins/controller/Dockerfile');
  const agentDf = readText('jenkins/agent/Dockerfile');
  const platformAgentDf = readText('jenkins/platform-agent/Dockerfile');
  const apiDf = readText('apps/api/Dockerfile');
  const pluginsTxt = readText('jenkins/controller/plugins.txt')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  return {
    packageManager: pkg.packageManager || 'unknown',
    nodeBaseApi: (apiDf.match(/FROM\s+(node:[^\s]+)/) || [])[1] || 'unknown',
    jenkinsController: (jenkinsDf.match(/FROM\s+(jenkins\/jenkins:[^\s]+)/) || [])[1] || 'unknown',
    jenkinsAgent: (agentDf.match(/FROM\s+(jenkins\/inbound-agent:[^\s]+)/) || [])[1] || 'unknown',
    jenkinsPluginCount: pluginsTxt.length,
    trivy: (platformAgentDf.match(/aquasec\/trivy:([^\s\\]+)/) || [])[1] || 'unknown',
    buildkit: (composeDev.match(/moby\/buildkit:([^\s]+)/) || [])[1] || 'unknown',
    postgresDev: (composeDev.match(/image:\s*(postgres:[^\s]+)/) || [])[1] || 'unknown',
    postgresStaging: (composeStaging.match(/image:\s*(postgres:[^\s]+)/) || [])[1] || 'unknown',
    redisDev: (composeDev.match(/image:\s*(redis:[^\s]+)/) || [])[1] || 'unknown',
    redisStaging: (composeStaging.match(/image:\s*(redis:[^\s]+)/) || [])[1] || 'unknown',
    registryDev: (composeDev.match(/image:\s*(registry:[^\s]+)/) || [])[1] || 'unknown',
  };
}

async function runPnpmCommand(args) {
  const bin = process.platform === 'win32' ? 'cmd.exe' : 'pnpm';
  const finalArgs = process.platform === 'win32' ? ['/d', '/s', '/c', 'pnpm', ...args] : args;
  try {
    const { stdout } = await execFileAsync(bin, finalArgs, {
      cwd: repoRoot,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || err.message || ''),
    };
  }
}

async function checkOnlineJenkinsAdvisories(installedPluginLines) {
  const res = await fetch('https://updates.jenkins.io/stable/update-center.json', {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`Update Center returned HTTP ${res.status}`);
  }
  const text = await res.text();
  const jsonText = text
    .replace(/^\s*updateCenter\.post\(\s*/u, '')
    .replace(/\);\s*$/u, '');
  const data = JSON.parse(jsonText);
  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  const coreVersion = data.core?.version || 'unknown';

  const installedMap = new Map();
  for (const entry of installedPluginLines) {
    const idx = entry.indexOf(':');
    if (idx > 0) {
      installedMap.set(entry.slice(0, idx), entry.slice(idx + 1));
    }
  }

  const pluginUpdates = [];
  for (const [id, pinnedVer] of installedMap.entries()) {
    const ucPlugin = data.plugins?.[id];
    if (ucPlugin && ucPlugin.version && ucPlugin.version !== pinnedVer) {
      pluginUpdates.push({ id, pinned: pinnedVer, latestStable: ucPlugin.version });
    }
  }

  return {
    latestStableCore: coreVersion,
    totalAdvisoriesInUc: warnings.length,
    pluginUpdates,
  };
}

async function main() {
  const online = process.argv.includes('--online');
  const jsonOut = process.argv.includes('--json');

  const inventory = collectPinnedInventory();
  const outdatedRes = await runPnpmCommand(['outdated', '--format', 'json']);
  let outdatedPackages = {};
  if (outdatedRes.stdout.trim()) {
    try {
      outdatedPackages = JSON.parse(outdatedRes.stdout);
    } catch {
      outdatedPackages = { parseError: 'Non-JSON output from pnpm outdated' };
    }
  }

  let jenkinsStatus = { checked: false, reason: 'Run with --online to query Jenkins Update Center' };
  if (online) {
    try {
      const pluginsTxt = readText('jenkins/controller/plugins.txt')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      jenkinsStatus = { checked: true, ...(await checkOnlineJenkinsAdvisories(pluginsTxt)) };
    } catch (err) {
      jenkinsStatus = { checked: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const summary = {
    checkedAt: new Date().toISOString(),
    mode: online ? 'online-read-only' : 'offline-read-only',
    inventory,
    outdatedPackages,
    jenkinsStatus,
  };

  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log('[DF_UPDATE_CHECK] Read-only pinned version inventory:');
  for (const [k, v] of Object.entries(inventory)) {
    console.log(`  - ${k}: ${v}`);
  }
  const outdatedCount = Object.keys(outdatedPackages).length;
  console.log(`[DF_UPDATE_CHECK] pnpm outdated entries: ${outdatedCount}`);
  if (outdatedCount > 0) {
    for (const [name, info] of Object.entries(outdatedPackages)) {
      const cur = info?.current ?? '?';
      const lat = info?.latest ?? '?';
      console.log(`  - ${name}: ${cur} -> ${lat}`);
    }
  }
  if (jenkinsStatus.checked) {
    console.log(
      `[DF_UPDATE_CHECK] Jenkins UC stable core=${jenkinsStatus.latestStableCore}, plugin updates available=${jenkinsStatus.pluginUpdates.length}`,
    );
    for (const pu of jenkinsStatus.pluginUpdates) {
      console.log(`  - plugin ${pu.id}: ${pu.pinned} -> ${pu.latestStable}`);
    }
  } else {
    console.log(`[DF_UPDATE_CHECK] Jenkins UC check skipped (${jenkinsStatus.reason || jenkinsStatus.error})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
