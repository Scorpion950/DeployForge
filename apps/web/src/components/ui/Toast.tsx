import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { CheckIcon, CloseIcon } from './Icons';

export interface ToastInput {
  id?: string;
  tone?: 'success' | 'error' | 'info';
  message: string;
  durationMs?: number;
}

interface ToastItem extends Required<Pick<ToastInput, 'id' | 'tone' | 'message'>> {
  state: 'open' | 'closed';
}

interface ToastContextValue {
  pushToast: (input: ToastInput) => void;
}

const ToastContext = createContext<ToastContextValue>({
  pushToast: () => {},
});

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) =>
      prev.map((item) => (item.id === id ? { ...item, state: 'closed' } : item)),
    );
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 200);
  }, []);

  const pushToast = useCallback(
    ({ id, tone = 'info', message, durationMs = 3200 }: ToastInput) => {
      const resolvedId = id || `${tone}:${message}`;
      setToasts((prev) => {
        const filtered = prev.filter((item) => item.id !== resolvedId);
        return [...filtered.slice(-2), { id: resolvedId, tone, message, state: 'open' }];
      });
      window.setTimeout(() => dismiss(resolvedId), durationMs);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ pushToast }}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role={toast.tone === 'error' ? 'alert' : 'status'}
            data-state={toast.state}
            className={`df-toast-item pointer-events-auto flex items-center justify-between gap-3 rounded-token-lg border px-3.5 py-2.5 text-xs font-medium shadow-[0_16px_40px_rgba(0,0,0,0.7)] ${
              toast.tone === 'success'
                ? 'border-[var(--df-success-border)] bg-[#0c1d13] text-ink'
                : toast.tone === 'error'
                  ? 'border-[var(--df-danger-border)] bg-[#201012] text-danger'
                  : 'border-border-strong bg-surface-elevated text-ink'
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              {toast.tone === 'success' ? (
                <CheckIcon className="h-3.5 w-3.5 text-success" />
              ) : null}
              <span className="truncate">{toast.message}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => dismiss(toast.id)}
              className="shrink-0 rounded p-0.5 text-ink-muted hover:text-ink cursor-pointer"
            >
              <CloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
