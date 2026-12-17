import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILD_STAGE_LABELS,
  BUILD_STAGE_NAME_VALUES,
  type BuildLogEntryDto,
  type BuildLogLevel,
  type BuildStageDto,
  type BuildStageName,
} from '@deployforge/contracts';
import { formatTimeOnly } from '../../lib/format';
import { CheckIcon, CopyIcon, SearchIcon } from '../ui/Icons';
import { Button } from '../ui/Primitives';

interface BuildLogViewerProps {
  logs: BuildLogEntryDto[];
  stages: BuildStageDto[];
  isActive: boolean;
}

const LEVEL_COLOR: Record<BuildLogLevel, string> = {
  DEBUG: 'text-slate-400',
  INFO: 'text-slate-200',
  WARN: 'text-amber-300',
  ERROR: 'text-red-300',
};

const LEVEL_TAG: Record<BuildLogLevel, string> = {
  DEBUG: 'text-slate-400',
  INFO: 'text-sky-300',
  WARN: 'text-amber-300',
  ERROR: 'text-red-400',
};

export function BuildLogViewer({ logs, stages, isActive }: BuildLogViewerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [stageFilter, setStageFilter] = useState<string>('ALL');
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'WARN_ERROR' | 'ERROR'>('ALL');
  const [groupByStage, setGroupByStage] = useState(false);
  const [collapsedStages, setCollapsedStages] = useState<Record<string, boolean>>({});
  const [autoScroll, setAutoScroll] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [copied, setCopied] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return logs.filter((entry) => {
      if (stageFilter !== 'ALL' && (entry.stage ?? 'GENERAL') !== stageFilter) {
        return false;
      }
      if (levelFilter === 'ERROR' && entry.level !== 'ERROR') {
        return false;
      }
      if (
        levelFilter === 'WARN_ERROR' &&
        entry.level !== 'ERROR' &&
        entry.level !== 'WARN'
      ) {
        return false;
      }
      if (q && !entry.message.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [logs, searchQuery, stageFilter, levelFilter]);

  const stageStatusByName = useMemo(() => {
    const map = new Map<string, BuildStageDto>();
    for (const s of stages) {
      map.set(s.stage, s);
    }
    return map;
  }, [stages]);

  const groupedLogs = useMemo(() => {
    const groups: Array<{
      key: string;
      label: string;
      stageStatus?: string;
      entries: BuildLogEntryDto[];
    }> = [];
    const byKey = new Map<string, BuildLogEntryDto[]>();
    for (const entry of filteredLogs) {
      const key = entry.stage ?? 'GENERAL';
      const list = byKey.get(key) ?? [];
      list.push(entry);
      byKey.set(key, list);
    }
    for (const [key, entries] of byKey.entries()) {
      const stageMeta = stageStatusByName.get(key);
      const label =
        key === 'GENERAL'
          ? 'General build output'
          : BUILD_STAGE_LABELS[key as BuildStageName] ?? key;
      groups.push({
        key,
        label,
        stageStatus: stageMeta?.status,
        entries,
      });
    }
    return groups;
  }, [filteredLogs, stageStatusByName]);

  useEffect(() => {
    if (!autoScroll || !viewportRef.current) {
      return;
    }
    viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
  }, [filteredLogs.length, autoScroll]);

  function handleScroll() {
    const el = viewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 48 && autoScroll) {
      setAutoScroll(false);
    }
  }

  function jumpToLatest() {
    setAutoScroll(true);
    if (viewportRef.current) {
      viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
    }
  }

  async function handleCopyLogs() {
    const text = filteredLogs
      .map(
        (entry) =>
          `[${formatTimeOnly(entry.createdAt)}] [${entry.level}] ${entry.stage ? `[${entry.stage}] ` : ''}${entry.message}`,
      )
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in non-interactive context
    }
  }

  function toggleStageCollapse(stageKey: string) {
    setCollapsedStages((prev) => ({ ...prev, [stageKey]: !prev[stageKey] }));
  }

  const lineWrapClass = wrapLines
    ? 'whitespace-pre-wrap break-words'
    : 'whitespace-pre';

  const renderLogRow = (entry: BuildLogEntryDto) => (
    <div
      key={entry.seq}
      className={`flex items-start gap-2.5 px-1.5 py-0.5 rounded-[3px] ${lineWrapClass} hover:bg-white/[0.04]`}
    >
      <span className="w-10 shrink-0 select-none text-right text-slate-500 tabular-nums">
        {entry.lineNumber}
      </span>
      <span className="shrink-0 select-none text-slate-500 tabular-nums">
        {formatTimeOnly(entry.createdAt)}
      </span>
      <span className={`w-12 shrink-0 font-semibold ${LEVEL_TAG[entry.level]}`}>
        {entry.level}
      </span>
      <span className={`min-w-0 flex-1 ${LEVEL_COLOR[entry.level]}`}>
        {entry.message}
      </span>
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[11rem] flex-1 sm:max-w-xs">
            <label className="sr-only" htmlFor="build-log-search">
              Search build logs
            </label>
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
            <input
              id="build-log-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search logs..."
              className="block h-8 w-full rounded-token border border-border bg-surface pl-8 pr-2.5 text-xs text-ink placeholder:text-ink-muted hover:border-border-strong"
            />
          </div>

          <label className="sr-only" htmlFor="build-log-stage-filter">
            Filter logs by stage
          </label>
          <select
            id="build-log-stage-filter"
            value={stageFilter}
            onChange={(e) => setStageFilter(e.target.value)}
            className="h-8 rounded-token border border-border bg-surface px-2.5 text-xs font-medium text-ink hover:border-border-strong"
          >
            <option value="ALL">All stages</option>
            {BUILD_STAGE_NAME_VALUES.map((st) => (
              <option key={st} value={st}>
                {BUILD_STAGE_LABELS[st]}
              </option>
            ))}
          </select>

          <label className="sr-only" htmlFor="build-log-level-filter">
            Filter logs by severity
          </label>
          <select
            id="build-log-level-filter"
            value={levelFilter}
            onChange={(e) =>
              setLevelFilter(e.target.value as 'ALL' | 'WARN_ERROR' | 'ERROR')
            }
            className="h-8 rounded-token border border-border bg-surface px-2.5 text-xs font-medium text-ink hover:border-border-strong"
          >
            <option value="ALL">All levels</option>
            <option value="WARN_ERROR">Warnings &amp; errors</option>
            <option value="ERROR">Errors only</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="secondary"
            className="h-8 px-2.5 py-0 text-xs"
            aria-pressed={groupByStage}
            onClick={() => setGroupByStage((prev) => !prev)}
          >
            {groupByStage ? 'Flat stream' : 'Group by stage'}
          </Button>
          <Button
            variant="secondary"
            className="h-8 px-2.5 py-0 text-xs"
            aria-pressed={wrapLines}
            onClick={() => setWrapLines((prev) => !prev)}
          >
            {wrapLines ? 'No wrap' : 'Wrap lines'}
          </Button>
          <Button
            variant="secondary"
            className="h-8 px-2.5 py-0 text-xs"
            aria-pressed={autoScroll}
            onClick={() => setAutoScroll((prev) => !prev)}
          >
            {autoScroll ? 'Pause follow' : 'Follow latest'}
          </Button>
          <Button
            variant="secondary"
            className="h-8 min-w-[6.25rem] px-2.5 py-0 text-xs"
            onClick={() => void handleCopyLogs()}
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
            onClick={() => setExpandedHeight((prev) => !prev)}
            aria-expanded={expandedHeight}
          >
            {expandedHeight ? 'Compact' : 'Expand'}
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-token-lg border border-border-strong bg-[#07090e] text-[#E6EDF3]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[#0b0e15] px-3.5 py-2 text-xs text-ink-muted">
          <span className="font-mono tabular-nums">
            {filteredLogs.length} of {logs.length} log lines
            {isActive ? ' · live stream' : ''}
          </span>
          {!autoScroll && filteredLogs.length > 0 ? (
            <button
              type="button"
              onClick={jumpToLatest}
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
            expandedHeight ? 'max-h-[70vh]' : 'max-h-[28rem]'
          } overflow-y-auto overflow-x-auto p-3 font-mono text-xs leading-5`}
          role="log"
          aria-live={isActive ? 'polite' : 'off'}
          aria-label="Application build logs"
        >
          {filteredLogs.length === 0 ? (
            <p className="py-8 text-center text-ink-muted">
              {logs.length === 0
                ? isActive
                  ? 'Waiting for build output...'
                  : 'No build logs were recorded for this run.'
                : 'No log lines match the active search or filter.'}
            </p>
          ) : groupByStage ? (
            <div className="space-y-2.5">
              {groupedLogs.map((group) => {
                const isFailed =
                  group.stageStatus === 'FAILED' || group.stageStatus === 'TIMED_OUT';
                const isCollapsed = collapsedStages[group.key] ?? false;

                return (
                  <div
                    key={group.key}
                    className={`rounded-token border ${
                      isFailed
                        ? 'border-[var(--df-danger-border)] bg-[var(--df-danger-soft)]'
                        : 'border-border bg-bg-secondary/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleStageCollapse(group.key)}
                      aria-expanded={!isCollapsed}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold text-ink hover:bg-surface-muted/50 cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <span className="w-3 text-center font-mono text-ink-muted">
                          {isCollapsed ? '+' : '−'}
                        </span>
                        <span>{group.label}</span>
                        {group.stageStatus ? (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] ${
                              isFailed
                                ? 'bg-red-950/80 text-danger'
                                : 'bg-surface-elevated text-ink-secondary'
                            }`}
                          >
                            {group.stageStatus}
                          </span>
                        ) : null}
                      </span>
                      <span className="tabular-nums text-ink-muted">
                        {group.entries.length} lines
                      </span>
                    </button>

                    {!isCollapsed ? (
                      <div className="divide-y divide-white/[0.03] border-t border-border px-2 py-1.5">
                        {group.entries.map(renderLogRow)}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-0.5">{filteredLogs.map(renderLogRow)}</div>
          )}
        </div>
      </div>
    </div>
  );
}
