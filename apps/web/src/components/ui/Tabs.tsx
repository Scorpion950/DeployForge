import { useLayoutEffect, useRef, useState } from 'react';

export interface TabOption<T extends string> {
  id: T;
  label: string;
}

interface TabBarProps<T extends string> {
  tabs: ReadonlyArray<TabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  idPrefix?: string;
  panelIdPrefix?: string;
  className?: string;
}

export function TabBar<T extends string>({
  tabs,
  value,
  onChange,
  ariaLabel,
  idPrefix = 'tab',
  panelIdPrefix = 'tabpanel',
  className = '',
}: TabBarProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const btn = buttonRefs.current[value];
      const list = listRef.current;
      if (!btn || !list || btn.offsetWidth === 0) {
        setIndicator(null);
        return;
      }
      setIndicator({
        left: btn.offsetLeft,
        width: btn.offsetWidth,
      });
    };

    measure();
    if (typeof window.ResizeObserver === 'function' && listRef.current) {
      const observer = new window.ResizeObserver(measure);
      observer.observe(listRef.current);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [value, tabs]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const idx = tabs.findIndex((t) => t.id === value);
    if (idx < 0) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = tabs.length - 1;

    if (nextIdx >= 0) {
      event.preventDefault();
      const nextTab = tabs[nextIdx];
      onChange(nextTab.id);
      buttonRefs.current[nextTab.id]?.focus();
    }
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={`relative flex flex-wrap items-center gap-x-1 gap-y-1 ${className}`}
    >
      {tabs.map((tab) => {
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              buttonRefs.current[tab.id] = el;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-${tab.id}`}
            aria-selected={active}
            aria-controls={`${panelIdPrefix}-${tab.id}`}
            onClick={() => onChange(tab.id)}
            className={`relative shrink-0 whitespace-nowrap rounded-t-token px-3.5 py-2.5 text-sm font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              active ? 'text-ink' : 'text-ink-muted hover:text-ink-secondary'
            }`}
          >
            {tab.label}
            {!indicator && active ? (
              <span
                aria-hidden="true"
                className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent"
              />
            ) : null}
          </button>
        );
      })}
      {indicator ? (
        <span
          aria-hidden="true"
          style={{
            width: '1px',
            transform: `translate3d(${indicator.left + 8}px, 0, 0) scaleX(${Math.max(1, indicator.width - 16)})`,
            transformOrigin: 'left center',
          }}
          className="df-tab-indicator pointer-events-none absolute bottom-0 left-0 h-0.5 bg-accent"
        />
      ) : null}
    </div>
  );
}

interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<TabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: SegmentedControlProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const btn = btnRefs.current[value];
      if (!btn || btn.offsetWidth === 0) {
        setPill(null);
        return;
      }
      setPill({ left: btn.offsetLeft, width: btn.offsetWidth });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [value, options]);

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      className="relative inline-flex items-center rounded-token border border-border bg-bg-secondary p-1"
    >
      {pill ? (
        <span
          aria-hidden="true"
          style={{
            width: '1px',
            transform: `translate3d(${pill.left}px, 0, 0) scaleX(${pill.width})`,
            transformOrigin: 'left center',
          }}
          className="df-tab-indicator pointer-events-none absolute inset-y-1 left-0 rounded-[calc(var(--df-radius-md)-2px)] bg-surface-elevated shadow-sm"
        />
      ) : null}
      {options.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              btnRefs.current[item.id] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={`relative z-10 rounded-[calc(var(--df-radius-md)-2px)] px-3 py-1.5 text-xs font-semibold transition-colors duration-150 cursor-pointer ${
              active
                ? !pill
                  ? 'bg-surface-elevated text-ink shadow-sm'
                  : 'text-ink'
                : 'text-ink-muted hover:text-ink'
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
