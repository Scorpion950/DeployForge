import { useState } from 'react';
import { Link } from 'react-router-dom';
import { formatDateTime } from '../lib/format';
import {
  useMarkAllNotificationsReadMutation,
  useMarkNotificationReadMutation,
  useNotificationsQuery,
  useSessionQuery,
} from '../lib/queries';
import { PageHeader } from '../components/PageHeader';
import { Alert, Badge, Button, Card, Skeleton } from '../components/ui/Primitives';

export function NotificationsPage() {
  const sessionQuery = useSessionQuery();
  const isAuthenticated = Boolean(sessionQuery.data);
  const [unreadOnly, setUnreadOnly] = useState(false);

  const notificationsQuery = useNotificationsQuery(isAuthenticated, unreadOnly);
  const markReadMutation = useMarkNotificationReadMutation();
  const markAllMutation = useMarkAllNotificationsReadMutation();

  const data = notificationsQuery.data;

  return (
    <div className="min-w-0">
      <PageHeader
        title="Notifications"
        subtitle="Actionable release failures, health transitions, recoveries, and approval alerts scoped to your account."
        badge={
          data ? (
            <Badge tone={data.unreadCount > 0 ? 'warning' : 'neutral'}>
              {data.unreadCount} unread
            </Badge>
          ) : null
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-xs"
              aria-pressed={unreadOnly}
              onClick={() => setUnreadOnly((v) => !v)}
            >
              {unreadOnly ? 'Showing unread' : 'Unread only'}
            </Button>
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-xs"
              disabled={!data || data.unreadCount === 0 || markAllMutation.isPending}
              onClick={() => void markAllMutation.mutateAsync()}
            >
              {markAllMutation.isPending ? 'Marking...' : 'Mark all read'}
            </Button>
          </div>
        }
      />

      <div className="px-6 py-6 sm:px-8 lg:px-10 space-y-4">
        {notificationsQuery.isLoading ? (
          <Card className="p-5 space-y-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </Card>
        ) : notificationsQuery.isError ? (
          <Alert
            title="Could not load notifications"
            message={
              notificationsQuery.error instanceof Error
                ? notificationsQuery.error.message
                : 'Unable to fetch notifications.'
            }
          />
        ) : !data || data.items.length === 0 ? (
          <Card className="p-8 text-center">
            <h2 className="text-base font-semibold text-ink">
              {unreadOnly ? 'No unread notifications' : 'All quiet'}
            </h2>
            <p className="mt-1 text-xs text-ink-secondary">
              {unreadOnly
                ? 'Switch to all notifications to view previously read alerts.'
                : 'Release failures, health transitions, and recovery alerts will appear here.'}
            </p>
          </Card>
        ) : (
          <Card className="divide-y divide-border overflow-hidden">
            {data.items.map((item) => (
              <div
                key={item.id}
                className={`flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between ${
                  item.readAt ? 'opacity-80' : 'bg-surface-elevated/40'
                }`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      tone={
                        item.severity === 'CRITICAL'
                          ? 'danger'
                          : item.severity === 'WARNING'
                            ? 'warning'
                            : 'accent'
                      }
                    >
                      {item.severity}
                    </Badge>
                    <h3 className="text-sm font-semibold text-ink">{item.title}</h3>
                    {!item.readAt ? (
                      <span className="inline-block h-2 w-2 rounded-full bg-accent" aria-label="Unread" />
                    ) : null}
                  </div>
                  <p className="text-xs text-ink-secondary break-words">{item.message}</p>
                  <p className="font-mono text-[11px] text-ink-muted">
                    {formatDateTime(item.createdAt)} · {item.category.replace(/_/g, ' ')}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {item.linkPath ? (
                    <Link
                      to={item.linkPath}
                      onClick={() => {
                        if (!item.readAt) {
                          void markReadMutation.mutateAsync(item.id);
                        }
                      }}
                      className="df-pressable inline-flex items-center rounded-token border border-border bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong"
                    >
                      Inspect
                    </Link>
                  ) : null}
                  {!item.readAt ? (
                    <Button
                      className="px-2.5 py-1 text-xs"
                      variant="secondary"
                      disabled={markReadMutation.isPending}
                      onClick={() => void markReadMutation.mutateAsync(item.id)}
                    >
                      Mark read
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </Card>
        )}
      </div>
    </div>
  );
}
