import { useState } from 'react';
import {
  BUILD_STAGE_LABELS,
  BUILD_STAGE_STATUS_LABELS,
  type BuildLogEntryDto,
  type BuildStageDto,
} from '@deployforge/contracts';
import { BuildLogViewer } from '../project/BuildLogViewer';
import { Badge } from '../ui/Primitives';
import { TabBar } from '../ui/Tabs';

type ShowcaseTabId = 'overview' | 'repo' | 'timeline' | 'logs' | 'image' | 'runtime';

const SHOWCASE_TABS: ReadonlyArray<{ id: ShowcaseTabId; label: string }> = [
  { id: 'overview', label: 'Project overview' },
  { id: 'repo', label: 'Repository configuration' },
  { id: 'timeline', label: 'Build timeline' },
  { id: 'logs', label: 'Live logs' },
  { id: 'image', label: 'Image details' },
  { id: 'runtime', label: 'Local runtime' },
];

const EXAMPLE_RUN_ID = 'demo-run-0001';

const DEMO_STAGES: BuildStageDto[] = [
  {
    id: 'ds-1',
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'SOURCE_RETRIEVAL',
    orderIndex: 1,
    status: 'SUCCEEDED',
    summary: 'Verified exact SHA fd75f81 on main; stripped .git & secrets.',
    startedAt: '2026-12-16T12:00:01.000Z',
    finishedAt: '2026-12-16T12:00:02.000Z',
    durationMs: 820,
  },
  {
    id: 'ds-2',
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'IMAGE_GENERATION',
    orderIndex: 5,
    status: 'SUCCEEDED',
    summary: 'Rootless BuildKit pushed OCI image to registry:5000.',
    startedAt: '2026-12-16T12:00:04.000Z',
    finishedAt: '2026-12-16T12:00:11.000Z',
    durationMs: 6410,
  },
  {
    id: 'ds-3',
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'VULNERABILITY_SCAN',
    orderIndex: 6,
    status: 'SUCCEEDED',
    summary: 'Trivy 0.60.0 passed policy (CRITICAL=0, HIGH=0).',
    startedAt: '2026-12-16T12:00:11.000Z',
    finishedAt: '2026-12-16T12:00:13.000Z',
    durationMs: 2200,
  },
  {
    id: 'ds-4',
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'SMOKE_TEST',
    orderIndex: 7,
    status: 'SUCCEEDED',
    summary: 'Temporary smoke container passed HTTP 200 on / (port 3000) and exited cleanly.',
    startedAt: '2026-12-16T12:00:13.000Z',
    finishedAt: '2026-12-16T12:00:15.000Z',
    durationMs: 1780,
  },
];

const DEMO_LOGS: BuildLogEntryDto[] = [
  {
    id: 'dl-1',
    seq: 1,
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'SOURCE_RETRIEVAL',
    level: 'INFO',
    lineNumber: 1,
    source: 'WORKER',
    message: 'Verified installation consent & staged commit fd75f8100e40.',
    createdAt: '2026-12-16T12:00:01.400Z',
  },
  {
    id: 'dl-2',
    seq: 2,
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'IMAGE_GENERATION',
    level: 'INFO',
    lineNumber: 2,
    source: 'JENKINS',
    message: '[DF_STAGE:IMAGE_GENERATION] buildctl pushed sha256:2b400c20…95d',
    createdAt: '2026-12-16T12:00:10.500Z',
  },
  {
    id: 'dl-3',
    seq: 3,
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'VULNERABILITY_SCAN',
    level: 'INFO',
    lineNumber: 3,
    source: 'JENKINS',
    message: '[DF_STAGE:VULNERABILITY_SCAN] CRITICAL=0 HIGH=0 MEDIUM=1 LOW=3 PASSED',
    createdAt: '2026-12-16T12:00:13.000Z',
  },
  {
    id: 'dl-4',
    seq: 4,
    deploymentRunId: EXAMPLE_RUN_ID,
    buildAttemptId: 'da-1',
    stage: 'SMOKE_TEST',
    level: 'INFO',
    lineNumber: 4,
    source: 'WORKER',
    message: 'Smoke container returned HTTP 200 on / in 1781ms and was removed.',
    createdAt: '2026-12-16T12:00:15.000Z',
  },
];

