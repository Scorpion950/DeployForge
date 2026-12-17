import { useEffect, useMemo, useRef, useState } from 'react';
import type { RuntimeLogEntryDto } from '@deployforge/contracts';
import { formatTimeOnly } from '../../lib/format';
import { CheckIcon, CopyIcon, SearchIcon } from '../ui/Icons';
import { Button } from '../ui/Primitives';

interface RuntimeLogViewerProps {
  logs: RuntimeLogEntryDto[];
  isRunning: boolean;
}

export function RuntimeLogViewer({ logs, isRunning }: RuntimeLogViewerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [streamFilter, setStreamFilter] = useState<'ALL' | 'stdout' | 'stderr'>('ALL');
  const [autoScroll, setAutoScroll] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [copied, setCopied] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return logs.filter((entry) => {
      if (streamFilter !== 'ALL' && entry.stream !== streamFilter) {
        return false;
      }
      if (q && !entry.message.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [logs, searchQuery, streamFilter]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !autoScroll) return;
    el.scrollTop = el.scrollHeight;
  }, [filteredLogs.length, autoScroll]);

  function handleScroll() {
    const el = viewportRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distance > 48 && autoScroll) setAutoScroll(false);
    else if (distance <= 12 && !autoScroll) setAutoScroll(true);
  }

  async function handleCopy() {
    if (filteredLogs.length === 0) return;
    const text = filteredLogs
      .map(
        (l) =>
          `${l.lineNumber.toString().padStart(4, ' ')}  ${formatTimeOnly(l.loggedAt)}  [${l.stream.toUpperCase()}]  ${l.message}`,
      )
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore if clipboard blocked
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[11rem] flex-1 sm:max-w-xs">
            <label className="sr-only" htmlFor="runtime-log-search">
              Search application runtime logs
            </label>
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
            <input
              id="runtime-log-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search runtime logs..."
              className="block h-8 w-full rounded-token border border-border bg-surface pl-8 pr-2.5 text-xs text-ink placeholder:text-ink-muted hover:border-border-strong"
            />
          </div>

          <label className="sr-only" htmlFor="runtime-log-stream-filter">
            Filter runtime logs by stream
          </label>
          <select
            id="runtime-log-stream-filter"
            value={streamFilter}
            onChange={(e) =>
              setStreamFilter(e.target.value as 'ALL' | 'stdout' | 'stderr')
            }
            className="h-8 rounded-token border border-border bg-surface px-2.5 text-xs font-medium text-ink hover:border-border-strong"
          >
            <option value="ALL">stdout &amp; stderr</option>
            <option value="stdout">stdout only</option>
            <option value="stderr">stderr only</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="secondary"
            className="h-8 px-2.5 py-0 text-xs"
            aria-pressed={wrapLines}
            onClick={() => setWrapLines((p) => !p)}
          >
            {wrapLines ? 'No wrap' : 'Wrap lines'}
          </Button>
          <Button
            variant="secondary"
            className="h-8 px-2.5 py-0 text-xs"
            aria-pressed={autoScroll}
            onClick={() => setAutoScroll((p) => !p)}
          >
            {autoScroll ? 'Pause follow' : 'Follow latest'}
          </Button>
          <Button
            variant="secondary"
            className="h-8 min-w-[6.25rem] px-2.5 py-0 text-xs"
            onClick={() => void handleCopy()}
            disabled={filteredLogs.length === 0}
          >
            {copied ? (
              <>
                <CheckIcon className="h-3.5 w-3.5 text-success" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <CopyIcon className="h-3.5 w-3.5 text-ink-muted" />
                <span>Copy logs</span>
              </>
            )}
          </Button>
          <Button
            variant="secondary"
            className="h-8 px-2.5 py-0 text-xs"
            onClick={() => setExpandedHeight((p) => !p)}
            aria-expanded={expandedHeight}
          >
            {expandedHeight ? 'Compact' : 'Expand'}
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-token-lg border border-border-strong bg-[#07090e] text-[#E6EDF3]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[#0b0e15] px-3.5 py-2 text-xs text-ink-muted">
          <span className="font-mono tabular-nums">
            {filteredLogs.length} of {logs.length} runtime lines
            {isRunning ? ' · streaming container stdout/stderr' : ''}
          </span>
          {!autoScroll && filteredLogs.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setAutoScroll(true);
                if (viewportRef.current) {
                  viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
                }
              }}
              className="font-medium text-accent hover:underline cursor-pointer"
            >
              Jump to latest ↓
            </button>
          ) : null}
        </div>

        <div
          ref={viewportRef}
          onScroll={handleScroll}
          className={`${
            expandedHeight ? 'max-h-[70vh]' : 'max-h-[24rem]'
          } overflow-y-auto overflow-x-auto p-3 font-mono text-xs leading-5`}
          role="log"
          aria-live={isRunning ? 'polite' : 'off'}
          aria-label="Live application runtime container logs"
        >
          {filteredLogs.length === 0 ? (
            <p className="py-8 text-center text-ink-muted">
              {logs.length === 0
                ? isRunning
                  ? 'No application container output yet. Requests to the local URL will appear here.'
                  : 'No runtime container logs recorded yet.'
                : 'No runtime log lines match the active filter.'}
            </p>
          ) : (
            <div className="space-y-0.5">
              {filteredLogs.map((entry) => (
                <div
                  key={entry.seq}
                  className={`flex items-start gap-2.5 px-1.5 py-0.5 rounded-[3px] ${
                    wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                  } hover:bg-white/[0.04]`}
                >
                  <span className="w-10 shrink-0 select-none text-right text-slate-500 tabular-nums">
                    {entry.lineNumber}
                  </span>
                  <span className="shrink-0 select-none text-slate-500 tabular-nums">
                    {formatTimeOnly(entry.loggedAt)}
                  </span>
                  <span
                    className={`w-14 shrink-0 font-semibold uppercase ${
                      entry.stream === 'stderr' ? 'text-amber-300' : 'text-sky-300'
                    }`}
                  >
                    {entry.stream}
                  </span>
                  <span
                    className={`min-w-0 flex-1 ${
                      entry.stream === 'stderr' ? 'text-amber-100' : 'text-slate-200'
                    }`}
                  >
                    {entry.message}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
