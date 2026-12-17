import {
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react';

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  ref?: Ref<HTMLButtonElement>;
  children: ReactNode;
}

const BUTTON_STYLES: Record<ButtonVariant, string> = {
  primary:
    'bg-accent text-[var(--df-accent-ink)] font-semibold hover:bg-accent-hover border border-transparent shadow-sm disabled:opacity-60',
  secondary:
    'bg-surface-muted text-ink border border-border hover:border-border-strong hover:bg-[var(--df-surface-elevated)] disabled:opacity-60',
  danger:
    'bg-[var(--df-danger-hover)] text-white hover:bg-red-700 border border-transparent disabled:opacity-60',
  ghost:
    'bg-transparent text-ink-secondary hover:bg-surface-muted hover:text-ink border border-transparent disabled:opacity-60',
};

export function Button({
  variant = 'primary',
  className = '',
  type = 'button',
  ref,
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={`df-pressable inline-flex items-center justify-center gap-2 rounded-token px-4 py-2 text-sm font-medium cursor-pointer disabled:cursor-not-allowed disabled:active:scale-100 ${BUTTON_STYLES[variant]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  variant?: ButtonVariant;
  ref?: Ref<HTMLButtonElement>;
  children: ReactNode;
}

export function IconButton({
  label,
  variant = 'ghost',
  className = '',
  type = 'button',
  ref,
  children,
  ...props
}: IconButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      className={`df-pressable inline-flex h-9 w-9 items-center justify-center rounded-token cursor-pointer disabled:cursor-not-allowed disabled:active:scale-100 ${BUTTON_STYLES[variant]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}

interface InputFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  error?: string;
  hint?: string;
}

export function InputField({
  id,
  label,
  error,
  hint,
  className = '',
  ...props
}: InputFieldProps) {
  const fieldId = id || props.name || label.toLowerCase().replace(/\s+/g, '-');
  const errorId = error ? `${fieldId}-error` : undefined;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(' ') || undefined;

  return (
    <div className="space-y-1.5">
      <label htmlFor={fieldId} className="block text-sm font-medium text-ink">
        {label}
      </label>
      <input
        id={fieldId}
        aria-invalid={Boolean(error)}
        aria-describedby={describedBy}
        className={`block w-full rounded-token border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted transition-colors duration-150 ${
          error ? 'border-danger' : 'border-border hover:border-border-strong'
        } ${className}`}
        {...props}
      />
      {hint && !error ? (
        <p id={hintId} className="text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface PasswordFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label: string;
  error?: string;
  hint?: string;
}

export function PasswordField({
  id,
  label,
  error,
  hint,
  className = '',
  ...props
}: PasswordFieldProps) {
  const [visible, setVisible] = useState(false);
  const fieldId = id || props.name || label.toLowerCase().replace(/\s+/g, '-');
  const errorId = error ? `${fieldId}-error` : undefined;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(' ') || undefined;

  return (
    <div className="space-y-1.5">
      <label htmlFor={fieldId} className="block text-sm font-medium text-ink">
        {label}
      </label>
      <div className="relative">
        <input
          id={fieldId}
          type={visible ? 'text' : 'password'}
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
          className={`block w-full rounded-token border bg-surface py-2 pl-3 pr-20 text-sm text-ink placeholder:text-ink-muted transition-colors duration-150 ${
            error ? 'border-danger' : 'border-border hover:border-border-strong'
          } ${className}`}
          {...props}
        />
        <button
          type="button"
          aria-label={visible ? 'Hide password' : 'Show password'}
          aria-pressed={visible}
          onClick={() => setVisible((prev) => !prev)}
          className="df-pressable absolute inset-y-1 right-1 inline-flex w-[4.5rem] items-center justify-center gap-1 rounded-[calc(var(--df-radius-md)-2px)] px-2 text-xs font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink cursor-pointer"
        >
          {visible ? (
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              className="h-3.5 w-3.5 shrink-0"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3 3l14 14M8.5 8.6a2 2 0 002.9 2.9M6.2 6.3C4.4 7.4 3.1 9 2.5 10c1.4 2.5 4.2 4.5 7.5 4.5 1.3 0 2.6-.3 3.7-.9m2.3-1.7c.7-.6 1.2-1.2 1.5-1.9-1.4-2.5-4.2-4.5-7.5-4.5-.8 0-1.6.1-2.3.4"
              />
            </svg>
          ) : (
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              className="h-3.5 w-3.5 shrink-0"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M2.5 10c1.4-2.7 4.2-4.5 7.5-4.5s6.1 1.8 7.5 4.5c-1.4 2.7-4.2 4.5-7.5 4.5S3.9 12.7 2.5 10z"
              />
              <circle cx="10" cy="10" r="2.2" />
            </svg>
          )}
          <span>{visible ? 'Hide' : 'Show'}</span>
        </button>
      </div>
      {hint && !error ? (
        <p id={hintId} className="text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface TextareaFieldProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: string;
  error?: string;
  hint?: string;
}

export function TextareaField({
  id,
  label,
  error,
  hint,
  className = '',
  ...props
}: TextareaFieldProps) {
  const fieldId = id || props.name || label.toLowerCase().replace(/\s+/g, '-');
  const errorId = error ? `${fieldId}-error` : undefined;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(' ') || undefined;

  return (
    <div className="space-y-1.5">
      <label htmlFor={fieldId} className="block text-sm font-medium text-ink">
        {label}
      </label>
      <textarea
        id={fieldId}
        aria-invalid={Boolean(error)}
        aria-describedby={describedBy}
        className={`block w-full rounded-token border bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted transition-colors duration-150 ${
          error ? 'border-danger' : 'border-border hover:border-border-strong'
        } ${className}`}
        {...props}
      />
      {hint && !error ? (
        <p id={hintId} className="text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Card({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`rounded-token-lg border border-border bg-surface shadow-[0_12px_32px_rgba(0,0,0,0.4)] ${className}`}
    >
      {children}
    </div>
  );
}

export function Badge({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
}) {
  const styles =
    tone === 'accent'
      ? 'bg-accent-soft text-accent border-[var(--df-accent-border)]'
      : tone === 'success'
        ? 'bg-[var(--df-success-soft)] text-success border-[var(--df-success-border)]'
        : tone === 'warning'
          ? 'bg-[var(--df-warning-soft)] text-warning border-[var(--df-warning-border)]'
          : tone === 'danger'
            ? 'bg-[var(--df-danger-soft)] text-danger border-[var(--df-danger-border)]'
            : 'bg-surface-muted text-ink-secondary border-border';

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${styles}`}
    >
      {children}
    </span>
  );
}

export function Alert({
  tone = 'error',
  title,
  message,
  action,
}: {
  tone?: 'error' | 'success' | 'info';
  title?: string;
  message: string;
  action?: ReactNode;
}) {
  const styles =
    tone === 'success'
      ? 'border-[var(--df-success-border)] bg-[var(--df-success-soft)] text-success'
      : tone === 'info'
        ? 'border-[var(--df-accent-border)] bg-accent-soft text-accent'
        : 'border-[var(--df-danger-border)] bg-[var(--df-danger-soft)] text-danger';

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`rounded-token border p-3.5 text-sm ${styles}`}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          {title ? <p className="font-semibold">{title}</p> : null}
          <p>{message}</p>
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    </div>
  );
}

export function Skeleton({ className = '' }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`rounded bg-surface-elevated animate-pulse motion-reduce:animate-none ${className}`}
    />
  );
}
