import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type React from 'react';
import { createPortal } from 'react-dom';
import { usePresence } from './useDismissible';

let lastTooltipClosedAt = 0;

interface TooltipProps {
  label: string;
  enabled?: boolean;
  side?: 'right' | 'top' | 'bottom';
  children: ReactElement<Record<string, unknown>>;
}

export function Tooltip({
  label,
  enabled = true,
  side = 'right',
  children,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [instant, setInstant] = useState(false);
  const { mounted, state } = usePresence(open && enabled, 125);
  const tooltipId = useId();
  const anchorRef = useRef<HTMLElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; origin: string }>({
    top: 0,
    left: 0,
    origin: 'left center',
  });

  useEffect(() => {
    if (!enabled) {
      setOpen(false);
    }
  }, [enabled]);

  useEffect(() => {
    return () => {
      if (openTimerRef.current) {
        window.clearTimeout(openTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!mounted || !anchorRef.current) return;
    const rect = anchorRef.current.getBoundingClientRect();
    const gap = 8;
    if (side === 'right') {
      setCoords({
        top: rect.top + rect.height / 2,
        left: rect.right + gap,
        origin: 'left center',
      });
    } else if (side === 'top') {
      setCoords({
        top: rect.top - gap,
        left: rect.left + rect.width / 2,
        origin: 'bottom center',
      });
    } else {
      setCoords({
        top: rect.bottom + gap,
        left: rect.left + rect.width / 2,
        origin: 'top center',
      });
    }
  }, [mounted, side]);

  if (!enabled || !isValidElement(children)) {
    return children;
  }

  function handleShow(fromFocus: boolean) {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    const recentlyOpen = Date.now() - lastTooltipClosedAt < 350;
    setInstant(recentlyOpen);
    if (fromFocus || recentlyOpen) {
      setOpen(true);
      return;
    }
    openTimerRef.current = window.setTimeout(() => {
      setOpen(true);
    }, 180);
  }

  function handleHide() {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (open) {
      lastTooltipClosedAt = Date.now();
    }
    setOpen(false);
  }

  const existingProps = children.props as {
    ref?: React.Ref<HTMLElement>;
    onMouseEnter?: (e: unknown) => void;
    onMouseLeave?: (e: unknown) => void;
    onFocus?: (e: unknown) => void;
    onBlur?: (e: unknown) => void;
  };

  const wrappedChild = cloneElement(children, {
    ref: (node: HTMLElement | null) => {
      anchorRef.current = node;
      const childRef = existingProps.ref;
      if (typeof childRef === 'function') {
        childRef(node);
      } else if (childRef && typeof childRef === 'object' && 'current' in childRef) {
        (childRef as React.MutableRefObject<HTMLElement | null>).current = node;
      }
    },
    'aria-describedby': open ? tooltipId : undefined,
    onMouseEnter: (e: unknown) => {
      existingProps.onMouseEnter?.(e);
      handleShow(false);
    },
    onMouseLeave: (e: unknown) => {
      existingProps.onMouseLeave?.(e);
      handleHide();
    },
    onFocus: (e: unknown) => {
      existingProps.onFocus?.(e);
      handleShow(true);
    },
    onBlur: (e: unknown) => {
      existingProps.onBlur?.(e);
      handleHide();
    },
  });

  const translateStyle =
    side === 'right'
      ? 'translateY(-50%)'
      : side === 'top'
        ? 'translate(-50%, -100%)'
        : 'translateX(-50%)';

  const tooltipEl = mounted ? (
    <div
      id={tooltipId}
      role="tooltip"
      data-state={state}
      data-instant={instant ? 'true' : undefined}
      style={{
        position: 'fixed',
        top: `${coords.top}px`,
        left: `${coords.left}px`,
        transform: translateStyle,
        transformOrigin: coords.origin,
      }}
      className="pointer-events-none z-50"
    >
      <div
        data-state={state}
        data-instant={instant ? 'true' : undefined}
        className="df-tooltip-surface whitespace-nowrap rounded-token border border-border-strong bg-surface-elevated px-2.5 py-1 text-xs font-medium text-ink shadow-[0_10px_28px_rgba(0,0,0,0.65)]"
      >
        {label}
      </div>
    </div>
  ) : null;

  return (
    <>
      {wrappedChild}
      {tooltipEl && typeof document !== 'undefined'
        ? createPortal(tooltipEl, document.body)
        : tooltipEl}
    </>
  );
}
