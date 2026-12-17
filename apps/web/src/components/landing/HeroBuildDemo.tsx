import { useEffect, useRef, useState } from 'react';
import { ArchMark } from '../ArchMark';
import { Badge } from '../ui/Primitives';

interface DemoStage {
  id: string;
  shortLabel: string;
  label: string;
  command: string;
  detail: string;
}

const DEMO_STAGES: readonly DemoStage[] = [
  {
    id: 'repo',
    shortLabel: 'Repo',
    label: 'Repository connected',
    command: '$ deployforge prepare --repo Scorpion950/DeployForge --branch main',
    detail: 'Installation consent verified · pinned revision fd75f81',
  },
  {
    id: 'source',
    shortLabel: 'Source',
    label: 'Source retrieved',
    command: '$ checkout --sha fd75f8100e40e89f6cc37a019438b529561dab5c --strip-secrets',
    detail: 'Sanitized context tarball staged (no .git or .env files)',
  },
  {
    id: 'build',
    shortLabel: 'App',
    label: 'Application built',
    command: '$ node -v && echo "[NODE_SERVICE] app/ verified (non-root user)"',
    detail: 'Node.js service workspace verified inside isolated builder',
  },
  {
    id: 'image',
    shortLabel: 'Image',
    label: 'Docker image created',
    command: '$ buildctl build --frontend dockerfile.v0 --output push=registry:5000',
    detail: 'OCI digest sha256:2b400c20… pushed cleanly to local registry',
  },
  {
    id: 'scan',
    shortLabel: 'Scan',
    label: 'Security scan completed',
    command: '$ trivy image localhost:5050/df-app@sha256:2b400c20 --format json',
    detail: 'CRITICAL=0 · HIGH=22 · MEDIUM=6 · policy gate passed',
  },
  {
    id: 'ready',
    shortLabel: 'Ready',
    label: 'Ready for local deploy',
    command: '$ smoke-check GET http://df-smoke:3000/ -> HTTP 200 (removed)',
    detail: 'Verified immutable image registered · ready for local runtime',
  },
];

const BRANCH_HASHES = {
  main: 'fd75f81',
  'feat/platform-foundation': '73b7deb',
} as const;

