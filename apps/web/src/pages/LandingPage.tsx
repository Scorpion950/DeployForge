import { useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { ArchMark } from '../components/ArchMark';
import { FeatureInteractiveGrid } from '../components/landing/FeatureInteractiveGrid';
import { HeroBuildDemo } from '../components/landing/HeroBuildDemo';
import { WorkspaceShowcase } from '../components/landing/WorkspaceShowcase';
import {
  BlurTextReveal,
  ScrollRevealSection,
} from '../components/motion/MotionPrimitives';
import { ParticleField } from '../components/motion/ParticleField';
import { APP_NAME } from '../lib/api';
import { useSessionQuery } from '../lib/queries';

const WHY_ITEMS = [
  {
    index: '01',
    title: 'Connect your repositories',
    detail:
      'Authorize your GitHub repositories with short-lived installation tokens and per-owner project boundaries.',
  },
  {
    index: '02',
    title: 'Build exact revisions',
    detail:
      'Freeze the 40-character commit SHA, target, and versioned configuration inside an immutable prepared snapshot.',
  },
  {
    index: '03',
    title: 'Follow live build & runtime logs',
    detail:
      'Watch ordered build stages and container stdout/stderr stream over SSE with split-chunk secret redaction.',
  },
  {
    index: '04',
    title: 'Deploy locally on isolated routes',
    detail:
      'Run verified OCI digests in isolated project networks with health probes, start/stop/restart controls, and deterministic .localhost:8083 URLs.',
  },
] as const;

const WORKFLOW_STEPS = [
  {
    step: '01',
    title: 'Connect GitHub',
    body: 'Install and select the exact repository and branch for your project.',
  },
  {
    step: '02',
    title: 'Configure your application',
    body: 'Choose Node.js, React / Vite, or Dockerfile with encrypted variables.',
  },
  {
    step: '03',
    title: 'Prepare & build',
    body: 'Pin a commit snapshot and compile an image inside Jenkins & rootless BuildKit.',
  },
  {
    step: '04',
    title: 'Verify image & scan',
    body: 'Inspect the OCI digest, Trivy policy outcome, and ephemeral smoke check.',
  },
  {
    step: '05',
    title: 'Deploy locally',
    body: 'Launch on an isolated network behind app-gateway with live health & logs.',
  },
] as const;

const SUPPORTED_APPS = [
  {
    kind: 'React / Vite',
    badge: 'Static SPA',
    detail:
      'Detects pnpm, yarn, or npm lockfiles, runs configured tests, passes public VITE_* build variables only, and packages static assets into non-root Nginx on port 8080 with SPA route fallback.',
  },
  {
    kind: 'Node.js services',
    badge: 'Plain Node · Express · NestJS',
    detail:
      'Installs from lockfiles or skips dependencies cleanly for zero-dependency services, runs tests/builds when configured, and runs under the non-root node user on your configured port.',
  },
  {
    kind: 'Dockerfile-based applications',
    badge: 'Trusted repository Dockerfile',
    detail:
      'Validates your repository Dockerfile path and root directory against path traversal and compiles inside an isolated rootless BuildKit sandbox.',
  },
] as const;

const WALKTHROUGH_STEPS = [
  {
    label: '1 · Source pin',
    detail: 'Resolve Scorpion950/DeployForge on branch main -> commit fd75f81 verified.',
  },
  {
    label: '2 · Sanitized archive',
    detail: 'Extract app/ into isolated staging; .git, private keys, and .env files excluded.',
  },
  {
    label: '3 · Build & Trivy scan',
    detail: 'Rootless BuildKit compiles non-root Node image; Trivy scans pushed digest.',
  },
  {
    label: '4 · Local isolated runtime',
    detail: 'Container starts on df-net-<id>, passes direct + routed HTTP 200 checks, and serves on .localhost:8083.',
  },
] as const;

const FAQ_ITEMS = [
  {
    q: 'What is DeployForge?',
    a: 'DeployForge is a self-service container build and local delivery control plane where developers connect authorized GitHub repositories, freeze exact revisions, execute isolated image builds, scan artifacts, and run verified containers locally.',
  },
  {
    q: 'How do I connect a GitHub repository?',
    a: 'From any project inside your workspace, open Repository, connect your GitHub App account over OAuth + PKCE, choose an authorized repository, and pick the branch whose commit SHA you want to freeze.',
  },
  {
    q: 'Which application types are supported?',
    a: 'DeployForge supports React / Vite static bundles, Node.js services (plain Node, Express, NestJS), and custom validated repository Dockerfiles.',
  },
  {
    q: 'How are environment variables protected?',
    a: 'Sensitive variables are encrypted at rest with AES-256-GCM, checked before build dispatch, redacted across streaming build and runtime log chunks, and never written into Docker build arguments or image layers.',
  },
  {
    q: 'Can I inspect build and container logs?',
    a: 'Yes. Both Jenkins build logs and running application stdout/stderr logs stream over authenticated Server-Sent Events with search, level/stream filtering, line wrapping, and copy actions.',
  },
  {
    q: 'What happens when a deploy or build fails?',
    a: 'DeployForge records the exact failed stage, actionable error code, and redacted logs while preserving any prior healthy local runtime container during failed redeploys.',
  },
  {
    q: 'How does local deployment work today?',
    a: 'Once an image passes Trivy policy and smoke verification, Deploy launches it on an isolated internal Docker bridge with resource caps, runs direct + routed HTTP health checks, and exposes a local .localhost:8083 URL via app-gateway. Cloud AWS provisioning arrives in a later milestone.',
  },
] as const;

export function LandingPage() {
  const sessionQuery = useSessionQuery();
  const user = sessionQuery.data?.user ?? null;

  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [walkthroughStep, setWalkthroughStep] = useState<number>(0);

  function handleHeroPointerMove(e: React.PointerEvent<HTMLElement>) {
    if (e.pointerType !== 'mouse') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const xPct = (((e.clientX - rect.left) / Math.max(1, rect.width)) * 100).toFixed(1);
    const yPct = (((e.clientY - rect.top) / Math.max(1, rect.height)) * 100).toFixed(1);
    e.currentTarget.style.setProperty('--mx', `${xPct}%`);
    e.currentTarget.style.setProperty('--my', `${yPct}%`);
  }

  return (
    <div className="relative overflow-x-clip bg-bg">
      {/* HERO SECTION */}
      <section
        onPointerMove={handleHeroPointerMove}
        style={{ '--mx': '50%', '--my': '38%' } as CSSProperties}
        className="relative isolate overflow-hidden pb-16 pt-10 sm:pb-24 sm:pt-14"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-20 df-hero-planes"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-20 df-perspective-grid [mask-image:radial-gradient(ellipse_75%_65%_at_50%_20%,black_30%,transparent_85%)]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 opacity-85"
        >
          <ParticleField density={42} />
        </div>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10"
          style={{
            background:
              'radial-gradient(560px circle at var(--mx) var(--my), rgba(66, 133, 255, 0.11), transparent 68%)',
          }}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 -z-10 h-24 bg-gradient-to-t from-[#06070A] to-transparent"
        />

        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="mx-auto max-w-3xl text-center">
            <h1 className="text-[clamp(2.5rem,6vw,5.15rem)] font-semibold leading-[1.03] tracking-[-0.036em] text-ink">
              <BlurTextReveal text="From code to container." baseDelayMs={60} staggerMs={70} />
            </h1>

            <p
              className="mx-auto mt-5 max-w-[34rem] [text-wrap:balance] text-[clamp(1.02rem,1.4vw,1.2rem)] leading-relaxed text-ink-secondary df-hero-rise"
              style={{ animationDelay: '220ms' }}
            >
              Connect your GitHub repository, build a verified container image, and deploy locally
              in real time.
            </p>

            <div
              className="mt-7 flex flex-wrap items-center justify-center gap-3 df-hero-rise"
              style={{ animationDelay: '320ms' }}
            >
              {user ? (
                <>
                  <Link
                    to="/workspace"
                    className="df-pressable inline-flex items-center justify-center rounded-token bg-accent px-5 py-2.5 text-sm font-semibold text-[var(--df-accent-ink)] shadow-[0_8px_24px_rgba(255,100,31,0.28)] hover:bg-accent-hover"
                  >
                    Open workspace
                  </Link>
                  <Link
                    to="/projects/new"
                    className="df-pressable inline-flex items-center justify-center rounded-token border border-white/[0.14] bg-[#10131A]/90 px-5 py-2.5 text-sm font-medium text-ink hover:border-white/[0.28] hover:bg-surface-muted"
                  >
                    New project
                  </Link>
                </>
              ) : (
                <>
                  <Link
                    to="/signup"
                    className="df-pressable inline-flex items-center justify-center rounded-token bg-accent px-5 py-2.5 text-sm font-semibold text-[var(--df-accent-ink)] shadow-[0_8px_24px_rgba(255,100,31,0.28)] hover:bg-accent-hover"
                  >
                    Get started
                  </Link>
                  <Link
                    to="/login"
                    className="df-pressable inline-flex items-center justify-center rounded-token border border-white/[0.14] bg-[#10131A]/90 px-5 py-2.5 text-sm font-medium text-ink hover:border-white/[0.28] hover:bg-surface-muted"
                  >
                    Sign in
                  </Link>
                </>
              )}
            </div>
          </div>

          <div className="mt-10 df-hero-rise" style={{ animationDelay: '400ms' }}>
            <HeroBuildDemo />
          </div>
        </div>
      </section>

      {/* SECTION A — Why DeployForge */}
      <section
        aria-labelledby="why-heading"
        className="mx-auto max-w-6xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection className="grid gap-10 lg:grid-cols-12">
          <div className="lg:col-span-4 space-y-3">
            <h2
              id="why-heading"
              className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
            >
              Built for predictable container delivery.
            </h2>
            <p className="text-sm leading-relaxed text-ink-secondary">
              Every prepared revision carries its own immutable commit SHA, encrypted secret
              references, build stages, verification scan, and isolated local runtime.
            </p>
          </div>

          <div className="lg:col-span-8 grid gap-4 sm:grid-cols-2">
            {WHY_ITEMS.map((item) => (
              <div
                key={item.index}
                className="df-hover-card rounded-token-lg border border-border bg-bg-secondary p-5 space-y-2"
              >
                <span className="font-mono text-xs font-semibold tabular-nums text-accent">
                  {item.index}
                </span>
                <h3 className="text-base font-semibold text-ink">{item.title}</h3>
                <p className="text-sm leading-relaxed text-ink-secondary">{item.detail}</p>
              </div>
            ))}
          </div>
        </ScrollRevealSection>
      </section>

      {/* SECTION B — Product Workspace Showcase */}
      <section
        aria-labelledby="workspace-showcase-heading"
        className="mx-auto max-w-6xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection className="space-y-6">
          <div className="max-w-2xl space-y-2">
            <h2
              id="workspace-showcase-heading"
              className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
            >
              One workspace from source selection to local runtime.
            </h2>
            <p className="text-sm text-ink-secondary">
              Inspect repository pinning, build logs, Trivy security results, and local app
              routing in a single example workspace.
            </p>
          </div>

          <WorkspaceShowcase />
        </ScrollRevealSection>
      </section>

      {/* SECTION C — How it works */}
      <section
        aria-labelledby="how-heading"
        className="mx-auto max-w-6xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection className="space-y-8">
          <div className="max-w-2xl space-y-2">
            <h2
              id="how-heading"
              className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
            >
              Five deliberate steps from branch to running app.
            </h2>
          </div>

          <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {WORKFLOW_STEPS.map((item) => (
              <li
                key={item.step}
                className="relative rounded-token-lg border border-border bg-bg-secondary p-4 space-y-2"
              >
                <span className="font-mono text-xs font-semibold tabular-nums text-accent">
                  {item.step}.
                </span>
                <h3 className="text-sm font-semibold text-ink">{item.title}</h3>
                <p className="text-xs leading-relaxed text-ink-secondary">{item.body}</p>
              </li>
            ))}
          </ol>
        </ScrollRevealSection>
      </section>

      {/* SECTION D — Asymmetric Feature Grid */}
      <section
        aria-labelledby="features-heading"
        className="mx-auto max-w-6xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection className="space-y-6">
          <div className="max-w-2xl space-y-2">
            <h2
              id="features-heading"
              className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
            >
              Designed around developer control and evidence.
            </h2>
          </div>

          <FeatureInteractiveGrid />
        </ScrollRevealSection>
      </section>

      {/* SECTION E — Supported Applications */}
      <section
        aria-labelledby="supported-heading"
        className="mx-auto max-w-6xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection className="space-y-6">
          <div className="max-w-2xl space-y-2">
            <h2
              id="supported-heading"
              className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
            >
              Controlled templates built for real web and backend workloads.
            </h2>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            {SUPPORTED_APPS.map((app) => (
              <div
                key={app.kind}
                className="rounded-token-lg border border-border bg-bg-secondary p-6 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-base font-semibold text-ink">{app.kind}</h3>
                  <span className="font-mono text-[11px] text-accent">{app.badge}</span>
                </div>
                <p className="text-sm leading-relaxed text-ink-secondary">{app.detail}</p>
              </div>
            ))}
          </div>
        </ScrollRevealSection>
      </section>

      {/* SECTION F — Interactive Build Walkthrough */}
      <section
        aria-labelledby="walkthrough-heading"
        className="mx-auto max-w-6xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection className="grid gap-8 lg:grid-cols-12 lg:items-center">
          <div className="lg:col-span-5 space-y-3">
            <h2
              id="walkthrough-heading"
              className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
            >
              Follow a Node.js deploy through local verification.
            </h2>
            <p className="text-sm leading-relaxed text-ink-secondary">
              Inspect how DeployForge validates ownership, stages clean source archives, scans for
              vulnerabilities, and routes your container behind app-gateway.
            </p>
          </div>

          <div className="lg:col-span-7 space-y-2.5">
            {WALKTHROUGH_STEPS.map((st, idx) => {
              const selected = idx === walkthroughStep;
              return (
                <button
                  key={st.label}
                  type="button"
                  onClick={() => setWalkthroughStep(idx)}
                  aria-expanded={selected}
                  className={`df-pressable w-full rounded-token-lg border p-4 text-left transition-colors duration-150 cursor-pointer ${
                    selected
                      ? 'border-[var(--df-accent-border)] bg-surface'
                      : 'border-border bg-bg-secondary hover:border-border-strong'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-accent">
                      {st.label}
                    </span>
                    <span className="font-mono text-xs text-ink-muted">
                      {selected ? 'Active' : 'Inspect'}
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm text-ink-secondary">{st.detail}</p>
                </button>
              );
            })}
          </div>
        </ScrollRevealSection>
      </section>

      {/* SECTION G — FAQ */}
      <section
        aria-labelledby="faq-heading"
        className="mx-auto max-w-4xl border-t border-border px-4 py-16 sm:px-6 sm:py-20"
      >
        <ScrollRevealSection>
          <h2
            id="faq-heading"
            className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
          >
            Frequently asked questions
          </h2>

          <dl className="mt-6 divide-y divide-border rounded-token-lg border border-border bg-bg-secondary">
            {FAQ_ITEMS.map((item, idx) => {
              const expanded = openFaq === idx;
              return (
                <div key={item.q}>
                  <dt>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setOpenFaq(expanded ? null : idx)}
                      className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-sm font-medium text-ink hover:bg-surface/80 transition-colors cursor-pointer"
                    >
                      <span>{item.q}</span>
                      <span
                        aria-hidden="true"
                        className={`df-transform-200 shrink-0 font-mono text-sm text-accent ${
                          expanded ? 'rotate-45' : ''
                        }`}
                      >
                        +
                      </span>
                    </button>
                  </dt>
                  <dd data-open={expanded ? 'true' : 'false'} className="df-accordion-panel">
                    <div className="df-accordion-inner">
                      <p className="px-5 pb-4 text-sm leading-relaxed text-ink-secondary">
                        {item.a}
                      </p>
                    </div>
                  </dd>
                </div>
              );
            })}
          </dl>
        </ScrollRevealSection>
      </section>

      {/* SECTION H — Cinematic Final Call to Action */}
      <section className="mx-auto max-w-6xl px-4 pb-16 sm:px-6 sm:pb-24">
        <ScrollRevealSection>
          <div className="relative isolate overflow-hidden rounded-token-lg border border-white/[0.12] bg-[#0A0C11] px-6 py-14 text-center sm:px-12 sm:py-16">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 -z-20 df-hero-planes opacity-90"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 -z-10 opacity-75"
            >
              <ParticleField density={28} />
            </div>

            <div className="mx-auto max-w-xl space-y-4">
              <ArchMark className="mx-auto h-10 w-10" />
              <h2 className="text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
                Ready to build and deploy locally?
              </h2>
              <p className="text-sm leading-relaxed text-ink-secondary">
                Connect your repository, verify the exact commit revision, and follow every build
                and runtime step live.
              </p>

              <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                {user ? (
                  <>
                    <Link
                      to="/workspace"
                      className="df-pressable inline-flex items-center justify-center rounded-token bg-accent px-5 py-2.5 text-sm font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                    >
                      Open workspace
                    </Link>
                    <Link
                      to="/projects/new"
                      className="df-pressable inline-flex items-center justify-center rounded-token border border-white/[0.14] bg-surface px-5 py-2.5 text-sm font-medium text-ink hover:border-white/[0.28]"
                    >
                      New project
                    </Link>
                  </>
                ) : (
                  <>
                    <Link
                      to="/signup"
                      className="df-pressable inline-flex items-center justify-center rounded-token bg-accent px-5 py-2.5 text-sm font-semibold text-[var(--df-accent-ink)] hover:bg-accent-hover"
                    >
                      Get started
                    </Link>
                    <Link
                      to="/login"
                      className="df-pressable inline-flex items-center justify-center rounded-token border border-white/[0.14] bg-surface px-5 py-2.5 text-sm font-medium text-ink hover:border-white/[0.28]"
                    >
                      Sign in
                    </Link>
                  </>
                )}
              </div>
            </div>
          </div>
        </ScrollRevealSection>
      </section>

      {/* SECTION I — Minimal Valid-Link Footer */}
      <footer className="border-t border-border bg-[#06070A] py-7">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 text-xs text-ink-muted sm:px-6">
          <span className="inline-flex items-center gap-2 font-semibold text-ink-secondary">
            <ArchMark className="h-4 w-4" />
            <span>{APP_NAME}</span>
          </span>

          <nav aria-label="Footer links" className="flex flex-wrap items-center gap-5">
            <Link to="/signup" className="hover:text-ink transition-colors">
              Get started
            </Link>
            <Link to="/login" className="hover:text-ink transition-colors">
              Sign in
            </Link>
            <Link to="/workspace" className="hover:text-ink transition-colors">
              Workspace
            </Link>
            <a href="/api/v1/docs" className="hover:text-ink transition-colors">
              API docs
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
