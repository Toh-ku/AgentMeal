import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import {
  ChefHat,
  LogOut,
  MoreHorizontal,
  PanelLeftClose,
  Refrigerator,
  Search,
  Settings,
  ShieldCheck,
  SquarePen,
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
import { ChatView } from "./views/ChatView";
import type { SettingsTabId } from "./views/ProfileSettingsView";

const AdminView = lazy(() =>
  import("./views/AdminView").then((m) => ({ default: m.AdminView })),
);
const InventoryView = lazy(() =>
  import("./views/InventoryView").then((m) => ({ default: m.InventoryView })),
);
const ProfileSettingsView = lazy(() =>
  import("./views/ProfileSettingsView").then((m) => ({
    default: m.ProfileSettingsView,
  })),
);

type OverlayPanel = "inventory" | "settings" | "admin" | null;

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

  const [activePanel, setActivePanel] = useState<OverlayPanel>(null);
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTabId>("profile");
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
      setActivePanel(null);
      setAuthStatus((prev) => ({
        authenticated: false,
        registrationEnabled: prev?.registrationEnabled ?? true,
        emailVerificationRequired: prev?.emailVerificationRequired ?? true,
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
      setActivePanel("inventory");
    } else if (action === "admin") {
      setActivePanel("admin");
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
    setActivePanel(null);
  }

  async function handleLogout() {
    try {
      const next = await api.logout();
      setAuthStatus(next);
    } catch {
      setAuthStatus({
        authenticated: false,
        registrationEnabled: authStatus?.registrationEnabled ?? true,
        emailVerificationRequired: authStatus?.emailVerificationRequired ?? true,
        user: null,
      });
    } finally {
      setUserProfile(null);
      setLlmGatewayReady(true);
      setInventoryItems([]);
      setOpenReceiptOnInventory(false);
      setForceShowOnboarding(false);
      setActivePanel(null);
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
        emailVerificationRequired={authStatus.emailVerificationRequired}
        onAuthenticated={(next) => {
          setAuthStatus(next);
          setRefreshToken((n) => n + 1);
        }}
      />
    );
  }

  const aiReady = llmGatewayReady;
  const isAdmin = authStatus?.user?.role === "admin";
  const effectivePanel: OverlayPanel =
    activePanel === "admin" && !isAdmin ? null : activePanel;
  const expiringCount = countExpiring(inventoryItems);

  return (
    <ChatRunProvider
      key={authStatus?.user?.id ?? "anon"}
      userId={authStatus?.user?.id ?? "anon"}
      onDataMutated={handleDataMutated}
    >
      <AuthenticatedAppShell
        activePanel={effectivePanel}
        settingsInitialTab={settingsInitialTab}
        serverOnline={serverOnline}
        authStatus={authStatus}
        aiReady={aiReady}
        userProfile={userProfile}
        inventoryItems={inventoryItems}
        expiringCount={expiringCount}
        isAdmin={isAdmin}
        forceShowOnboarding={forceShowOnboarding}
        openReceiptOnInventory={openReceiptOnInventory}
        onOpenPanel={(panel, tab) => {
          if (tab) setSettingsInitialTab(tab);
          setActivePanel(panel);
        }}
        onClosePanel={() => setActivePanel(null)}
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
  activePanel: OverlayPanel;
  settingsInitialTab: SettingsTabId;
  serverOnline: boolean | null;
  authStatus: AuthStatusView | null;
  aiReady: boolean;
  userProfile: UserProfile | null;
  inventoryItems: InventoryItem[];
  expiringCount: number;
  isAdmin: boolean;
  forceShowOnboarding: boolean;
  openReceiptOnInventory: boolean;
  onOpenPanel: (panel: Exclude<OverlayPanel, null>, tab?: SettingsTabId) => void;
  onClosePanel: () => void;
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

function AuthenticatedAppShell({
  activePanel,
  settingsInitialTab,
  serverOnline,
  authStatus,
  aiReady,
  userProfile,
  inventoryItems,
  expiringCount,
  isAdmin,
  forceShowOnboarding,
  openReceiptOnInventory,
  onOpenPanel,
  onClosePanel,
  onLogout,
  onCompleteOnboarding,
  onSkipOnboarding,
  onReplayOnboarding,
  onDataMutated,
  onAutoOpenReceiptConsumed,
}: AuthenticatedAppShellProps) {
  const { createConversation } = useChatRunStore();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    readSidebarCollapsed(),
  );
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [sidebarSearchOpen, setSidebarSearchOpen] = useState(false);
  const [inventorySubModalOpen, setInventorySubModalOpen] = useState(false);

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
    onClosePanel();
    await createConversation();
  }, [createConversation, onClosePanel]);

  // Global keyboard shortcuts: Ctrl/Cmd + Shift + O for new chat; Escape closes top-most overlay
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "o"
      ) {
        e.preventDefault();
        void handleNewChatFromShell();
      } else if (e.key === "Escape") {
        if (activePanel) {
          if (activePanel === "inventory" && inventorySubModalOpen) {
            return;
          }
          onClosePanel();
        } else if (mobileDrawerOpen) {
          setMobileDrawerOpen(false);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activePanel,
    handleNewChatFromShell,
    inventorySubModalOpen,
    mobileDrawerOpen,
    onClosePanel,
  ]);

  function openPanelFromAccountMenu(panel: Exclude<OverlayPanel, null>) {
    setMobileDrawerOpen(false);
    onOpenPanel(panel, panel === "settings" ? "profile" : undefined);
  }

  function renderSidebarInner(isMobile: boolean) {
    return (
      <>
        {/* Header: Brand + Search + Collapse/Close */}
        <div className="flex h-14 shrink-0 items-center justify-between px-3">
          <button
            type="button"
            onClick={() => {
              onClosePanel();
              if (isMobile) setMobileDrawerOpen(false);
            }}
            className="flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover/70"
          >
            <LogoMark />
            <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
              AgentMeal
            </span>
          </button>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label={sidebarSearchOpen ? "关闭对话搜索" : "搜索历史对话"}
              title="搜索历史对话"
              onClick={() => setSidebarSearchOpen((v) => !v)}
              className={`icon-btn h-8 w-8 ${
                sidebarSearchOpen ? "bg-hover text-ink" : ""
              }`}
            >
              <Search className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              aria-label={isMobile ? "关闭侧栏" : "收起侧栏"}
              title={isMobile ? "关闭侧栏" : "收起侧栏"}
              onClick={() => {
                if (isMobile) setMobileDrawerOpen(false);
                else toggleSidebar();
              }}
              className="icon-btn h-8 w-8"
            >
              {isMobile ? (
                <X className="h-4 w-4" strokeWidth={1.75} />
              ) : (
                <PanelLeftClose
                  className="h-[18px] w-[18px]"
                  strokeWidth={1.75}
                />
              )}
            </button>
          </div>
        </div>

        {/* Full-width pill CTA: 开启新对话 (DeepSeek style) */}
        <div className="px-3 pb-2">
          <button
            type="button"
            onClick={() => void handleNewChatFromShell()}
            title="开启新对话 (Ctrl+Shift+O)"
            className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-full border border-line-strong/70 bg-canvas px-4 text-[13.5px] font-medium text-ink transition-colors hover:bg-hover/70 active:scale-[0.99] dark:bg-surface dark:hover:bg-hover"
          >
            <SquarePen
              className="h-4 w-4 text-ink-2"
              strokeWidth={1.85}
            />
            <span>开启新对话</span>
          </button>
        </div>

        {/* Pure conversation history */}
        <SidebarConversations
          searchOpen={sidebarSearchOpen}
          onCloseSearch={() => setSidebarSearchOpen(false)}
          onAfterSelect={() => {
            onClosePanel();
            if (isMobile) setMobileDrawerOpen(false);
          }}
        />

        {/* Bottom account entry -> upward popover for Inventory, Settings, Admin, Logout */}
        <div
          className={`shrink-0 space-y-1.5 border-t border-line/70 p-2.5 ${
            isMobile ? "pb-[calc(0.625rem+env(safe-area-inset-bottom))]" : ""
          }`}
        >
          {serverOnline === false ? (
            <div className="flex items-center gap-2 rounded-xl bg-danger-soft px-3 py-2 text-xs font-medium text-danger-strong">
              <WifiOff className="h-3.5 w-3.5 shrink-0" />
              <span>服务暂未连接</span>
            </div>
          ) : null}

          {authStatus?.user ? (
            <AccountMenu
              username={authStatus.user.username}
              isAdmin={isAdmin}
              expiringCount={expiringCount}
              onOpenInventory={() => openPanelFromAccountMenu("inventory")}
              onOpenSettings={() => openPanelFromAccountMenu("settings")}
              onOpenAdmin={() => openPanelFromAccountMenu("admin")}
              onLogout={() => {
                setMobileDrawerOpen(false);
                void onLogout();
              }}
            />
          ) : null}
        </div>
      </>
    );
  }

  return (
    <div
      data-testid="app-shell"
      className="flex h-[100dvh] flex-col bg-canvas text-ink md:flex-row"
    >
      {/* Desktop collapsible sidebar (default expanded on wide screen) */}
      {!sidebarCollapsed ? (
        <aside
          aria-label="侧边栏"
          className="hidden w-[260px] shrink-0 flex-col border-r border-line/70 bg-sidebar md:flex"
        >
          {renderSidebarInner(false)}
        </aside>
      ) : null}

      {/* Mobile slide-over drawer (default closed on narrow screen) */}
      {mobileDrawerOpen ? (
        <div
          className="fixed inset-0 z-40 flex md:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="侧边栏抽屉"
        >
          <button
            type="button"
            aria-label="关闭抽屉"
            onClick={() => setMobileDrawerOpen(false)}
            className="fixed inset-0 bg-black/45 backdrop-blur-[1px] animate-fade-in"
          />
          <div className="relative z-10 flex h-full w-[82vw] max-w-[300px] flex-col border-r border-line/70 bg-sidebar shadow-pop animate-slide-in-left">
            {renderSidebarInner(true)}
          </div>
        </div>
      ) : null}

      {/* Single primary stage: ChatView */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ChatView
          apiKeyConfigured={aiReady}
          userProfile={userProfile}
          inventoryItems={inventoryItems}
          expiringCount={expiringCount}
          username={authStatus?.user?.username}
          isAdmin={isAdmin}
          serverOnline={serverOnline}
          forceShowOnboarding={forceShowOnboarding}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={toggleSidebar}
          onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
          onCompleteOnboarding={onCompleteOnboarding}
          onSkipOnboarding={onSkipOnboarding}
          onOpenAdmin={() => onOpenPanel("admin")}
          onOpenInventory={() => onOpenPanel("inventory")}
          onDataMutated={onDataMutated}
        />
      </main>

      {/* DeepSeek-style centered overlay modals for Inventory / Settings / Admin */}
      {activePanel ? (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              if (activePanel === "inventory" && inventorySubModalOpen) return;
              onClosePanel();
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={
              activePanel === "inventory"
                ? "食材库存"
                : activePanel === "settings"
                  ? "系统设置"
                  : "管理员轻运维后台"
            }
            className={`modal-panel ${
              activePanel === "settings"
                ? "md:h-[min(680px,86vh)] md:max-w-2xl"
                : "h-[92dvh] md:h-[min(780px,88vh)] md:max-w-4xl"
            }`}
          >
            <div className="modal-handle" />
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center p-8 text-[13px] text-ink-3">
                  正在加载…
                </div>
              }
            >
              {activePanel === "inventory" ? (
                <InventoryView
                  onClose={onClosePanel}
                  onDataMutated={onDataMutated}
                  onSubModalOpenChange={setInventorySubModalOpen}
                  autoOpenReceiptModal={openReceiptOnInventory}
                  onAutoOpenReceiptConsumed={onAutoOpenReceiptConsumed}
                />
              ) : activePanel === "settings" ? (
                <ProfileSettingsView
                  initialTab={settingsInitialTab}
                  onClose={onClosePanel}
                  onReplayOnboarding={onReplayOnboarding}
                />
              ) : activePanel === "admin" && isAdmin && authStatus?.user ? (
                <AdminView
                  currentUserId={authStatus.user.id}
                  onClose={onClosePanel}
                  onAdminDataUpdated={onDataMutated}
                />
              ) : null}
            </Suspense>
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface AccountMenuProps {
  username: string;
  isAdmin: boolean;
  expiringCount: number;
  onOpenInventory: () => void;
  onOpenSettings: () => void;
  onOpenAdmin: () => void;
  onLogout: () => void;
}

function AccountMenu({
  username,
  isAdmin,
  expiringCount,
  onOpenInventory,
  onOpenSettings,
  onOpenAdmin,
  onLogout,
}: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      {open ? (
        <div
          role="menu"
          aria-label="账号与功能菜单"
          className="popover absolute right-0 bottom-full left-0 mb-2"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onOpenInventory();
            }}
            className="menu-item justify-between"
          >
            <span className="flex items-center gap-2.5">
              <Refrigerator
                className="h-4 w-4 text-ink-2"
                strokeWidth={1.75}
              />
              <span>食材库存</span>
            </span>
            {expiringCount > 0 ? (
              <span className="badge badge-warn tabular-nums">
                {expiringCount} 临期
              </span>
            ) : null}
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
            className="menu-item"
          >
            <Settings className="h-4 w-4 text-ink-2" strokeWidth={1.75} />
            <span>系统设置</span>
          </button>

          {isAdmin ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenAdmin();
              }}
              className="menu-item"
            >
              <ShieldCheck
                className="h-4 w-4 text-ink-2"
                strokeWidth={1.75}
              />
              <span>管理后台</span>
            </button>
          ) : null}

          <div className="menu-sep" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
            className="menu-item menu-item-danger"
          >
            <LogOut className="h-4 w-4" strokeWidth={1.75} />
            <span>退出登录</span>
          </button>
        </div>
      ) : null}

      <button
        type="button"
        data-testid="account-menu-trigger"
        aria-label="账号与设置菜单"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
          open ? "bg-hover" : "hover:bg-hover/70"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="relative">
            <Avatar name={username} />
            {expiringCount > 0 ? (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-sidebar bg-warn"
              />
            ) : null}
          </div>
          <div className="min-w-0 leading-tight">
            <p className="truncate text-[13.5px] font-medium text-ink">
              {username}
            </p>
            {isAdmin ? (
              <p className="text-[11px] text-ink-3">管理员</p>
            ) : null}
          </div>
        </div>
        <MoreHorizontal
          className="h-4 w-4 shrink-0 text-ink-3"
          strokeWidth={1.8}
        />
      </button>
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
