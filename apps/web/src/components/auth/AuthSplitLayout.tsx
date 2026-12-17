import type { ReactNode } from 'react';
import { ArchMark } from '../ArchMark';

type AuthSplitLayoutProps = {
  eyebrow: string;
  headline: string;
  summary: string;
  children: ReactNode;
};

export function AuthSplitLayout({ eyebrow, headline, summary, children }: AuthSplitLayoutProps) {
  return (
    <div className="relative min-h-[calc(100dvh-3.5rem)] bg-bg">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        <div
          className="absolute -left-24 top-0 h-[420px] w-[520px] opacity-60"
          style={{
            background:
              'radial-gradient(ellipse at 30% 25%, rgba(66,133,255,0.12), transparent 65%)',
          }}
        />
        <div
          className="absolute right-0 bottom-0 h-[360px] w-[420px] opacity-40"
          style={{
            background:
              'radial-gradient(ellipse at 70% 80%, rgba(255,100,31,0.08), transparent 68%)',
          }}
        />
      </div>

      <div className="relative mx-auto grid min-h-[calc(100dvh-3.5rem)] max-w-6xl grid-cols-1 items-center gap-8 px-4 py-8 sm:px-6 lg:grid-cols-12 lg:gap-12 lg:py-12">
        {/* Left architectural showcase (desktop only, mobile keeps focus directly on form) */}
        <aside className="hidden lg:col-span-6 lg:flex lg:flex-col lg:justify-between lg:rounded-token-lg lg:border lg:border-border lg:bg-[#090B10] lg:p-10 lg:min-h-[520px] relative overflow-hidden">
          <div aria-hidden="true" className="df-perspective-grid absolute inset-0 opacity-45" />

          <div className="relative flex items-center gap-3">
            <span className="inline-flex h-10 w-10 items-center justify-center rounded-token-lg border border-border-strong bg-surface-elevated">
              <ArchMark className="h-6 w-6" />
            </span>
            <span className="text-xs font-medium text-ink-muted">
              {eyebrow}
            </span>
          </div>

          <div className="relative my-auto py-8 space-y-5">
            <ArchMark className="h-16 w-16" />

            <h2 className="text-3xl font-semibold tracking-tight text-ink leading-[1.15]">
              {headline}
            </h2>
            <p className="max-w-md text-sm leading-relaxed text-ink-secondary">
              {summary}
            </p>
          </div>

          <dl className="relative grid grid-cols-2 gap-4 border-t border-border pt-6 text-xs">
            <div>
              <dt className="text-ink-muted">Revision integrity</dt>
              <dd className="mt-1 font-mono text-ink-secondary">Immutable full SHA</dd>
            </div>
            <div>
              <dt className="text-ink-muted">Delivery pipeline</dt>
              <dd className="mt-1 font-mono text-ink-secondary">Trivy scan &amp; local runtime</dd>
            </div>
          </dl>
        </aside>

        {/* Right authentication form */}
        <div className="lg:col-span-6 flex w-full justify-center">
          <div className="w-full max-w-[430px]">{children}</div>
        </div>
      </div>
    </div>
  );
}
