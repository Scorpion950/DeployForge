import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { usePresence } from './useDismissible';

export type MenuPlacement = 'bottom-end' | 'bottom-start' | 'top-start' | 'top-end';

export interface DropdownMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  tone?: 'default' | 'danger';
  disabled?: boolean;
  onSelect: () => void;
}

interface DropdownMenuProps {
  trigger: (props: {
    ref: React.RefObject<HTMLButtonElement | null>;
    open: boolean;
    onClick: () => void;
    'aria-expanded': boolean;
    'aria-haspopup': 'menu';
    'aria-controls': string;
  }) => ReactNode;
  items: DropdownMenuItem[];
  header?: ReactNode;
  placement?: MenuPlacement;
  minWidthPx?: number;
  label: string;
}

export function DropdownMenu({
  trigger,
  items,
  header,
  placement = 'bottom-end',
  minWidthPx = 200,
  label,
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false);
  const { mounted, state } = usePresence(open, 165);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    origin: string;
    vertical: 'top' | 'bottom';
  }>({
    top: 0,
    left: 0,
    origin: 'top right',
    vertical: 'bottom',
  });

  useLayoutEffect(() => {
    if (!mounted || !triggerRef.current) return;

    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const menuWidth = Math.max(minWidthPx, menuRef.current?.offsetWidth ?? minWidthPx);
      const menuHeight = menuRef.current?.offsetHeight ?? 180;
      const gap = 6;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      const preferTop = placement.startsWith('top');
      const preferEnd = placement.endsWith('end');

      const fitsBelow = rect.bottom + gap + menuHeight <= vh - 8;
      const fitsAbove = rect.top - gap - menuHeight >= 8;
      const openAbove = preferTop ? fitsAbove || !fitsBelow : !fitsBelow && fitsAbove;

      const top = openAbove
        ? Math.max(8, rect.top - gap - menuHeight)
        : Math.min(vh - menuHeight - 8, rect.bottom + gap);

      let left = preferEnd ? rect.right - menuWidth : rect.left;
      left = Math.max(8, Math.min(vw - menuWidth - 8, left));

      const originX = preferEnd ? 'right' : 'left';
      const originY = openAbove ? 'bottom' : 'top';

      setCoords({
        top,
        left,
        origin: `${originY} ${originX}`,
        vertical: openAbove ? 'top' : 'bottom',
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [mounted, placement, minWidthPx, items.length]);

  useEffect(() => {
    if (!open) return;

    const focusTimer = window.requestAnimationFrame(() => {
      const firstEnabled = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      );
      firstEnabled?.focus();
    });

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        menuRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }

      if (!menuRef.current) return;
      const menuItems = Array.from(
        menuRef.current.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not([disabled])',
        ),
      );
      if (menuItems.length === 0) return;

      const currentIdx = menuItems.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        menuItems[(currentIdx + 1) % menuItems.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        menuItems[(currentIdx - 1 + menuItems.length) % menuItems.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        menuItems[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        menuItems[menuItems.length - 1]?.focus();
      }
    };

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const menuEl = mounted ? (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label={label}
      data-state={state}
      data-placement={coords.vertical}
      style={{
        position: 'fixed',
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        minWidth: `${minWidthPx}px`,
        transformOrigin: coords.origin,
      }}
      className={`df-popover-surface z-50 rounded-token-lg border border-border-strong bg-surface p-1.5 shadow-[0_18px_48px_rgba(0,0,0,0.72)] ${
        state === 'closed' ? 'pointer-events-none' : ''
      }`}
    >
      {header ? (
        <div className="mb-1 border-b border-border px-2.5 py-2">{header}</div>
      ) : null}
      <div className="space-y-0.5">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              setOpen(false);
              item.onSelect();
            }}
            className={`df-pressable flex w-full items-center gap-2.5 rounded-token px-2.5 py-2 text-left text-xs font-medium cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:bg-surface-elevated ${
              item.tone === 'danger'
                ? 'text-danger hover:bg-[var(--df-danger-soft)]'
                : 'text-ink-secondary hover:bg-surface-muted hover:text-ink'
            }`}
          >
            {item.icon}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  ) : null;

  return (
    <>
      {trigger({
        ref: triggerRef,
        open,
        onClick: () => setOpen((prev) => !prev),
        'aria-expanded': open,
        'aria-haspopup': 'menu',
        'aria-controls': menuId,
      })}
      {menuEl && typeof document !== 'undefined'
        ? createPortal(menuEl, document.body)
        : menuEl}
    </>
  );
}
