import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { api, APP_NAME } from '../lib/api';
import {
  queryKeys,
  useLogoutMutation,
  useNotificationsQuery,
  useSessionQuery,
} from '../lib/queries';
import { ArchMark } from './ArchMark';
import { DropdownMenu } from './ui/DropdownMenu';
import {
  BellIcon,
  ChevronDownIcon,
  CloseIcon,
  HomeIcon,
  MenuIcon,
  ProjectsIcon,
  ShieldIcon,
  SidebarChevronIcon,
  SignOutIcon,
  UserIcon,
} from './ui/Icons';
import { Badge } from './ui/Primitives';
import { Tooltip } from './ui/Tooltip';
import {
  acquireScrollLock,
  getFocusableElements,
  prefersReducedMotion,
  trapFocusInContainer,
  usePresence,
} from './ui/useDismissible';

const PUBLIC_CHROME_PATHS = new Set(['/', '/login', '/signin', '/signup']);
const SIDEBAR_STORAGE_KEY = 'df.sidebarCollapsed';

function readInitialSidebarCollapsed(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.sidebarCollapsed === 'true') {
    return true;
  }
  if (typeof window !== 'undefined') {
    try {
      return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  }
  return false;
}

function getUserInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'DF';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function AppShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const sessionQuery = useSessionQuery();
  const logoutMutation = useLogoutMutation();
  const user = sessionQuery.data?.user ?? null;

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const mainScrollRef = useRef<HTMLDivElement>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement>(null);
  const drawerPanelRef = useRef<HTMLDivElement>(null);
  const restoreFocusOnDrawerCloseRef = useRef<boolean>(false);

  const isPublicPath = PUBLIC_CHROME_PATHS.has(location.pathname);
  const showWorkspaceChrome = Boolean(user) && !isPublicPath;
  const notificationsQuery = useNotificationsQuery(showWorkspaceChrome, false);
  const unreadCount = notificationsQuery.data?.unreadCount ?? 0;

  // Keep user-scoped notification stream synchronized only while signed in inside workspace chrome
  useEffect(() => {
    if (!showWorkspaceChrome || !user?.id || typeof EventSource === 'undefined') {
      return;
    }
    const source = new EventSource(api.getNotificationStreamUrl(), { withCredentials: true });
    const handleSnapshot = (ev: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(ev.data);
        queryClient.setQueryData(queryKeys.notifications(false), parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    };
    source.addEventListener('snapshot', handleSnapshot as EventListener);
    source.addEventListener('notification', handleSnapshot as EventListener);
    return () => {
      source.close();
    };
  }, [showWorkspaceChrome, user?.id, queryClient]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? 'true' : 'false');
      } catch {
        // Ignore storage restrictions
      }
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.sidebarCollapsed = next ? 'true' : 'false';
      }
      return next;
    });
  }, []);

  const closeDrawer = useCallback((restoreFocus: boolean) => {
    restoreFocusOnDrawerCloseRef.current = restoreFocus;
    setDrawerOpen(false);
  }, []);

  // Close mobile drawer automatically on route changes without stealing focus to the menu trigger
  useEffect(() => {
    restoreFocusOnDrawerCloseRef.current = false;
    setDrawerOpen(false);
  }, [location.pathname]);

  // Close drawer cleanly when resizing across the desktop lg (1024px) breakpoint
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(min-width: 1024px)');
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        restoreFocusOnDrawerCloseRef.current = false;
        setDrawerOpen(false);
      }
    };
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  const drawerPresence = usePresence(drawerOpen, 250);

  // Modal mobile drawer focus trap, inert background, scroll lock, and Escape dismissal
  useEffect(() => {
    if (!drawerOpen) {
      return;
    }

    const releaseScroll = acquireScrollLock();
    const appRoot = document.getElementById('df-app-root') as
      | (HTMLElement & { inert?: boolean })
      | null;
    if (appRoot) {
      appRoot.inert = true;
    }

    const focusTimer = window.requestAnimationFrame(() => {
      const focusable = getFocusableElements(drawerPanelRef.current);
      (focusable[0] ?? drawerPanelRef.current)?.focus();
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDrawer(true);
        return;
      }
      trapFocusInContainer(event, drawerPanelRef.current);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      releaseScroll();
      if (appRoot) {
        appRoot.inert = false;
      }
      if (restoreFocusOnDrawerCloseRef.current) {
        restoreFocusOnDrawerCloseRef.current = false;
        mobileMenuBtnRef.current?.focus();
      }
    };
  }, [drawerOpen, closeDrawer]);

  // Traveling active destination highlight inside desktop sidebar navigation
  const desktopNavRef = useRef<HTMLElement>(null);
  const projectsNavRef = useRef<HTMLAnchorElement>(null);
  const notificationsNavRef = useRef<HTMLAnchorElement>(null);
  const operatorNavRef = useRef<HTMLAnchorElement>(null);
  const accountNavRef = useRef<HTMLAnchorElement>(null);
  const [navHighlight, setNavHighlight] = useState<{ top: number; height: number } | null>(null);

  const isProjectsActive =
    location.pathname === '/workspace' || location.pathname.startsWith('/projects');
  const isNotificationsActive = location.pathname === '/notifications';
  const isOperatorActive = location.pathname === '/operator';
  const isAccountActive = location.pathname === '/account';

  useLayoutEffect(() => {
    if (!showWorkspaceChrome) {
      setNavHighlight(null);
      return;
    }
    const activeEl = isNotificationsActive
      ? notificationsNavRef.current
      : isOperatorActive
        ? operatorNavRef.current
        : isAccountActive
          ? accountNavRef.current
          : isProjectsActive
            ? projectsNavRef.current
            : null;
    if (!activeEl || activeEl.offsetHeight === 0) {
      setNavHighlight(null);
      return;
    }
    setNavHighlight({
      top: activeEl.offsetTop,
      height: activeEl.offsetHeight,
    });
  }, [
    showWorkspaceChrome,
    isNotificationsActive,
    isOperatorActive,
    isAccountActive,
    isProjectsActive,
    sidebarCollapsed,
    user?.isOperator,
  ]);

  const logoTarget = !sessionQuery.isPending && user ? '/workspace' : '/';

  function handleLogoClick(event: MouseEvent<HTMLAnchorElement>) {
    if (location.pathname === logoTarget) {
      event.preventDefault();
      const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
      if (showWorkspaceChrome && mainScrollRef.current && mainScrollRef.current.scrollTop > 0) {
        mainScrollRef.current.scrollTo({ top: 0, behavior });
      } else {
        window.scrollTo({ top: 0, behavior });
      }
    }
  }

  async function handleSignOut() {
    closeDrawer(false);
    await logoutMutation.mutateAsync();
    navigate('/login', { replace: true });
  }

  const navLinkClass = (active: boolean) =>
    `df-pressable relative z-10 flex h-10 w-full items-center gap-3 rounded-token pl-[14px] pr-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
      active
        ? !navHighlight
          ? 'bg-surface-elevated text-ink'
          : 'text-ink'
        : 'text-ink-secondary hover:bg-surface-muted/70 hover:text-ink'
    }`;

  const renderNavContent = (isDrawer: boolean) => (
    <nav
      ref={isDrawer ? undefined : desktopNavRef}
      aria-label={isDrawer ? 'Mobile workspace navigation' : 'Workspace navigation'}
      className="relative space-y-1"
    >
      {!isDrawer && navHighlight ? (
        <span
          aria-hidden="true"
          style={{
            height: `${navHighlight.height}px`,
            transform: `translate3d(0, ${navHighlight.top}px, 0)`,
          }}
          className="df-tab-indicator pointer-events-none absolute inset-x-0 top-0 z-0 rounded-token bg-surface-elevated"
        >
          <span
            aria-hidden="true"
            className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-accent"
          />
        </span>
      ) : null}

      <Tooltip label="Projects" enabled={!isDrawer && sidebarCollapsed}>
        <NavLink
          ref={isDrawer ? undefined : projectsNavRef}
          to="/workspace"
          aria-current={isProjectsActive ? 'page' : undefined}
          className={() => navLinkClass(isProjectsActive)}
        >
          <ProjectsIcon
            className={`h-5 w-5 transition-colors duration-150 ${
              isProjectsActive ? 'text-accent' : 'text-ink-muted'
            }`}
          />
          <span className={isDrawer ? 'truncate' : 'df-sidebar-label'}>Projects</span>
        </NavLink>
      </Tooltip>

      <Tooltip
        label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
        enabled={!isDrawer && sidebarCollapsed}
      >
        <NavLink
          ref={isDrawer ? undefined : notificationsNavRef}
          to="/notifications"
          aria-current={isNotificationsActive ? 'page' : undefined}
          className={() => navLinkClass(isNotificationsActive)}
        >
          <BellIcon
            className={`h-5 w-5 transition-colors duration-150 ${
              isNotificationsActive ? 'text-accent' : 'text-ink-muted'
            }`}
          />
          <span className={isDrawer ? 'truncate flex-1' : 'df-sidebar-label flex-1'}>
            Notifications
          </span>
          {unreadCount > 0 ? (
            <span className="rounded-full bg-accent px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--df-accent-ink)] tabular-nums">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          ) : null}
        </NavLink>
      </Tooltip>

      {user?.isOperator ? (
        <Tooltip label="Operations" enabled={!isDrawer && sidebarCollapsed}>
          <NavLink
            ref={isDrawer ? undefined : operatorNavRef}
            to="/operator"
            aria-current={isOperatorActive ? 'page' : undefined}
            className={() => navLinkClass(isOperatorActive)}
          >
            <ShieldIcon
              className={`h-5 w-5 transition-colors duration-150 ${
                isOperatorActive ? 'text-accent' : 'text-ink-muted'
              }`}
            />
            <span className={isDrawer ? 'truncate' : 'df-sidebar-label'}>Operations</span>
          </NavLink>
        </Tooltip>
      ) : null}

      <Tooltip label="Account settings" enabled={!isDrawer && sidebarCollapsed}>
        <NavLink
          ref={isDrawer ? undefined : accountNavRef}
          to="/account"
          aria-current={isAccountActive ? 'page' : undefined}
          className={() => navLinkClass(isAccountActive)}
        >
          <UserIcon
            className={`h-5 w-5 transition-colors duration-150 ${
              isAccountActive ? 'text-accent' : 'text-ink-muted'
            }`}
          />
          <span className={isDrawer ? 'truncate' : 'df-sidebar-label'}>Account settings</span>
        </NavLink>
      </Tooltip>
    </nav>
  );

  // Public & auth routes: brand-only sticky top bar
  if (!showWorkspaceChrome) {
    return (
      <div className="flex min-h-[100dvh] flex-col bg-bg text-ink">
        <header
          className={
            location.pathname === '/'
              ? 'sticky top-0 z-30 border-b border-white/[0.06] bg-[#06070A]/80 backdrop-blur-md'
              : 'sticky top-0 z-30 border-b border-border bg-[#06070A]/92 backdrop-blur-md'
          }
        >
          <div className="mx-auto flex h-14 max-w-6xl items-center px-4 sm:px-6">
            <Link
              to={logoTarget}
              onClick={handleLogoClick}
              className="df-pressable inline-flex items-center gap-2.5 text-base font-semibold tracking-tight text-ink hover:text-white"
            >
              <ArchMark className="h-6 w-6 shrink-0" />
              <span>{APP_NAME}</span>
            </Link>
          </div>
        </header>

        <main className="flex-1">{children}</main>
      </div>
    );
  }

  const initials = getUserInitials(user!.displayName);

  const accountMenuItems = [
    {
      id: 'account',
      label: 'Account settings',
      icon: <UserIcon className="h-4 w-4 text-ink-muted" />,
      onSelect: () => navigate('/account'),
    },
    {
      id: 'home',
      label: 'Product home',
      icon: <HomeIcon className="h-4 w-4 text-ink-muted" />,
      onSelect: () => navigate('/'),
    },
    {
      id: 'signout',
      label: logoutMutation.isPending ? 'Signing out...' : 'Sign out',
      icon: <SignOutIcon className="h-4 w-4" />,
      tone: 'danger' as const,
      disabled: logoutMutation.isPending,
      onSelect: () => void handleSignOut(),
    },
  ];

  const accountMenuHeader = (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <p className="truncate text-xs font-semibold text-ink">{user!.displayName}</p>
        <Badge tone="neutral">
          {user!.role === 'ADMINISTRATOR' ? 'Admin' : 'Dev'}
        </Badge>
      </div>
      <p className="truncate font-mono text-[11px] text-ink-muted">{user!.email}</p>
    </div>
  );

  return (
    <>
      <div
        id="df-app-root"
        data-collapsed={sidebarCollapsed ? 'true' : 'false'}
        className="df-workspace-shell bg-bg text-ink"
      >
        {/* Left-pinned desktop workspace sidebar */}
        <aside
          aria-label="Workspace sidebar"
          className="hidden h-full min-h-0 flex-col border-r border-border bg-bg-secondary lg:flex"
        >
          {/* Sidebar brand area (56px high, Arch stays centered at 36px axis when collapsed) */}
          <div className="flex h-14 shrink-0 items-center border-b border-border px-3">
            <Link
              to={logoTarget}
              onClick={handleLogoClick}
              aria-label={APP_NAME}
              className="df-pressable flex min-w-0 items-center gap-2.5 rounded-token py-1.5 pl-[10px] pr-2 text-base font-semibold tracking-tight text-ink hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <ArchMark className="h-7 w-7 shrink-0" />
              <span className="df-sidebar-label">{APP_NAME}</span>
            </Link>
          </div>

          {/* Primary navigation + collapse toggle */}
          <div className="flex min-h-0 flex-1 flex-col justify-between gap-4 overflow-y-auto overflow-x-hidden px-3 py-3">
            <div className="space-y-3">
              <Tooltip
                label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                enabled={sidebarCollapsed}
              >
                <button
                  type="button"
                  aria-expanded={!sidebarCollapsed}
                  aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                  onClick={toggleSidebar}
                  className="df-pressable flex h-9 w-full items-center gap-3 rounded-token pl-[14px] pr-3 text-xs font-medium text-ink-muted hover:bg-surface-muted/70 hover:text-ink cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <SidebarChevronIcon collapsed={sidebarCollapsed} className="h-5 w-5" />
                  <span className="df-sidebar-label">Collapse sidebar</span>
                </button>
              </Tooltip>

              {renderNavContent(false)}
            </div>

            {/* Compact accessible bottom account menu */}
            <div className="border-t border-border pt-3">
              <DropdownMenu
                label="Account menu"
                placement="top-start"
                minWidthPx={224}
                header={accountMenuHeader}
                items={accountMenuItems}
                trigger={({ ref, onClick, ...aria }) => (
                  <Tooltip
                    label={`${user!.displayName} · Account menu`}
                    enabled={sidebarCollapsed}
                  >
                    <button
                      ref={ref}
                      type="button"
                      onClick={onClick}
                      aria-label={`Account menu for ${user!.displayName}`}
                      className="df-pressable flex w-full min-w-0 items-center gap-2.5 rounded-token py-1.5 pl-[10px] pr-2 text-left hover:bg-surface-muted/80 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      {...aria}
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border-strong bg-surface-elevated font-mono text-[11px] font-semibold text-ink"
                      >
                        {initials}
                      </span>
                      <span className="df-sidebar-label flex-1">
                        <span className="block truncate text-xs font-medium text-ink">
                          {user!.displayName}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-ink-muted">
                          {user!.email}
                        </span>
                      </span>
                      <ChevronDownIcon className="df-sidebar-label h-3.5 w-3.5 shrink-0 text-ink-muted" />
                    </button>
                  </Tooltip>
                )}
              />
            </div>
          </div>
        </aside>

        {/* Main workspace column */}
        <div className="flex min-w-0 min-h-0 flex-1 flex-col">
          {/* Compact mobile top bar (< 1024px) */}
          <div className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-bg-secondary/95 px-4 backdrop-blur-md lg:hidden">
            <div className="flex min-w-0 items-center gap-2">
              <button
                ref={mobileMenuBtnRef}
                type="button"
                aria-label="Workspace menu"
                aria-expanded={drawerOpen}
                aria-controls="workspace-mobile-drawer"
                onClick={() => setDrawerOpen((prev) => !prev)}
                className="df-pressable inline-flex h-11 min-w-[44px] items-center justify-center gap-2 rounded-token border border-border bg-surface px-3 text-xs font-medium text-ink hover:border-border-strong cursor-pointer"
              >
                <MenuIcon className="h-4 w-4 text-accent" />
                <span>Menu</span>
              </button>

              <Link
                to={logoTarget}
                onClick={handleLogoClick}
                className="df-pressable inline-flex min-w-0 items-center gap-2 rounded-token px-1.5 py-1.5 text-sm font-semibold tracking-tight text-ink"
              >
                <ArchMark className="h-5 w-5 shrink-0" />
                <span className="truncate">{APP_NAME}</span>
              </Link>
            </div>

            <DropdownMenu
              label="Account menu"
              placement="bottom-end"
              minWidthPx={224}
              header={accountMenuHeader}
              items={accountMenuItems}
              trigger={({ ref, onClick, ...aria }) => (
                <button
                  ref={ref}
                  type="button"
                  onClick={onClick}
                  aria-label={`Account menu for ${user!.displayName}`}
                  className="df-pressable inline-flex h-11 w-11 items-center justify-center rounded-token hover:bg-surface-muted cursor-pointer"
                  {...aria}
                >
                  <span
                    aria-hidden="true"
                    className="flex h-8 w-8 items-center justify-center rounded-full border border-border-strong bg-surface-elevated font-mono text-xs font-semibold text-ink"
                  >
                    {initials}
                  </span>
                </button>
              )}
            />
          </div>

          <main
            ref={mainScrollRef}
            className="min-w-0 min-h-0 flex-1 overflow-y-auto overflow-x-clip"
          >
            {children}
          </main>
        </div>
      </div>

      {/* Accessible modal off-canvas mobile drawer */}
      {drawerPresence.mounted ? (
        <div
          id="workspace-mobile-drawer"
          role="dialog"
          aria-modal="true"
          aria-label="Workspace navigation"
          className={`fixed inset-0 z-50 flex lg:hidden ${
            drawerPresence.state === 'closed' ? 'pointer-events-none' : ''
          }`}
        >
          <div
            aria-hidden="true"
            data-state={drawerPresence.state}
            onClick={() => closeDrawer(true)}
            className="df-drawer-backdrop fixed inset-0 bg-black/75"
          />

          <div
            ref={drawerPanelRef}
            tabIndex={-1}
            data-state={drawerPresence.state}
            className="df-drawer-panel relative z-10 flex h-full w-72 max-w-[85vw] flex-col justify-between border-r border-border-strong bg-bg-secondary pb-[max(1rem,env(safe-area-inset-bottom))] pt-[env(safe-area-inset-top)] shadow-[0_24px_64px_rgba(0,0,0,0.8)] focus:outline-none"
          >
            <div className="space-y-4 p-4">
              <div className="flex items-center justify-between border-b border-border pb-3">
                <Link
                  to={logoTarget}
                  onClick={(e) => {
                    handleLogoClick(e);
                    closeDrawer(false);
                  }}
                  className="inline-flex items-center gap-2 text-base font-semibold tracking-tight text-ink"
                >
                  <ArchMark className="h-6 w-6 shrink-0" />
                  <span>{APP_NAME}</span>
                </Link>
                <button
                  type="button"
                  aria-label="Close workspace menu"
                  onClick={() => closeDrawer(true)}
                  className="df-pressable inline-flex h-11 w-11 items-center justify-center rounded-token border border-border bg-surface text-ink-secondary hover:text-ink cursor-pointer"
                >
                  <CloseIcon className="h-4 w-4" />
                </button>
              </div>

              {renderNavContent(true)}

              <div className="border-t border-border pt-3">
                <Link
                  to="/"
                  className="df-pressable flex h-11 items-center gap-3 rounded-token px-3 text-sm font-medium text-ink-secondary hover:bg-surface-muted hover:text-ink"
                >
                  <HomeIcon className="h-5 w-5 text-ink-muted" />
                  <span>Product home</span>
                </Link>
              </div>
            </div>

            <div className="space-y-3 border-t border-border p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">{user!.displayName}</p>
                  <p className="truncate font-mono text-xs text-ink-muted">{user!.email}</p>
                </div>
                <Badge tone="neutral">
                  {user!.role === 'ADMINISTRATOR' ? 'Admin' : 'Dev'}
                </Badge>
              </div>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                disabled={logoutMutation.isPending}
                className="df-pressable flex h-11 w-full items-center justify-center gap-2 rounded-token border border-border bg-surface-muted px-3 text-sm font-medium text-ink hover:border-border-strong cursor-pointer disabled:opacity-60"
              >
                <SignOutIcon className="h-4 w-4" />
                <span>{logoutMutation.isPending ? 'Signing out...' : 'Sign out'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
