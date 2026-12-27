import { useCallback, useEffect, useState } from "react";
import {
  ChefHat,
  LogOut,
  MessageSquareHeart,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Refrigerator,
  ShieldCheck,
  SquarePen,
  UserRoundCog,
  WifiOff,
  X,
} from "lucide-react";
import type {
  AuthStatusView,
  InventoryItem,
  UpdateUserProfileInput,
  UserProfile,
} from "@agent-meal/protocol";
import { api, setUnauthorizedHandler } from "./lib/api";
import { ChatRunProvider, useChatRunStore } from "./lib/chat-run-store";
import { partitionExpiringItems } from "./lib/format";
import { useThemePreference } from "./lib/theme";
import { AuthGate } from "./components/AuthGate";
import type { OnboardingFinishAction } from "./components/OnboardingGuide";
import { SidebarConversations } from "./components/SidebarConversations";
import { ThemeToggle } from "./components/ThemeToggle";
import { AdminView } from "./views/AdminView";
import { ChatView } from "./views/ChatView";
import { InventoryView } from "./views/InventoryView";
import { ProfileSettingsView } from "./views/ProfileSettingsView";

type TabId = "chat" | "inventory" | "profile" | "admin";

const SIDEBAR_STORAGE_KEY = "agentmeal.sidebarCollapsed";

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function App() {
  useThemePreference();

  const [activeTab, setActiveTab] = useState<TabId>("chat");
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatusView | null>(null);
  const [llmGatewayReady, setLlmGatewayReady] = useState<boolean>(true);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [inventoryItems, setInventoryItems] = useState<InventoryItem[]>([]);
  const [openReceiptOnInventory, setOpenReceiptOnInventory] = useState(false);
  const [forceShowOnboarding, setForceShowOnboarding] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const refreshGlobalStatus = useCallback(async () => {
    try {
      await api.getHealth();
      setServerOnline(true);
      const auth = await api.getAuthStatus();
      setAuthStatus(auth);
      if (!auth.authenticated) {
        setUserProfile(null);
        setLlmGatewayReady(true);
        setInventoryItems([]);
        return;
      }
      const [items, profile, adminOverview] = await Promise.all([
        api.listInventory(),
        api.getProfile(),
        auth.user?.role === "admin"
          ? api.getAdminOverview().catch(() => null)
          : Promise.resolve(null),
      ]);
      setLlmGatewayReady(
        adminOverview ? adminOverview.llmGatewayConfigured : true,
      );
      setInventoryItems(items);
      setUserProfile(profile);
    } catch {
      setServerOnline(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUserProfile(null);
      setLlmGatewayReady(true);
      setInventoryItems([]);
      setAuthStatus((prev) => ({
        authenticated: false,
        registrationEnabled: prev?.registrationEnabled ?? true,
        user: null,
      }));
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    void refreshGlobalStatus();
  }, [refreshGlobalStatus, refreshToken]);

  function handleDataMutated() {
    setRefreshToken((n) => n + 1);
  }

  async function handleCompleteOnboarding(
    patch: UpdateUserProfileInput,
    action: OnboardingFinishAction,
  ) {
    const saved = await api.updateProfile({
      ...patch,
      completeOnboarding: true,
    });
    setUserProfile(saved);
    setForceShowOnboarding(false);
    setRefreshToken((n) => n + 1);
    if (action === "receipt") {
      setOpenReceiptOnInventory(true);
      setActiveTab("inventory");
    } else if (action === "admin") {
      setActiveTab("admin");
    }
  }

  async function handleSkipOnboarding() {
    const saved = await api.updateProfile({ completeOnboarding: true });
    setUserProfile(saved);
    setForceShowOnboarding(false);
    setRefreshToken((n) => n + 1);
  }

  async function handleReplayOnboarding() {
    const saved = await api.updateProfile({ completeOnboarding: false });
    setUserProfile(saved);
    setForceShowOnboarding(true);
    setActiveTab("chat");
  }

  async function handleLogout() {
    try {
      const next = await api.logout();
      setAuthStatus(next);
    } catch {
      setAuthStatus({
        authenticated: false,
        registrationEnabled: authStatus?.registrationEnabled ?? true,
        user: null,
      });
    } finally {
      setUserProfile(null);
      setLlmGatewayReady(true);
      setInventoryItems([]);
      setOpenReceiptOnInventory(false);
      setForceShowOnboarding(false);
      setActiveTab("chat");
    }
  }

  if (authStatus === null && serverOnline !== false) {
    return (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 bg-canvas p-6">
        <LogoMark size="lg" />
        <p className="text-[13px] text-ink-3">正在连接服务…</p>
      </div>
    );
  }

  if (authStatus && !authStatus.authenticated) {
    return (
      <AuthGate
        registrationEnabled={authStatus.registrationEnabled}
        onAuthenticated={(next) => {
          setAuthStatus(next);
          setRefreshToken((n) => n + 1);
        }}
      />
    );
  }

  const aiReady = llmGatewayReady;
  const isAdmin = authStatus?.user?.role === "admin";
  const effectiveTab: TabId =
    activeTab === "admin" && !isAdmin ? "chat" : activeTab;

  const expiringCount = countExpiring(inventoryItems);

  const navItems: Array<{
    id: TabId;
    label: string;
    icon: typeof MessageSquareHeart;
    badge?: number;
  }> = [
    { id: "chat", label: "今天吃什么", icon: MessageSquareHeart },
    {
      id: "inventory",
      label: "食材库存",
      icon: Refrigerator,
      badge: expiringCount > 0 ? expiringCount : undefined,
    },
    { id: "profile", label: "画像与设置", icon: UserRoundCog },
    ...(isAdmin
      ? [{ id: "admin" as const, label: "管理后台", icon: ShieldCheck }]
      : []),
  ];

  return (
    <ChatRunProvider
      key={authStatus?.user?.id ?? "anon"}
      userId={authStatus?.user?.id ?? "anon"}
      onDataMutated={handleDataMutated}
    >
      <AuthenticatedAppShell
        effectiveTab={effectiveTab}
        navItems={navItems}
        serverOnline={serverOnline}
        authStatus={authStatus}
        aiReady={aiReady}
        userProfile={userProfile}
        inventoryItems={inventoryItems}
        isAdmin={isAdmin}
        forceShowOnboarding={forceShowOnboarding}
        openReceiptOnInventory={openReceiptOnInventory}
        onSelectTab={setActiveTab}
        onLogout={handleLogout}
        onCompleteOnboarding={handleCompleteOnboarding}
        onSkipOnboarding={handleSkipOnboarding}
        onReplayOnboarding={handleReplayOnboarding}
        onDataMutated={handleDataMutated}
        onAutoOpenReceiptConsumed={() => setOpenReceiptOnInventory(false)}
      />
    </ChatRunProvider>
  );
}

interface AuthenticatedAppShellProps {
  effectiveTab: TabId;
  navItems: Array<{
    id: TabId;
    label: string;
    icon: typeof MessageSquareHeart;
    badge?: number;
  }>;
  serverOnline: boolean | null;
  authStatus: AuthStatusView | null;
  aiReady: boolean;
  userProfile: UserProfile | null;
  inventoryItems: InventoryItem[];
  isAdmin: boolean;
  forceShowOnboarding: boolean;
  openReceiptOnInventory: boolean;
  onSelectTab: (tab: TabId) => void;
  onLogout: () => Promise<void>;
  onCompleteOnboarding: (
    patch: UpdateUserProfileInput,
    action: OnboardingFinishAction,
  ) => Promise<void>;
  onSkipOnboarding: () => Promise<void>;
  onReplayOnboarding: () => Promise<void>;
  onDataMutated: () => void;
  onAutoOpenReceiptConsumed: () => void;
}

const MOBILE_TAB_TITLES: Record<TabId, string> = {
  chat: "今天吃什么",
  inventory: "食材库存",
  profile: "画像与设置",
  admin: "管理后台",
};

function AuthenticatedAppShell({
  effectiveTab,
  navItems,
  serverOnline,
  authStatus,
  aiReady,
  userProfile,
  inventoryItems,
  isAdmin,
  forceShowOnboarding,
  openReceiptOnInventory,
  onSelectTab,
  onLogout,
  onCompleteOnboarding,
  onSkipOnboarding,
  onReplayOnboarding,
  onDataMutated,
  onAutoOpenReceiptConsumed,
}: AuthenticatedAppShellProps) {
  const { anyStreaming, createConversation } = useChatRunStore();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    readSidebarCollapsed(),
  );
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  function toggleSidebar() {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // 忽略本地存储写入失败
      }
      return next;
    });
  }

  const handleNewChatFromShell = useCallback(async () => {
    setMobileDrawerOpen(false);
    onSelectTab("chat");
    await createConversation();
  }, [createConversation, onSelectTab]);

  // 全局快捷键：Ctrl/Cmd + Shift + O 开启新对话
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "o"
      ) {
        e.preventDefault();
        void handleNewChatFromShell();
      } else if (e.key === "Escape" && mobileDrawerOpen) {
        setMobileDrawerOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleNewChatFromShell, mobileDrawerOpen]);

  return (
    <div
      data-testid="app-shell"
      className="flex h-[100dvh] flex-col bg-canvas text-ink md:flex-row"
    >
      {/* Desktop collapsible sidebar (ChatGPT 260px rail) */}
      {!sidebarCollapsed ? (
        <aside className="hidden w-[260px] shrink-0 flex-col border-r border-line/70 bg-sidebar md:flex">
          {/* Brand + collapse toggle */}
          <div className="flex h-14 shrink-0 items-center justify-between px-3">
            <button
              type="button"
              onClick={() => onSelectTab("chat")}
              className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover/70"
            >
              <LogoMark />
              <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
                AgentMeal
              </span>
            </button>
            <button
              type="button"
              aria-label="收起侧栏"
              title="收起侧栏"
              onClick={toggleSidebar}
              className="icon-btn"
            >
              <PanelLeftClose
                className="h-[18px] w-[18px]"
                strokeWidth={1.75}
              />
            </button>
          </div>

          {/* Primary action: New Chat */}
          <div className="px-2.5 pb-1">
            <button
              type="button"
              onClick={() => void handleNewChatFromShell()}
              title="开启新对话 (Ctrl+Shift+O)"
              className="flex h-10 w-full cursor-pointer items-center justify-between rounded-xl px-3 text-[14px] font-medium text-ink transition-colors hover:bg-hover/70 active:scale-[0.99]"
            >
              <span className="flex items-center gap-2.5">
                <SquarePen
                  className="h-[17px] w-[17px] text-ink-2"
                  strokeWidth={1.8}
                />
                <span>新对话</span>
              </span>
              <span className="kbd hidden lg:inline-flex">⇧⌘O</span>
            </button>
          </div>

          {/* Primary navigation */}
          <nav aria-label="主导航" className="shrink-0 space-y-0.5 px-2.5 pb-2">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = effectiveTab === item.id;
              const showStreamingDot =
                item.id === "chat" && anyStreaming && !active;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  aria-current={active ? "page" : undefined}
                  className={`flex h-9 w-full cursor-pointer items-center justify-between rounded-xl px-3 text-[13.5px] transition-colors ${
                    active
                      ? "bg-hover font-medium text-ink"
                      : "text-ink-2 hover:bg-hover/60 hover:text-ink"
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon
                      className={`h-[17px] w-[17px] ${active ? "text-ink" : "text-ink-2"}`}
                      strokeWidth={1.75}
                    />
                    {item.label}
                  </span>
                  {showStreamingDot ? (
                    <span
                      aria-label="后台生成中"
                      title="对话正在后台生成回复"
                      className="inline-flex h-2 w-2 rounded-full bg-accent animate-pulse"
                    />
                  ) : item.badge ? (
                    <span className="badge badge-warn tabular-nums">
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          <div className="mx-3.5 h-px bg-line/70" />

          {/* Inline conversation history */}
          <SidebarConversations
            isChatActive={effectiveTab === "chat"}
            onAfterSelect={() => onSelectTab("chat")}
          />

          {/* Clean footer: only show offline alert when disconnected */}
          <div className="shrink-0 space-y-1.5 border-t border-line/70 p-2.5">
            {serverOnline === false ? (
              <div className="flex items-center gap-2 rounded-xl bg-danger-soft px-3 py-2 text-xs font-medium text-danger-strong">
                <WifiOff className="h-3.5 w-3.5 shrink-0" />
                <span>服务暂未连接</span>
              </div>
            ) : null}

            {authStatus?.user ? (
              <div className="flex items-center justify-between gap-1.5 rounded-xl px-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Avatar name={authStatus.user.username} />
                  <div className="min-w-0 leading-tight">
                    <p className="truncate text-[13.5px] font-medium text-ink">
                      {authStatus.user.username}
                    </p>
                    {authStatus.user.role === "admin" ? (
                      <p className="text-[11px] text-ink-3">管理员</p>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <ThemeToggle variant="popover" align="right" direction="up" />
                  <button
                    type="button"
                    aria-label="退出"
                    title="退出登录"
                    onClick={() => void onLogout()}
                    className="icon-btn h-8 w-8 text-ink-3 hover:text-ink"
                  >
                    <LogOut className="h-4 w-4" strokeWidth={1.75} />
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </aside>
      ) : null}

      {/* Mobile slide-over drawer (history + theme + account/logout) */}
      {mobileDrawerOpen ? (
        <div
          className="fixed inset-0 z-50 flex md:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="历史对话抽屉"
        >
          <button
            type="button"
            aria-label="关闭抽屉"
            onClick={() => setMobileDrawerOpen(false)}
            className="fixed inset-0 bg-black/45 backdrop-blur-[1px] animate-fade-in"
          />
          <div className="relative z-10 flex h-full w-[82vw] max-w-[300px] flex-col border-r border-line/70 bg-sidebar shadow-pop animate-slide-in-left">
            <div className="flex h-13 shrink-0 items-center justify-between border-b border-line/70 px-3.5">
              <div className="flex items-center gap-2">
                <LogoMark />
                <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
                  AgentMeal
                </span>
              </div>
              <button
                type="button"
                aria-label="关闭侧栏"
                onClick={() => setMobileDrawerOpen(false)}
                className="icon-btn"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="px-2.5 pt-2.5 pb-1">
              <button
                type="button"
                onClick={() => void handleNewChatFromShell()}
                className="flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-xl bg-surface px-3 text-sm font-medium text-ink transition-colors active:scale-[0.99]"
              >
                <SquarePen className="h-4 w-4 text-ink-2" />
                <span>开启新对话</span>
              </button>
            </div>

            <SidebarConversations
              isChatActive={effectiveTab === "chat"}
              onAfterSelect={() => {
                onSelectTab("chat");
                setMobileDrawerOpen(false);
              }}
            />

            <div className="shrink-0 space-y-3 border-t border-line/70 px-3.5 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-ink-2">外观</span>
                <ThemeToggle variant="segmented" />
              </div>

              {authStatus?.user ? (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-surface/80 px-2.5 py-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Avatar name={authStatus.user.username} />
                    <div className="min-w-0 leading-tight">
                      <p className="truncate text-[13.5px] font-medium text-ink">
                        {authStatus.user.username}
                      </p>
                      {authStatus.user.role === "admin" ? (
                        <p className="text-[11px] text-ink-3">管理员</p>
                      ) : null}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileDrawerOpen(false);
                      void onLogout();
                    }}
                    className="btn btn-ghost btn-sm text-ink-2 hover:text-danger-strong"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    退出
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* Mobile SINGLE top header (non-chat views only; ChatView renders its own single unified header on mobile!) */}
      {effectiveTab !== "chat" ? (
        <header className="flex h-12 shrink-0 items-center justify-between bg-canvas/95 px-3 backdrop-blur-md md:hidden">
          <button
            type="button"
            aria-label="打开历史对话"
            onClick={() => setMobileDrawerOpen(true)}
            className="icon-btn h-9 w-9"
          >
            <PanelLeft className="h-[18px] w-[18px]" strokeWidth={1.75} />
          </button>
          <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
            {MOBILE_TAB_TITLES[effectiveTab]}
          </span>
          <div className="flex w-9 items-center justify-end">
            {serverOnline === false ? (
              <WifiOff
                aria-label="服务未连接"
                className="h-4 w-4 text-danger-strong"
              />
            ) : null}
          </div>
        </header>
      ) : null}

      {/* Main content */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Desktop compact top bar when sidebar is collapsed on non-chat views */}
        {sidebarCollapsed && effectiveTab !== "chat" ? (
          <div className="hidden h-13 shrink-0 items-center justify-between gap-3 bg-canvas px-4 md:flex">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="展开侧栏"
                title="展开侧栏"
                onClick={toggleSidebar}
                className="icon-btn"
              >
                <PanelLeftOpen
                  className="h-[18px] w-[18px]"
                  strokeWidth={1.75}
                />
              </button>
              <nav aria-label="快捷导航" className="flex items-center gap-1">
                {navItems.map((item) => {
                  const active = effectiveTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectTab(item.id)}
                      aria-current={active ? "page" : undefined}
                      className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-colors ${
                        active
                          ? "bg-surface text-ink"
                          : "text-ink-2 hover:bg-subtle hover:text-ink"
                      }`}
                    >
                      <span>{item.label}</span>
                      {item.badge ? (
                        <span className="badge badge-warn tabular-nums">
                          {item.badge}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </nav>
            </div>
            <div className="flex items-center gap-1">
              {serverOnline === false ? (
                <span className="badge badge-danger mr-1">服务未连接</span>
              ) : null}
              <ThemeToggle variant="popover" align="right" direction="down" />
              {authStatus?.user ? (
                <button
                  type="button"
                  aria-label="退出"
                  title="退出登录"
                  onClick={() => void onLogout()}
                  className="icon-btn h-8 w-8 text-ink-3 hover:text-ink"
                >
                  <LogOut className="h-4 w-4" strokeWidth={1.75} />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-hidden">
          {effectiveTab === "chat" ? (
            <ChatView
              apiKeyConfigured={aiReady}
              userProfile={userProfile}
              inventoryItems={inventoryItems}
              username={authStatus?.user?.username}
              isAdmin={isAdmin}
              serverOnline={serverOnline}
              forceShowOnboarding={forceShowOnboarding}
              sidebarCollapsed={sidebarCollapsed}
              onExpandSidebar={toggleSidebar}
              onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
              onCompleteOnboarding={onCompleteOnboarding}
              onSkipOnboarding={onSkipOnboarding}
              onGoToSettings={() => onSelectTab("admin")}
              onGoToInventory={() => onSelectTab("inventory")}
              onDataMutated={onDataMutated}
            />
          ) : effectiveTab === "inventory" ? (
            <InventoryView
              onDataMutated={onDataMutated}
              autoOpenReceiptModal={openReceiptOnInventory}
              onAutoOpenReceiptConsumed={onAutoOpenReceiptConsumed}
            />
          ) : effectiveTab === "admin" && isAdmin && authStatus?.user ? (
            <AdminView
              currentUserId={authStatus.user.id}
              onAdminDataUpdated={onDataMutated}
            />
          ) : (
            <ProfileSettingsView onReplayOnboarding={onReplayOnboarding} />
          )}
        </div>
      </main>

      {/* Mobile bottom tab bar */}
      <nav
        aria-label="底部导航"
        className={`grid shrink-0 border-t border-line/70 bg-canvas/95 px-1 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden ${
          navItems.length === 4 ? "grid-cols-4" : "grid-cols-3"
        }`}
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = effectiveTab === item.id;
          const showStreamingDot =
            item.id === "chat" && anyStreaming && !active;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={active ? "page" : undefined}
              className={`relative flex min-h-[54px] cursor-pointer flex-col items-center justify-center gap-0.5 text-[11px] transition-transform active:scale-95 ${
                active ? "font-semibold text-ink" : "text-ink-3"
              }`}
            >
              <span
                className={`flex h-7 w-12 items-center justify-center rounded-full transition-colors ${
                  active ? "bg-surface" : ""
                }`}
              >
                <Icon
                  className="h-[19px] w-[19px]"
                  strokeWidth={active ? 2 : 1.75}
                />
              </span>
              <span>{item.label}</span>
              {showStreamingDot ? (
                <span
                  aria-label="后台生成中"
                  className="absolute top-2 right-[calc(50%-18px)] h-2 w-2 rounded-full bg-accent animate-pulse"
                />
              ) : item.badge ? (
                <span className="absolute top-1.5 right-[calc(50%-22px)] flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[9px] font-semibold text-on-ink tabular-nums">
                  {item.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </nav>
    </div>
  );
}

function LogoMark({ size = "md" }: { size?: "md" | "lg" }) {
  const box = size === "lg" ? "h-10 w-10" : "h-7 w-7";
  const icon = size === "lg" ? "h-5 w-5" : "h-4 w-4";
  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full bg-ink text-on-ink ${box}`}
    >
      <ChefHat className={icon} strokeWidth={1.9} />
    </div>
  );
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface text-[11.5px] font-semibold text-ink uppercase">
      {name.slice(0, 1)}
    </span>
  );
}

function countExpiring(items: InventoryItem[]): number {
  const { expired, expiringSoon } = partitionExpiringItems(items);
  return expired.length + expiringSoon.length;
}
