import { activityScope } from "./lib/workspace-state";
import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  LayoutDashboard,
  Boxes,
  Bot,
  Shield,
  LogOut,
  Radio,
  ShieldAlert,
  RefreshCw,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  X,
  Bell,
  BellRing,
} from "lucide-react";
import { ApiError, api, type OverviewResponse } from "./api";
import {
  DawnBadge,
  DawnButton,
  DawnConfirmDialog,
  DawnDrawer,
  DawnLangToggle,
  DawnThemeToggle,
  DawnToast,
  DAWN_SPRING,
  cn,
  useI18n,
  type ToastPayload,
} from "./components/dawn";
import { LoginPage } from "./pages/LoginPage";
import { OverviewPage } from "./pages/OverviewPage";
import { SpaceDetailPage } from "./pages/SpaceDetailPage";
import { AgentsMatrixPage } from "./pages/AgentsMatrixPage";
import { SecurityAuditPage } from "./pages/SecurityAuditPage";
import { parseHash, toHash, type RouteView } from "./lib/routes";

const SIDEBAR_DEFAULT_WIDTH = 272;
const SIDEBAR_MIN_WIDTH = 224;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_COLLAPSE_SNAP = 136;

export function App() {
  const { t, lang } = useI18n();
  const [authChecked, setAuthChecked] = useState(false);
  const [username, setUsername] = useState<string | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [view, setView] = useState<RouteView>(() => parseHash(window.location.hash));
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("tachikoma-sidebar-collapsed") === "1";
    } catch {
      return false;
    }
  });
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("tachikoma-sidebar-width"));
      if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_WIDTH && saved <= SIDEBAR_MAX_WIDTH) {
        return Math.round(saved);
      }
    } catch {
      // Fallback to default
    }
    return SIDEBAR_DEFAULT_WIDTH;
  });
  const [resizingSidebar, setResizingSidebar] = useState(false);

  const toggleSidebar = useCallback((next?: boolean) => {
    setSidebarCollapsed((prev) => {
      const val = typeof next === "boolean" ? next : !prev;
      try {
        localStorage.setItem("tachikoma-sidebar-collapsed", val ? "1" : "0");
      } catch {
        // Ignore storage quota errors
      }
      return val;
    });
  }, []);

  const persistSidebarWidth = useCallback((w: number) => {
    const clamped = Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, w)));
    setSidebarWidth(clamped);
    try {
      localStorage.setItem("tachikoma-sidebar-width", String(clamped));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const startSidebarResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      setResizingSidebar(true);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      let latest = sidebarWidth;
      let collapsed = false;
      const onMove = (ev: PointerEvent) => {
        if (ev.clientX < SIDEBAR_COLLAPSE_SNAP) {
          if (!collapsed) {
            collapsed = true;
            toggleSidebar(true);
          }
          return;
        }
        if (collapsed) {
          collapsed = false;
          toggleSidebar(false);
        }
        latest = Math.round(
          Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, ev.clientX))
        );
        setSidebarWidth(latest);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        setResizingSidebar(false);
        if (!collapsed) {
          persistSidebarWidth(latest);
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [sidebarWidth, persistSidebarWidth, toggleSidebar]
  );
  const [sseConnected, setSseConnected] = useState(false);
  const [{ tick: sseTick, scopes }, setActivity] = useState({ tick: 0, scopes: new Set<string>() });
  const refreshViews = useCallback((batch = new Set([""])) => {
    setActivity(({ tick }) => ({ tick: tick + 1, scopes: batch }));
  }, []);
  const [toast, setToast] = useState<ToastPayload | null>(null);
  const [confirmFuse, setConfirmFuse] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const notifSupported = typeof window !== "undefined" && "Notification" in window;
  const [notifPermission, setNotifPermission] = useState<NotificationPermission>(() =>
    notifSupported ? Notification.permission : "denied"
  );
  const [notifPref, setNotifPref] = useState<boolean>(() => {
    if (!notifSupported) return false;
    const saved = localStorage.getItem("tachikoma-browser-notify");
    if (saved === "1") return true;
    if (saved === "0") return false;
    return Notification.permission === "granted";
  });
  const browserNotifEnabled = notifSupported && notifPermission === "granted" && notifPref;

  const browserNotifEnabledRef = useRef(browserNotifEnabled);
  browserNotifEnabledRef.current = browserNotifEnabled;
  const langRef = useRef(lang);
  langRef.current = lang;

  const showToast = useCallback(
    (message: string, tone: ToastPayload["tone"] = "info") => {
      const payload: ToastPayload = { message, tone };
      setToast(payload);
      setTimeout(
        () => setToast((cur) => (cur === payload ? null : cur)),
        tone === "error" ? 5500 : 3200
      );
    },
    []
  );

  const toggleBrowserNotif = useCallback(async () => {
    if (!notifSupported) return;
    if (Notification.permission === "denied") {
      setNotifPermission("denied");
      showToast(
        langRef.current === "zh"
          ? "浏览器已禁用通知权限，请在浏览器地址栏站点设置中重新允许"
          : "Browser notifications are blocked. Allow them in site settings.",
        "error"
      );
      return;
    }
    if (Notification.permission === "default") {
      try {
        const perm = await Notification.requestPermission();
        setNotifPermission(perm);
        if (perm === "granted") {
          setNotifPref(true);
          localStorage.setItem("tachikoma-browser-notify", "1");
          showToast(
            langRef.current === "zh"
              ? "已开启跨机提问桌面提醒"
              : "Browser desktop notifications enabled",
            "success"
          );
        } else {
          showToast(
            langRef.current === "zh"
              ? "未授予桌面通知权限"
              : "Notification permission not granted",
            "info"
          );
        }
      } catch {
        showToast(
          langRef.current === "zh" ? "无法请求浏览器通知权限" : "Failed to request notification permission",
          "error"
        );
      }
      return;
    }
    const next = !notifPref;
    setNotifPref(next);
    localStorage.setItem("tachikoma-browser-notify", next ? "1" : "0");
    showToast(
      next
        ? langRef.current === "zh"
          ? "已开启跨机提问桌面提醒"
          : "Browser notifications enabled"
        : langRef.current === "zh"
          ? "已暂停跨机提问桌面提醒"
          : "Browser notifications muted",
      "info"
    );
  }, [notifSupported, notifPref, showToast]);

  const loadOverview = useCallback(async () => {
    try {
      const data = await api<OverviewResponse>("/overview");
      setOverview(data);
      setOverviewError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setUsername(null);
        setOverview(null);
        return;
      }
      const msg = err instanceof Error ? err.message : "Failed to load overview";
      setOverviewError(msg);
      showToast(msg, "error");
    }
  }, [showToast]);

  useEffect(() => {
    const onHash = () => setView(parseHash(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    api<{ authenticated: boolean; username?: string }>("/auth/me")
      .then((res) => {
        if (res.authenticated && res.username) setUsername(res.username);
      })
      .catch(() => {})
      .finally(() => setAuthChecked(true));
  }, []);

  const navigate = useCallback((next: RouteView) => {
    const target = toHash(next);
    if (window.location.hash !== target) {
      window.location.hash = target;
    }
    setView(next);
    setDrawerOpen(false);
  }, []);

  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    if (!username) return;
    loadOverview();

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingScopes = new Set<string>();
    const scheduleRefresh = (scope: string) => {
      pendingScopes.add(scope);
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        loadOverview();
        refreshViews(pendingScopes);
        pendingScopes = new Set<string>();
      }, 250);
    };

    const es = new EventSource("/api/events", { withCredentials: true });
    es.addEventListener("connected", () => setSseConnected(true));
    es.addEventListener("activity", (ev) => {
      try {
        const msg = JSON.parse((ev as MessageEvent).data) as {
          type?: string;
          payload?: Record<string, unknown>;
          from_agent?: string;
          target_agent?: string;
          space?: string;
          question?: string;
          query_id?: string;
        };
        scheduleRefresh(activityScope(msg));
        if (msg?.type === "peer_query_approval_needed") {
          const p = (msg.payload ?? msg) as Record<string, unknown>;
          const from = String(p.from_agent ?? "peer");
          const target = String(p.target_agent ?? "node");
          const space = String(p.space ?? p.space_slug ?? "");
          const question = String(p.question ?? "");
          const queryId = String(p.query_id ?? "");
          const isZh = langRef.current === "zh";

          if (
            browserNotifEnabledRef.current &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted" &&
            (document.hidden || !document.hasFocus())
          ) {
            const title = isZh
              ? `跨机提问待审批：${from} 向 ${target} 提问`
              : `Peer Query Approval: ${from} asked ${target}`;
            const body = space ? `/${space}: ${question}` : question;
            const n = new Notification(title, {
              body,
              tag: queryId ? `tachikoma-approval-${queryId}` : undefined,
            });
            n.onclick = () => {
              window.focus();
              navigateRef.current(
                space ? { page: "space", slug: space, tab: "comms" } : { page: "overview" }
              );
              n.close();
            };
          } else if (!document.hidden) {
            showToast(
              isZh
                ? `新的跨机提问待审批：${from} 向 ${target} 提问`
                : `New peer query awaiting approval: ${from} asked ${target}`,
              "info"
            );
          }
        }
      } catch {
        // Ignore malformed SSE frames
      }
    });
    es.onerror = () => setSseConnected(false);
    return () => {
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      es.close();
      setSseConnected(false);
    };
  }, [username, loadOverview, showToast, refreshViews]);

  const executeToggleEmergencyFuse = async () => {
    if (!overview) return;
    try {
      const next = !overview.emergency_read_only;
      await api("/settings", {
        method: "PUT",
        body: JSON.stringify({ emergency_read_only: next }),
      });
      showToast(
        next
          ? lang === "zh"
            ? "已开启全局只读熔断：所有写操作和跨机提问已阻断"
            : "Emergency Read-Only Fuse ENGAGED"
          : lang === "zh"
            ? "已解除全局只读熔断，恢复正常读写"
            : "Read-Only Fuse released",
        next ? "error" : "success"
      );
      await loadOverview();
      refreshViews();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to toggle fuse", "error");
    }
  };

  const handleLogout = async () => {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    setUsername(null);
    setOverview(null);
    setDrawerOpen(false);
  };

  if (!authChecked) {
    return (
      <div className="flex min-h-dvh items-center justify-center text-sm text-[var(--dawn-text-muted)]">
        {t("common.loading")}
      </div>
    );
  }

  if (!username) {
    return <LoginPage onSuccess={(u) => setUsername(u)} />;
  }

  const spaces = overview?.spaces ?? [];
  const trippedCount = overview?.circuit_breaker?.tripped?.length ?? 0;
  const pendingApprovalCount = overview?.pending_peer_approvals?.length ?? 0;

  const navItems = [
    {
      id: "overview" as const,
      label: t("nav.overview"),
      icon: LayoutDashboard,
      badge: pendingApprovalCount,
      badgeTone: "amber" as const,
    },
    { id: "agents" as const, label: t("nav.agents"), icon: Bot },
    {
      id: "security" as const,
      label: t("nav.security"),
      icon: Shield,
      badge: trippedCount,
      badgeTone: "rose" as const,
    },
  ];

  const renderSidebarBody = (mobile = false) => (
    <div className="flex h-full flex-col">
      <div className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--dawn-border)] px-3.5">
        {mobile ? (
          <>
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
              {lang === "zh" ? "导航菜单" : "Navigation"}
            </span>
            <DawnButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setDrawerOpen(false)}
              aria-label="Close menu"
            >
              <X className="h-4 w-4" />
            </DawnButton>
          </>
        ) : (
          <DawnButton
            variant="ghost"
            size="sm"
            onClick={() => toggleSidebar(true)}
            className="w-full justify-between px-2 text-xs text-[var(--dawn-text-muted)] hover:text-[var(--dawn-text)]"
            aria-label={lang === "zh" ? "收起侧边栏" : "Collapse sidebar"}
            title={lang === "zh" ? "收起侧边栏" : "Collapse sidebar"}
          >
            <span className="font-medium">{lang === "zh" ? "工作台导航" : "Workspace"}</span>
            <PanelLeftClose className="h-4 w-4 shrink-0" />
          </DawnButton>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col px-3.5 py-3.5">

      <nav className="space-y-1 text-xs font-medium">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = view.page === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => navigate({ page: item.id })}
              className={cn(
                "flex w-full items-center justify-between gap-2.5 rounded-xl px-3 py-2.5 transition-colors cursor-pointer",
                active
                  ? "bg-[var(--dawn-ink)] text-[var(--dawn-ink-fg)] shadow-xs"
                  : "text-[var(--dawn-text-muted)] hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)]"
              )}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </span>
              {item.badge ? (
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white",
                    item.badgeTone === "amber" ? "bg-amber-500" : "bg-rose-500"
                  )}
                >
                  {item.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>

      <div className="mt-6 flex-1 overflow-y-auto">
        <div className="mb-2 flex items-center justify-between px-3 text-[10px] font-semibold uppercase tracking-wider text-[var(--dawn-text-subtle)]">
          <span>{t("nav.workspaces")}</span>
          <span className="font-mono">{spaces.length}</span>
        </div>
        <div className="space-y-1">
          {spaces.map((sp) => {
            const active = view.page === "space" && view.slug === sp.slug;
            return (
              <button
                key={sp.slug}
                type="button"
                onClick={() => navigate({ page: "space", slug: sp.slug })}
                className={cn(
                  "flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs transition-colors cursor-pointer",
                  active
                    ? "bg-[var(--dawn-surface-2)] font-semibold text-[var(--dawn-text)] ring-1 ring-[var(--dawn-border-strong)]"
                    : "text-[var(--dawn-text-muted)] hover:bg-[var(--dawn-surface-2)] hover:text-[var(--dawn-text)]"
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Boxes className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                  <span className="truncate font-mono">{sp.slug}</span>
                </span>
                {(sp.active_leases ?? 0) > 0 && (
                  <span
                    className="h-2 w-2 rounded-full bg-amber-500"
                    title={
                      lang === "zh"
                        ? `${sp.active_leases} 个活跃文件锁`
                        : `${sp.active_leases} active file lease(s)`
                    }
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between border-t border-[var(--dawn-border)] px-2 pt-3 text-xs text-[var(--dawn-text-muted)]">
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--dawn-surface-2)] font-mono text-[11px] font-semibold text-[var(--dawn-text)]">
            {username[0]?.toUpperCase()}
          </span>
          <span className="font-mono">{username}</span>
        </div>
        <DawnButton
          variant="ghost"
          size="xs"
          iconOnly
          onClick={handleLogout}
          aria-label={t("common.logout")}
          title={t("common.logout")}
        >
          <LogOut className="h-3.5 w-3.5" />
        </DawnButton>
      </div>
      </div>
    </div>
  );

  const activeSpaceSlug =
    view.page === "space" ? view.slug : spaces[0]?.slug ?? "";

  return (
    <div className="flex min-h-dvh">
      {!sidebarCollapsed && (
        <aside
          style={{ width: sidebarWidth }}
          className="sticky top-0 hidden h-dvh shrink-0 border-r border-[var(--dawn-border)] bg-[var(--dawn-surface)] lg:block"
        >
          {renderSidebarBody(false)}
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={lang === "zh" ? "拖拽调整侧边栏宽度（双击恢复默认）" : "Drag to resize sidebar (double-click to reset)"}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            aria-valuenow={sidebarWidth}
            title={lang === "zh" ? "拖拽调整宽度 · 双击恢复默认" : "Drag to resize · Double-click to reset"}
            onPointerDown={startSidebarResize}
            onDoubleClick={() => persistSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                persistSidebarWidth(sidebarWidth - 16);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                persistSidebarWidth(sidebarWidth + 16);
              } else if (e.key === "Home") {
                e.preventDefault();
                persistSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
              }
            }}
            className="group absolute -right-1.5 top-0 z-40 h-full w-3 cursor-col-resize touch-none outline-none focus-visible:bg-blue-500/15"
          >
            <span
              className={cn(
                "pointer-events-none absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors",
                resizingSidebar
                  ? "bg-blue-500"
                  : "bg-transparent group-hover:bg-blue-500/60"
              )}
            />
          </div>
        </aside>
      )}

      <DawnDrawer open={drawerOpen} onOpenChange={setDrawerOpen}>
        {renderSidebarBody(true)}
      </DawnDrawer>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-[52px] items-center justify-between gap-2 border-b border-[var(--dawn-border)] bg-[var(--dawn-bg)]/85 px-3.5 backdrop-blur-xl sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-2.5">
            <DawnButton
              variant="secondary"
              size="sm"
              iconOnly
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden"
              aria-label="Open menu"
            >
              <Menu className="h-4 w-4" />
            </DawnButton>

            {sidebarCollapsed && (
              <DawnButton
                variant="secondary"
                size="sm"
                iconOnly
                onClick={() => toggleSidebar(false)}
                className="hidden lg:inline-flex"
                aria-label={lang === "zh" ? "展开侧边栏" : "Expand sidebar"}
                title={lang === "zh" ? "展开侧边栏" : "Expand sidebar"}
              >
                <PanelLeftOpen className="h-4 w-4" />
              </DawnButton>
            )}

            <h1 className="truncate text-sm font-semibold text-[var(--dawn-text)] sm:text-base">
              {view.page === "overview" && t("header.overview")}
              {view.page === "space" && `/${view.slug}`}
              {view.page === "agents" && <>
                <span className="sm:hidden">{t("nav.agentsShort")}</span>
                <span className="hidden sm:inline">{t("header.agents")}</span>
              </>}
              {view.page === "security" && t("header.security")}
            </h1>

            <DawnBadge
              tone={sseConnected ? "success" : "warning"}
              pulse={sseConnected}
              mono
              className={sseConnected ? "hidden sm:inline-flex" : "inline-flex"}
            >
              {sseConnected ? t("header.live") : t("header.reconnecting")}
            </DawnBadge>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => navigate({ page: "agents" })}
              className="hidden cursor-pointer rounded-full transition-opacity hover:opacity-80 md:inline-flex"
              title={t("overview.kpiOnline")}
            >
              <DawnBadge tone="neutral" mono>
                <Radio className="h-3 w-3 text-emerald-500" />
                {t("header.onlineCount", { n: overview?.online_responders.length ?? 0 })}
              </DawnBadge>
            </button>

            <DawnButton
              variant={overview?.emergency_read_only ? "danger" : "secondary"}
              size="sm"
              onClick={() => setConfirmFuse(true)}
              aria-label={overview?.emergency_read_only ? t("header.fuseOn") : t("header.fuseOff")}
              title={t("header.fuseTooltip")}
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {overview?.emergency_read_only ? t("header.fuseOn") : t("header.fuseOff")}
              </span>
            </DawnButton>

            {notifSupported && (
              <DawnButton
                variant="secondary"
                size="sm"
                iconOnly
                onClick={toggleBrowserNotif}
                aria-label={
                  browserNotifEnabled
                    ? lang === "zh"
                      ? "关闭桌面审批提醒"
                      : "Mute browser notifications"
                    : lang === "zh"
                      ? "开启桌面审批提醒"
                      : "Enable browser notifications"
                }
                title={
                  browserNotifEnabled
                    ? lang === "zh"
                      ? "跨机提问桌面提醒：已开启（点击暂停）"
                      : "Browser notifications: ON (click to mute)"
                    : lang === "zh"
                      ? "开启跨机提问桌面提醒"
                      : "Enable browser notifications for peer query approvals"
                }
                className={
                  browserNotifEnabled
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300"
                    : undefined
                }
              >
                {browserNotifEnabled ? (
                  <BellRing className="h-3.5 w-3.5" />
                ) : (
                  <Bell className="h-3.5 w-3.5" />
                )}
              </DawnButton>
            )}

            <DawnLangToggle />
            <DawnThemeToggle />

            <DawnButton
              variant="secondary"
              size="sm"
              iconOnly
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true);
                await loadOverview();
                refreshViews();
                setTimeout(() => setRefreshing(false), 300);
              }}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
            </DawnButton>
          </div>
        </header>

        {/* Global Persistent Emergency Read-Only Banner */}
        {overview?.emergency_read_only && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-500/35 bg-rose-500/12 px-4 py-2 text-xs text-rose-700 dark:text-rose-200 sm:px-6">
            <span className="flex items-center gap-2 font-medium">
              <ShieldAlert className="h-4 w-4 shrink-0 text-rose-500" />
              <span>
                {lang === "zh"
                  ? "全局只读熔断生效中：所有写操作和跨机提问已被阻断。"
                  : "Global Read-Only Fuse active: all writes and peer queries are blocked."}
              </span>
            </span>
            <DawnButton
              variant="secondary"
              size="xs"
              onClick={() => setConfirmFuse(true)}
            >
              {lang === "zh" ? "解除熔断" : "Release Fuse"}
            </DawnButton>
          </div>
        )}

        <main className="mx-auto w-full max-w-[1600px] flex-1 px-3.5 py-4 pb-24 sm:px-6 sm:py-6 lg:px-8 lg:pb-8">
          {view.page === "overview" && !overview && !overviewError && (
            <div className="space-y-6 animate-pulse">
              <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
                {[0, 1, 2, 3].map((k) => (
                  <div key={k} className="dawn-surface h-24 rounded-2xl p-4" />
                ))}
              </div>
              <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
                {[0, 1, 2].map((k) => (
                  <div key={k} className="dawn-surface h-32 rounded-2xl p-4" />
                ))}
              </div>
            </div>
          )}
          {view.page === "overview" && overview && (
            <OverviewPage
              data={overview}
              onOpenSpace={(slug, tab) => navigate({ page: "space", slug, tab })}
              onOpenAgents={() => navigate({ page: "agents" })}
              onOpenSecurity={() => navigate({ page: "security" })}
              browserNotifSupported={notifSupported}
              browserNotifEnabled={browserNotifEnabled}
              onToggleBrowserNotif={toggleBrowserNotif}
              onRefresh={loadOverview}
              onToast={showToast}
            />
          )}
          {view.page === "overview" && !overview && overviewError && (
            <div className="dawn-surface mx-auto max-w-md rounded-2xl p-6 text-center">
              <p className="text-sm font-medium text-rose-500">{overviewError}</p>
              <DawnButton
                variant="primary"
                size="sm"
                className="mt-4"
                onClick={() => loadOverview()}
              >
                {t("common.refresh")}
              </DawnButton>
            </div>
          )}
          {view.page === "space" && (
            <SpaceDetailPage
              key={view.slug}
              slug={view.slug}
              initialTab={view.tab}
              spaces={spaces}
              onOpenAgents={() => navigate({ page: "agents" })}
              activityScopes={scopes}
              sseTick={sseTick}
              emergencyReadOnly={overview?.emergency_read_only ?? false}
              onTabChange={(nextTab) =>
                navigate({ page: "space", slug: view.slug, tab: nextTab })
              }
              onDeleted={() => {
                loadOverview();
                navigate({ page: "overview" });
              }}
              onSpaceUpdated={loadOverview}
              onToast={showToast}
            />
          )}
          {view.page === "agents" && (
            <AgentsMatrixPage
              spaces={spaces}
              agents={overview?.agents ?? []}
              onlineResponders={overview?.online_responders ?? []}
              sseTick={sseTick}
              onToast={showToast}
              onGlobalRefresh={loadOverview}
              onOpenSpace={(slug, tab) => navigate({ page: "space", slug, tab })}
            />
          )}
          {view.page === "security" && (
            <SecurityAuditPage
              spaces={spaces}
              sseTick={sseTick}
              emergencyReadOnly={overview?.emergency_read_only ?? false}
              onToast={showToast}
              onGlobalRefresh={loadOverview}
            />
          )}
        </main>
      </div>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Mobile quick navigation"
        className="pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-[var(--dawn-border)] bg-[var(--dawn-surface)]/92 px-2 pt-1.5 backdrop-blur-xl lg:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-4 gap-1">
          {[
            {
              key: "overview",
              label: t("nav.overview"),
              icon: LayoutDashboard,
              active: view.page === "overview",
              badge: pendingApprovalCount,
              badgeTone: "amber" as const,
              onClick: () => navigate({ page: "overview" }),
            },
            {
              key: "space",
              label: t("nav.space"),
              icon: Boxes,
              active: view.page === "space",
              onClick: () =>
                activeSpaceSlug
                  ? navigate({ page: "space", slug: activeSpaceSlug })
                  : setDrawerOpen(true),
            },
            {
              key: "agents",
              label: t("nav.agentsShort"),
              icon: Bot,
              active: view.page === "agents",
              onClick: () => navigate({ page: "agents" }),
            },
            {
              key: "security",
              label: t("nav.securityShort"),
              icon: Shield,
              active: view.page === "security",
              badge: trippedCount,
              onClick: () => navigate({ page: "security" }),
            },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.key}
                type="button"
                onClick={item.onClick}
                className={cn(
                  "relative flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-[10px] font-medium transition-colors cursor-pointer",
                  item.active
                    ? "text-[var(--dawn-text)]"
                    : "text-[var(--dawn-text-subtle)]"
                )}
              >
                {item.active && (
                  <motion.span
                    layoutId="mobile-bottom-pill"
                    transition={DAWN_SPRING}
                    className="absolute inset-0 rounded-xl bg-[var(--dawn-surface-2)] ring-1 ring-[var(--dawn-border-strong)]"
                  />
                )}
                <Icon className="relative z-10 h-4 w-4" />
                <span className="relative z-10">{item.label}</span>
                {item.badge ? (
                  <span
                    className={cn(
                      "absolute right-1.5 top-1 z-20 flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[9px] font-bold text-white",
                      "badgeTone" in item && item.badgeTone === "amber"
                        ? "bg-amber-500"
                        : "bg-rose-500"
                    )}
                  >
                    {item.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </nav>

      <DawnConfirmDialog
        open={confirmFuse}
        onOpenChange={setConfirmFuse}
        danger={!overview?.emergency_read_only}
        title={
          overview?.emergency_read_only
            ? lang === "zh"
              ? "解除全局只读熔断？"
              : "Release Read-Only Fuse?"
            : lang === "zh"
              ? "开启全局只读熔断？"
              : "Engage Emergency Read-Only Fuse?"
        }
        description={t("header.fuseTooltip")}
        onConfirm={executeToggleEmergencyFuse}
      />

      <DawnToast toast={toast} />
    </div>
  );
}

export default App;
