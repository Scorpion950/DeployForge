import { useState } from 'react';
import { Badge, Card } from '../ui/Primitives';

const BRANCH_REVISIONS = [
  {
    branch: 'main',
    sha: 'fd75f8100e40e89f6cc37a019438b529561dab5c',
    root: 'app',
    type: 'NODE_SERVICE',
  },
  {
    branch: 'feat/platform-foundation',
    sha: '73b7deb48f1920ad6e9341fa88b76c14203fe912',
    root: 'apps/web',
    type: 'REACT_VITE',
  },
] as const;

export function FeatureInteractiveGrid() {
  const [branchIdx, setBranchIdx] = useState(0);
  const [copiedSha, setCopiedSha] = useState(false);
  const [revealMaskSample, setRevealMaskSample] = useState(false);
  const [logFilter, setLogFilter] = useState<'ALL' | 'WARN'>('ALL');
  const [simulateCritical, setSimulateCritical] = useState(false);

  const currentRev = BRANCH_REVISIONS[branchIdx];

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(currentRev.sha);
      setCopiedSha(true);
      window.setTimeout(() => setCopiedSha(false), 1600);
    } catch {
      // Clipboard blocked in restricted context
    }
  }

  return (
    <div className="grid gap-5 lg:grid-cols-12">
      {/* Wide asymmetric card 1: GitHub branch & exact commit pinning */}
      <Card className="df-hover-card lg:col-span-7 p-6 flex flex-col justify-between gap-5">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-ink">
              Branch &amp; exact commit selection
            </h3>
            <Badge tone="neutral">Interactive example</Badge>
          </div>
          <p className="text-sm text-ink-secondary">
            Preparing a deployment freezes the exact commit hash and framework configuration. Later
            branch commits never silently change an in-flight build.
          </p>
        </div>

        <div className="space-y-3 rounded-token border border-border bg-[#06070A] p-4">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Select branch preview">
            {BRANCH_REVISIONS.map((rev, idx) => (
              <button
                key={rev.branch}
                type="button"
                aria-pressed={idx === branchIdx}
                onClick={() => {
                  setBranchIdx(idx);
                  setCopiedSha(false);
                }}
                className={`df-pressable rounded-token border px-2.5 py-1 font-mono text-xs cursor-pointer ${
                  idx === branchIdx
                    ? 'border-[var(--df-accent-border)] bg-accent-soft text-accent'
                    : 'border-border bg-surface text-ink-secondary hover:border-border-strong'
                }`}
              >
                {rev.branch}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <code className="break-all font-mono text-xs text-ink">{currentRev.sha}</code>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="df-pressable min-w-[5.25rem] rounded-[var(--df-radius-sm)] border border-border bg-surface-muted px-2.5 py-1 text-xs font-medium text-ink hover:border-border-strong cursor-pointer"
            >
              {copiedSha ? 'Copied' : 'Copy SHA'}
            </button>
          </div>
          <p className="font-mono text-[11px] text-ink-muted">
            Type: {currentRev.type} · Root: {currentRev.root}
          </p>
        </div>
      </Card>

      {/* Narrow card 2: Encrypted variable write-only masking */}
      <Card className="df-hover-card lg:col-span-5 p-6 flex flex-col justify-between gap-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-ink">Write-only secret masking</h3>
            <span className="font-mono text-[11px] text-accent">AES-256-GCM</span>
          </div>
          <p className="text-sm text-ink-secondary">
            Secrets stay encrypted at rest, injected ephemerally at runtime only, and never written
            into Docker build layers or browser responses.
          </p>
        </div>

        <div className="rounded-token border border-border bg-[#06070A] p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs">
            <code className="font-mono text-ink">DATABASE_URL</code>
            <button
              type="button"
              onClick={() => setRevealMaskSample((v) => !v)}
              className="text-xs font-medium text-accent hover:underline cursor-pointer"
            >
              {revealMaskSample ? 'Hide check' : 'Inspect stored shape'}
            </button>
          </div>
          <p className="font-mono text-xs text-ink-muted break-all">
            {revealMaskSample
              ? 'Stored envelope: v1:<iv>:<tag>:<ciphertext> · API returns masked: ••••••••'
              : '••••••••••••••••••••••••'}
          </p>
        </div>
      </Card>

      {/* Narrow card 3: Live terminal redaction & filter */}
      <Card className="df-hover-card lg:col-span-5 p-6 flex flex-col justify-between gap-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-ink">Redacted log streaming</h3>
          <button
            type="button"
            aria-pressed={logFilter === 'WARN'}
            onClick={() => setLogFilter((f) => (f === 'ALL' ? 'WARN' : 'ALL'))}
            className="df-pressable rounded-token border border-border bg-surface-muted px-2.5 py-1 text-xs font-medium text-ink-secondary hover:text-ink cursor-pointer"
          >
            {logFilter === 'WARN' ? 'Warnings only' : 'All lines'}
          </button>
        </div>

        <div className="rounded-token border border-border bg-[#06070A] p-3.5 font-mono text-xs space-y-1.5">
          {logFilter === 'ALL' ? (
            <p className="text-ink-secondary">
              <span className="text-ink-muted">[INFO]</span> Auth header redacted -&gt; [redacted-secret]
            </p>
          ) : null}
          <p className="text-warning">
            <span className="text-warning">[WARN]</span> Non-critical advisory logged for review
          </p>
          {logFilter === 'ALL' ? (
            <p className="text-success">
              <span className="text-success">[PASS]</span> App container healthy on :8083
            </p>
          ) : null}
        </div>
      </Card>

      {/* Wide asymmetric card 4: Trivy scan policy & artifact gate */}
      <Card className="df-hover-card lg:col-span-7 p-6 flex flex-col justify-between gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-ink">
              Vulnerability scanning &amp; digest gating
            </h3>
            <p className="text-sm text-ink-secondary">
              Scanner failures never appear as clean scans. Policy thresholds block promotion before
              an image reaches Image ready or local runtime rollout.
            </p>
          </div>
          <button
            type="button"
            aria-pressed={simulateCritical}
            onClick={() => setSimulateCritical((s) => !s)}
            className="df-pressable rounded-token border border-border bg-surface-muted px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong cursor-pointer"
          >
            {simulateCritical ? 'Reset policy view' : 'Simulate Critical CVE'}
          </button>
        </div>

        <div className="grid grid-cols-4 gap-2 text-center font-mono text-xs tabular-nums">
          <div className="rounded-token border border-border bg-[#06070A] py-2.5">
            <div className="text-ink-muted">CRIT</div>
            <div className={simulateCritical ? 'text-danger font-bold' : 'text-ink font-semibold'}>
              {simulateCritical ? 1 : 0}
            </div>
          </div>
          <div className="rounded-token border border-border bg-[#06070A] py-2.5">
            <div className="text-ink-muted">HIGH</div>
            <div className="font-semibold text-ink">{simulateCritical ? 3 : 0}</div>
          </div>
          <div className="rounded-token border border-border bg-[#06070A] py-2.5">
            <div className="text-ink-muted">MED</div>
            <div className="font-semibold text-ink">1</div>
          </div>
          <div className="rounded-token border border-border bg-[#06070A] flex flex-col items-center justify-center px-2">
            <Badge tone={simulateCritical ? 'danger' : 'success'}>
              {simulateCritical ? 'Blocked' : 'Passed'}
            </Badge>
          </div>
        </div>
      </Card>
    </div>
  );
}
