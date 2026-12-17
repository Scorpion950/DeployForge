import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon } from './Icons';
import {
  acquireScrollLock,
  getFocusableElements,
  trapFocusInContainer,
  usePresence,
} from './useDismissible';

interface DialogProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  closeDisabled?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  maxWidthClassName?: string;
  headerRight?: ReactNode;
  children: ReactNode;
}

export function Dialog({
  open,
  title,
  description,
  onClose,
  closeDisabled = false,
  initialFocusRef,
  maxWidthClassName = 'max-w-md',
  headerRight,
  children,
}: DialogProps) {
  const { mounted, state } = usePresence(open, 210);
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }

    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const releaseScroll = acquireScrollLock();

    const appRoot = document.getElementById('df-app-root') as (HTMLElement & { inert?: boolean }) | null;
    if (appRoot) {
      appRoot.inert = true;
    }

    const focusTimer = window.requestAnimationFrame(() => {
      if (initialFocusRef?.current) {
        initialFocusRef.current.focus();
      } else {
        const focusable = getFocusableElements(panelRef.current);
        (focusable[0] ?? panelRef.current)?.focus();
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !closeDisabled) {
        event.preventDefault();
        onClose();
        return;
      }
      trapFocusInContainer(event, panelRef.current);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      releaseScroll();
      if (appRoot) {
        appRoot.inert = false;
      }
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus();
      }
    };
  }, [open, closeDisabled, initialFocusRef, onClose]);

  if (!mounted) {
    return null;
  }

  const content = (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${
        state === 'closed' ? 'pointer-events-none' : ''
      }`}
    >
      <div
        aria-hidden="true"
        data-state={state}
        onClick={() => {
          if (!closeDisabled) onClose();
        }}
        className="df-dialog-backdrop fixed inset-0 bg-black/75"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        data-state={state}
        className={`df-dialog-surface relative z-10 w-full ${maxWidthClassName} max-h-[90dvh] overflow-y-auto rounded-token-lg border border-border-strong bg-surface p-6 shadow-[0_24px_64px_rgba(0,0,0,0.75)] focus:outline-none`}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <h2 id={titleId} className="text-lg font-semibold tracking-tight text-ink">
              {title}
            </h2>
            {description ? (
              <p id={descId} className="text-sm text-ink-secondary">
                {description}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerRight}
            <button
              type="button"
              aria-label="Close dialog"
              disabled={closeDisabled}
              onClick={onClose}
              className="df-pressable inline-flex h-8 w-8 items-center justify-center rounded-token border border-transparent text-ink-muted hover:bg-surface-muted hover:text-ink cursor-pointer disabled:opacity-50"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="mt-4">{children}</div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }
  return content;
}
