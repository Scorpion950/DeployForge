import { useState } from 'react';
import { CheckIcon, CopyIcon } from '../ui/Icons';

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
    <span className="inline-flex items-center gap-1.5">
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
        className="df-pressable inline-flex w-[5.5rem] items-center justify-center gap-1 rounded-[var(--df-radius-sm)] border border-border bg-surface px-2 py-0.5 text-xs font-medium text-ink-secondary hover:border-border-strong hover:bg-surface-muted hover:text-ink cursor-pointer"
      >
        {copied ? (
          <>
            <CheckIcon className="h-3 w-3 text-success" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <CopyIcon className="h-3 w-3 text-ink-muted" />
            <span>Copy SHA</span>
          </>
        )}
      </button>
    </span>
  );
}