export function WorkspaceShowcase() {
  const [activeTab, setActiveTab] = useState<ShowcaseTabId>('timeline');

  return (
    <div className="relative overflow-hidden rounded-token-lg border border-white/[0.11] bg-[#0A0C11] shadow-[0_32px_96px_rgba(0,0,0,0.85)]">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-[var(--df-indigo-glow)] via-transparent to-transparent"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-[var(--df-accent)]/60 to-transparent"
      />

      {/* Simulated desktop workspace titlebar */}
      <div className="relative z-10 border-b border-border bg-[#0D1017] px-4 pt-3.5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
          <div className="flex items-center gap-2.5">
            <Badge tone="neutral">Example workspace</Badge>
            <span className="font-mono text-xs text-ink-secondary">
              Scorpion950/DeployForge
            </span>
          </div>
          <span className="font-mono text-xs text-ink-muted">
            Demonstration data · Isolated from real jobs
          </span>
        </div>

        <TabBar
          tabs={SHOWCASE_TABS}
          value={activeTab}
          onChange={setActiveTab}
          ariaLabel="Workspace showcase tabs"
          idPrefix="showcase-tab"
          panelIdPrefix="showcase-tabpanel"
        />
      </div>

      {/* Tab panels */}
      <div className="relative z-10 p-5 sm:p-6">
        {activeTab === 'overview' ? (
          <div key="overview" className="df-tab-panel-enter grid gap-4 sm:grid-cols-3">
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <p className="text-xs uppercase tracking-wider text-ink-muted">Repository</p>
              <p className="font-mono text-sm font-medium text-ink">
                Scorpion950/DeployForge
              </p>
              <p className="text-xs text-ink-secondary">Branch: main · SHA fd75f81</p>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <p className="text-xs uppercase tracking-wider text-ink-muted">Application</p>
              <p className="font-mono text-sm font-medium text-ink">NODE_SERVICE (v1)</p>
              <p className="text-xs text-ink-secondary">Root: app · Port 3000 · /</p>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <p className="text-xs uppercase tracking-wider text-ink-muted">Local runtime</p>
              <Badge tone="success">Running</Badge>
              <p className="font-mono text-xs text-ink-secondary">
                sample-app-2ccdc0cf.localhost:8083
              </p>
            </div>
          </div>
        ) : activeTab === 'repo' ? (
          <div key="repo" className="df-tab-panel-enter grid gap-4 sm:grid-cols-2">
            <div className="rounded-token border border-border bg-surface p-4 space-y-2.5 text-xs">
              <p className="font-semibold text-ink">Immutable GitHub source configuration</p>
              <div className="flex justify-between gap-2 border-t border-border pt-2">
                <span className="text-ink-muted">Target</span>
                <code className="font-mono text-ink">LOCAL</code>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-ink-muted">Branch</span>
                <code className="font-mono text-ink">main</code>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-ink-muted">Commit SHA</span>
                <code className="font-mono text-accent">fd75f8100e40e89f…</code>
              </div>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-2.5 text-xs">
              <p className="font-semibold text-ink">Build template &amp; runtime bounds</p>
              <div className="flex justify-between gap-2 border-t border-border pt-2">
                <span className="text-ink-muted">Framework</span>
                <code className="font-mono text-ink">NODE_SERVICE</code>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-ink-muted">Start command</span>
                <code className="font-mono text-ink">npm start</code>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-ink-muted">Health probe</span>
                <code className="font-mono text-ink">GET / on port 3000</code>
              </div>
            </div>
          </div>
        ) : activeTab === 'timeline' ? (
          <ol
            key="timeline"
            className="df-tab-panel-enter space-y-2"
            aria-label="Example workspace stage timeline"
          >
            {DEMO_STAGES.map((st) => (
              <li
                key={st.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-token border border-border bg-surface px-4 py-2.5"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs tabular-nums text-ink-muted">
                      0{st.orderIndex}
                    </span>
                    <span className="text-sm font-medium text-ink">
                      {BUILD_STAGE_LABELS[st.stage]}
                    </span>
                    <Badge tone="success">
                      {BUILD_STAGE_STATUS_LABELS[st.status]}
                    </Badge>
                  </div>
                  <p className="text-xs text-ink-secondary">{st.summary}</p>
                </div>
                <span className="font-mono text-xs tabular-nums text-ink-muted">
                  {((st.durationMs ?? 0) / 1000).toFixed(1)} s
                </span>
              </li>
            ))}
          </ol>
        ) : activeTab === 'logs' ? (
          <div key="logs" className="df-tab-panel-enter">
            <BuildLogViewer logs={DEMO_LOGS} stages={DEMO_STAGES} isActive={false} />
          </div>
        ) : activeTab === 'image' ? (
          <dl key="image" className="df-tab-panel-enter grid gap-4 text-xs sm:grid-cols-2">
            <div className="rounded-token border border-border bg-surface p-4 space-y-1 sm:col-span-2">
              <dt className="uppercase tracking-wider text-ink-muted">Registry manifest digest</dt>
              <dd className="break-all font-mono text-ink">
                sha256:2b400c204785d9c4e5a80872521ae1434ccbfa80ca61372e76b3c3a1d253f95d
              </dd>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <dt className="uppercase tracking-wider text-ink-muted">Local image ID</dt>
              <dd className="break-all font-mono text-ink-secondary">
                sha256:b6f6f984eae934a85a5c22df2ce712a7febf7d19d9a9d21a2e0f4f3dfd1dc319
              </dd>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <dt className="uppercase tracking-wider text-ink-muted">Isolated smoke test</dt>
              <dd className="text-success font-medium">
                HTTP 200 OK on / (container removed)
              </dd>
            </div>
          </dl>
        ) : (
          <dl key="runtime" className="df-tab-panel-enter grid gap-4 text-xs sm:grid-cols-2">
            <div className="rounded-token border border-border bg-surface p-4 space-y-1 sm:col-span-2">
              <dt className="uppercase tracking-wider text-ink-muted">Isolated app-gateway URL</dt>
              <dd className="break-all font-mono text-ink">
                http://sample-app-2ccdc0cf.localhost:8083
              </dd>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <dt className="uppercase tracking-wider text-ink-muted">Runtime isolation</dt>
              <dd className="font-mono text-ink-secondary">
                Internal bridge · cap-drop ALL · non-root
              </dd>
            </div>
            <div className="rounded-token border border-border bg-surface p-4 space-y-1">
              <dt className="uppercase tracking-wider text-ink-muted">Health observation</dt>
              <dd className="font-medium text-success">
                HEALTHY (HTTP 200) · start / stop / restart / remove
              </dd>
            </div>
          </dl>
        )}
      </div>
    </div>
  );
}