export function HeroBuildDemo() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [branch, setBranch] = useState<'main' | 'feat/platform-foundation'>('main');
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(true);
  const [inView, setInView] = useState<boolean>(true);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof window.IntersectionObserver !== 'function') {
      return;
    }
    const observer = new window.IntersectionObserver(
      (entries) => {
        if (entries[0]) {
          setInView(entries[0].isIntersecting);
        }
      },
      { threshold: 0.1 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!playing || !inView) {
      return;
    }
    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      setActiveIndex(DEMO_STAGES.length - 1);
      setPlaying(false);
      return;
    }

    const delayMs = activeIndex >= DEMO_STAGES.length - 1 ? 2600 : 1150;
    const timer = window.setTimeout(() => {
      setActiveIndex((prev) => (prev >= DEMO_STAGES.length - 1 ? 0 : prev + 1));
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [playing, activeIndex, inView]);

  function handleReplay() {
    setActiveIndex(0);
    setPlaying(true);
  }

  function handleSelectStage(index: number) {
    setActiveIndex(index);
    setPlaying(false);
  }

  const currentStage = DEMO_STAGES[activeIndex];
  const traceProgress = (activeIndex + 1) / DEMO_STAGES.length;
  const lineRatio = activeIndex / (DEMO_STAGES.length - 1);

  return (
    <div
      ref={containerRef}
      className="relative mx-auto max-w-4xl overflow-hidden rounded-token-lg border border-white/[0.11] bg-[#0A0C11]/95 shadow-[0_30px_100px_rgba(0,0,0,0.85)]"
    >
      {/* Restrained illuminated bottom horizon edge */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-[var(--df-accent)]/60 to-transparent"
      />

      {/* Top compact repository & controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0D1017] px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge tone="neutral">Example</Badge>
          <span className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-ink">
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              fill="currentColor"
              className="h-3.5 w-3.5 text-ink-muted shrink-0"
            >
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z" />
            </svg>
            <span className="truncate">Scorpion950/DeployForge</span>
          </span>

          <label className="sr-only" htmlFor="hero-demo-branch">
            Example branch
          </label>
          <select
            id="hero-demo-branch"
            value={branch}
            onChange={(e) =>
              setBranch(e.target.value as 'main' | 'feat/platform-foundation')
            }
            className="rounded-[var(--df-radius-sm)] border border-white/[0.12] bg-[#141824] px-2 py-0.5 font-mono text-xs text-ink-secondary hover:border-white/[0.24] cursor-pointer"
          >
            <option value="main">main</option>
            <option value="feat/platform-foundation">feat/platform-foundation</option>
          </select>

          <code className="rounded-[var(--df-radius-sm)] border border-white/[0.08] bg-[#121622] px-2 py-0.5 font-mono text-xs text-accent">
            {BRANCH_HASHES[branch]}
          </code>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? 'Pause demo playback' : 'Resume demo playback'}
            className="df-pressable rounded-[var(--df-radius-sm)] border border-white/[0.12] bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary hover:border-white/[0.24] hover:text-ink cursor-pointer"
          >
            {playing ? 'Pause' : 'Play'}
          </button>
          <button
            type="button"
            onClick={handleReplay}
            aria-label="Replay demo"
            className="df-pressable rounded-[var(--df-radius-sm)] border border-[var(--df-accent-border)] bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/20 cursor-pointer"
          >
            Replay demo
          </button>
        </div>
      </div>

      {/* Body: Desktop horizontal connected stage bar + compact output */}
      <div className="p-4 sm:p-6 space-y-5">
        <div className="hidden sm:block">
          <div className="relative flex items-center justify-between px-3">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-8 right-8 top-3.5 h-0.5 overflow-hidden bg-white/[0.08]"
            >
              <div
                className="df-transform-300 h-full w-full origin-left bg-gradient-to-r from-[#22C55E] via-[#FF641F] to-[#FF641F]"
                style={{ transform: `scaleX(${lineRatio})` }}
              />
            </div>

            {DEMO_STAGES.map((stage, idx) => {
              const completed =
                idx < activeIndex ||
                (idx === activeIndex && activeIndex === DEMO_STAGES.length - 1);
              const active = idx === activeIndex && activeIndex < DEMO_STAGES.length - 1;
              return (
                <button
                  key={stage.id}
                  type="button"
                  onClick={() => handleSelectStage(idx)}
                  aria-current={idx === activeIndex ? 'step' : undefined}
                  className="df-pressable relative z-10 flex flex-col items-center gap-2 text-center group cursor-pointer focus-visible:outline-none"
                >
                  <span
                    className={`df-stage-node flex h-7 w-7 items-center justify-center rounded-full border text-[11px] font-mono ${
                      completed
                        ? 'border-success/60 bg-[#0D2216] text-success'
                        : active
                          ? 'border-accent bg-[#26140C] text-accent shadow-[0_0_16px_rgba(255,100,31,0.4)]'
                          : 'border-white/[0.14] bg-[#10131A] text-ink-muted group-hover:border-white/[0.3]'
                    }`}
                  >
                    {completed ? (
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 12 12"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        className="h-3.5 w-3.5"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M2.5 6.2l2.3 2.3L9.5 3.8" />
                      </svg>
                    ) : (
                      idx + 1
                    )}
                  </span>
                  <span
                    className={`max-w-[96px] text-[11px] leading-tight transition-colors duration-150 ${
                      idx === activeIndex
                        ? 'font-semibold text-ink'
                        : completed
                          ? 'text-ink-secondary'
                          : 'text-ink-muted group-hover:text-ink-secondary'
                    }`}
                  >
                    {stage.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Dedicated compact Mobile stage stepper (< 640px) */}
        <div className="sm:hidden space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-mono tabular-nums text-accent">
              Stage {activeIndex + 1} / {DEMO_STAGES.length}
            </span>
            <span className="font-semibold text-ink">{currentStage.label}</span>
          </div>
          <div className="grid grid-cols-6 gap-1.5" role="group" aria-label="Select demo stage">
            {DEMO_STAGES.map((stage, idx) => (
              <button
                key={stage.id}
                type="button"
                aria-label={stage.label}
                aria-pressed={idx === activeIndex}
                onClick={() => handleSelectStage(idx)}
                className={`h-1.5 rounded-full transition-colors duration-150 cursor-pointer ${
                  idx < activeIndex || (idx === activeIndex && activeIndex === DEMO_STAGES.length - 1)
                    ? 'bg-success'
                    : idx === activeIndex
                      ? 'bg-accent'
                      : 'bg-white/[0.12]'
                }`}
              />
            ))}
          </div>
        </div>

        {/* Minimal architectural terminal + animated DeployForge ArchMark readout */}
        <div className="grid gap-4 rounded-token border border-white/[0.08] bg-[#06070A]/90 p-3.5 sm:grid-cols-[1fr_auto] sm:items-center sm:px-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-col gap-1 text-xs sm:flex-row sm:items-center sm:gap-2">
              <div className="flex items-center gap-2 shrink-0">
                <span
                  className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                    activeIndex === DEMO_STAGES.length - 1 ? 'bg-success' : 'bg-accent'
                  }`}
                />
                <span className="font-semibold text-ink">{currentStage.label}</span>
              </div>
              <span className="hidden text-ink-muted sm:inline">·</span>
              <span className="text-ink-secondary sm:truncate">{currentStage.detail}</span>
            </div>
            <p className="truncate font-mono text-xs text-ink-muted">
              {currentStage.command}
            </p>
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-white/[0.06] pt-2.5 sm:border-t-0 sm:border-l sm:pl-4 sm:pt-0">
            <ArchMark className="h-9 w-9 shrink-0" traceProgress={traceProgress} />
            <div className="text-right">
              <p className="font-mono text-[11px] uppercase tracking-wider text-ink-muted">
                {activeIndex === DEMO_STAGES.length - 1 ? 'Image ready' : 'Building'}
              </p>
              <p className="font-mono text-xs tabular-nums text-ink">
                {Math.round(traceProgress * 100)}%
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
