import { useCallback, useEffect, useState } from "react";
import {
  ChefHat,
  LogOut,
  MessageSquareHeart,
  Refrigerator,
  ShieldCheck,
  UserRoundCog,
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
import { AuthGate } from "./components/AuthGate";
import type { OnboardingFinishAction } from "./components/OnboardingGuide";
import { AdminView } from "./views/AdminView";
import { ChatView } from "./views/ChatView";
import { InventoryView } from "./views/InventoryView";
import { ProfileSettingsView } from "./views/ProfileSettingsView";

type TabId = "chat" | "inventory" | "profile" | "admin";

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>("chat");
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatusView | null>(null);
  const [llmGatewayReady, setLlmGatewayReady] = useState<boolean>(true);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [expiringCount, setExpiringCount] = useState(0);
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
        setExpiringCount(0);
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
      setExpiringCount(countExpiring(items));
      setUserProfile(profile);
    } catch {
      setServerOnline(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUserProfile(null);
      setLlmGatewayReady(true);
      setExpiringCount(0);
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
      setExpiringCount(0);
      setOpenReceiptOnInventory(false);
      setForceShowOnboarding(false);
      setActiveTab("chat");
    }
  }

  if (authStatus === null && serverOnline !== false) {
    return (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 bg-subtle p-6">
        <LogoMark size="lg" />
        <p className="text-[13px] text-ink-3">正在连接 AgentMeal 服务...</p>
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

function AuthenticatedAppShell({
  effectiveTab,
  navItems,
  serverOnline,
  authStatus,
  aiReady,
  userProfile,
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
  const { anyStreaming } = useChatRunStore();

  return (
    <div className="flex h-[100dvh] flex-col bg-canvas text-ink md:flex-row">
      {/* Desktop sidebar (ChatGPT 260px #f9f9f9 rail) */}
      <aside className="hidden w-[260px] shrink-0 flex-col border-r border-line bg-subtle md:flex">
        <div className="flex h-14 items-center gap-2.5 px-4">
          <LogoMark />
          <p className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
            AgentMeal
          </p>
        </div>

        <nav className="flex-1 space-y-0.5 px-2.5 py-2">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = effectiveTab === item.id;
            const showStreamingDot = item.id === "chat" && anyStreaming && !active;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={active ? "page" : undefined}
                className={`flex h-10 w-full cursor-pointer items-center justify-between rounded-xl px-3 text-[14px] transition-colors ${
                  active
                    ? "bg-hover font-medium text-ink"
                    : "text-ink-2 hover:bg-muted hover:text-ink"
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon
                    className={`h-[18px] w-[18px] ${active ? "text-ink" : "text-ink-2"}`}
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

        <div className="space-y-1.5 border-t border-line/80 p-2.5">
          <div className="flex items-center justify-between px-2.5 py-1 text-[11.5px] text-ink-3">
            <span className="flex items-center gap-2">
              <StatusDot online={serverOnline} />
              <span
                className={
                  serverOnline === false ? "text-danger-strong" : "text-ink-2"
                }
              >
                {serverOnline === false
                  ? "本地服务未连接"
                  : serverOnline === null
                    ? "正在检查连接..."
                    : "本地服务已连接"}
              </span>
            </span>
          </div>

          {authStatus?.user ? (
            <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 transition-colors hover:bg-muted">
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
                onClick={() => void onLogout()}
                className="btn btn-ghost h-8 px-2.5 text-xs text-ink-3 hover:text-ink"
              >
                <LogOut className="h-3.5 w-3.5" />
                退出
              </button>
            </div>
          ) : null}
        </div>
      </aside>

      {/* Mobile top header (ChatGPT airy mobile bar) */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-line/70 bg-canvas/95 px-4 backdrop-blur-md md:hidden">
        <div className="flex items-center gap-2">
          <LogoMark />
          <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">
            AgentMeal
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {serverOnline === false ? (
            <span className="badge badge-danger">未连接</span>
          ) : (
            <StatusDot online={serverOnline} />
          )}
          {authStatus?.user ? (
            <button
              type="button"
              onClick={() => void onLogout()}
              className="btn btn-ghost h-8 px-2.5 text-xs text-ink-2"
            >
              <LogOut className="h-3.5 w-3.5" />
              退出
            </button>
          ) : null}
        </div>
      </header>

      {/* Main content */}
      <main className="min-h-0 flex-1 overflow-hidden">
        {effectiveTab === "chat" ? (
          <ChatView
            apiKeyConfigured={aiReady}
            userProfile={userProfile}
            username={authStatus?.user?.username}
            isAdmin={isAdmin}
            forceShowOnboarding={forceShowOnboarding}
            onCompleteOnboarding={onCompleteOnboarding}
            onSkipOnboarding={onSkipOnboarding}
            onGoToSettings={() => onSelectTab("admin")}
            onGoToInventory={() => onSelectTab("inventory")}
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
      </main>

      {/* Mobile bottom tab bar */}
      <nav
        className={`grid shrink-0 border-t border-line bg-canvas/95 px-1 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden ${
          navItems.length === 4 ? "grid-cols-4" : "grid-cols-3"
        }`}
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = effectiveTab === item.id;
          const showStreamingDot = item.id === "chat" && anyStreaming && !active;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={active ? "page" : undefined}
              className={`relative flex min-h-[56px] cursor-pointer flex-col items-center justify-center gap-0.5 text-[11px] transition-transform active:scale-95 ${
                active ? "font-semibold text-ink" : "text-ink-3"
              }`}
            >
              <span
                className={`flex h-7 w-12 items-center justify-center rounded-full transition-colors ${
                  active ? "bg-muted" : ""
                }`}
              >
                <Icon className="h-[19px] w-[19px]" strokeWidth={active ? 2 : 1.75} />
              </span>
              <span>{item.label}</span>
              {showStreamingDot ? (
                <span
                  aria-label="后台生成中"
                  className="absolute top-2 right-[calc(50%-18px)] h-2 w-2 rounded-full bg-accent animate-pulse"
                />
              ) : item.badge ? (
                <span className="absolute top-1.5 right-[calc(50%-22px)] flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[9px] font-semibold text-white tabular-nums">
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
      className={`flex shrink-0 items-center justify-center rounded-full bg-ink text-white ${box}`}
    >
      <ChefHat className={icon} strokeWidth={1.9} />
    </div>
  );
}

function StatusDot({ online }: { online: boolean | null }) {
  const color =
    online === false ? "bg-danger-strong" : online === null ? "bg-ink-3" : "bg-ok";
  return (
    <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${color}`} />
  );
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-line bg-canvas text-[11px] font-semibold text-ink-2 uppercase">
      {name.slice(0, 1)}
    </span>
  );
}

function countExpiring(items: InventoryItem[]): number {
  const { expired, expiringSoon } = partitionExpiringItems(items);
  return expired.length + expiringSoon.length;
}
