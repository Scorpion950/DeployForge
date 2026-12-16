import { useState } from 'react';

export function CopyShaButton({ sha }: { sha: string }) {
  const [copied, setCopied] = useState(false);
  const shortSha = sha.slice(0, 7);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(sha);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard permissions are blocked in headless context
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <code
        title={sha}
        className="rounded-[var(--df-radius-sm)] border border-border bg-surface-muted px-2 py-0.5 font-mono text-xs tabular-nums text-ink"
      >
        {shortSha}
      </code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy full commit SHA ${sha}`}
        className="inline-flex min-w-[5.25rem] items-center justify-center rounded-[var(--df-radius-sm)] border border-border bg-surface px-2 py-0.5 text-xs font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink transition-colors cursor-pointer"
      >
        {copied ? 'Copied' : 'Copy SHA'}
      </button>
    </span>
  );
}
