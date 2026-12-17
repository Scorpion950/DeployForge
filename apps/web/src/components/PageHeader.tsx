import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

export interface BreadcrumbSegment {
  label: string;
  to?: string;
}

interface PageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  breadcrumbs?: BreadcrumbSegment[];
  badge?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}

export function PageHeader({
  title,
  subtitle,
  breadcrumbs,
  badge,
  actions,
  children,
}: PageHeaderProps) {
  return (
    <div className="border-b border-border bg-bg-secondary/60 px-6 sm:px-8 lg:px-10">
      <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          {breadcrumbs && breadcrumbs.length > 0 ? (
            <nav aria-label="Breadcrumb" className="min-w-0">
              <ol className="flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
                {breadcrumbs.map((crumb, idx) => {
                  const isLast = idx === breadcrumbs.length - 1;
                  return (
                    <li
                      key={`${crumb.label}-${idx}`}
                      className="flex min-w-0 items-center gap-1.5"
                    >
                      {idx > 0 ? (
                        <span aria-hidden="true" className="text-border-strong">
                          /
                        </span>
                      ) : null}
                      {crumb.to && !isLast ? (
                        <Link
                          to={crumb.to}
                          className="truncate font-medium text-ink-secondary transition-colors hover:text-ink"
                        >
                          {crumb.label}
                        </Link>
                      ) : (
                        <span className="truncate font-medium text-ink-secondary">
                          {crumb.label}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ol>
            </nav>
          ) : null}

          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="truncate text-xl font-semibold tracking-tight text-ink sm:text-2xl">
              {title}
            </h1>
            {badge}
          </div>

          {subtitle ? (
            <div className="text-sm text-ink-secondary">{subtitle}</div>
          ) : null}
        </div>

        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>

      {children ? <div className="-mb-px">{children}</div> : null}
    </div>
  );
}
