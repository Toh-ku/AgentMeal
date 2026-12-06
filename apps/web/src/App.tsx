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
  ProviderSettingsView,
} from "@agent-meal/protocol";
import { api, setUnauthorizedHandler } from "./lib/api";
import { getDaysRemaining } from "./lib/format";
import { AuthGate } from "./components/AuthGate";
import { AdminView } from "./views/AdminView";
import { ChatView } from "./views/ChatView";
import { InventoryView } from "./views/InventoryView";
import { ProfileSettingsView } from "./views/ProfileSettingsView";

type TabId = "chat" | "inventory" | "profile" | "admin";

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>("chat");
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatusView | null>(null);
  const [providerSettings, setProviderSettings] =
    useState<ProviderSettingsView | null>(null);
  const [expiringCount, setExpiringCount] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);

  const refreshGlobalStatus = useCallback(async () => {
    try {
      await api.getHealth();
      setServerOnline(true);
      const auth = await api.getAuthStatus();
      setAuthStatus(auth);
      if (!auth.authenticated) {
        return;
      }
      const [settings, items] = await Promise.all([
        api.getProviderSettings(),
        api.listInventory(),
      ]);
      setProviderSettings(settings);
      setExpiringCount(countExpiring(items));
    } catch {
      setServerOnline(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthStatus((prev) => ({
        authenticated: false,
        bootstrapRequired: prev?.bootstrapRequired ?? false,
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

  async function handleLogout() {
    try {
      const next = await api.logout();
      setAuthStatus(next);
    } catch {
      setAuthStatus({
        authenticated: false,
        bootstrapRequired: false,
        user: null,
      });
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
        bootstrapRequired={authStatus.bootstrapRequired}
        onAuthenticated={(next) => {
          setAuthStatus(next);
          setRefreshToken((n) => n + 1);
        }}
      />
    );
  }

  const aiReady = Boolean(
    providerSettings?.apiKeyConfigured ||
      providerSettings?.quota?.source === "shared_quota",
  );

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

  const keySourceLabel =
    providerSettings?.quota?.source === "personal_key"
      ? "个人 Key"
      : providerSettings?.quota?.source === "shared_quota"
        ? "共享配额"
        : "未配置 Key";

  return (
    <div className="flex h-full flex-col bg-canvas text-ink md:flex-row">
      {/* Desktop sidebar */}
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-subtle md:flex">
        <div className="flex h-14 items-center gap-2.5 px-4">
          <LogoMark />
          <div className="min-w-0 leading-tight">
            <p className="text-[13px] font-semibold tracking-tight text-ink">
              AgentMeal
            </p>
            <p className="truncate text-[11px] text-ink-3">本地饮食决策助手</p>
          </div>
        </div>

        <nav className="flex-1 space-y-0.5 px-2 py-2">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = effectiveTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                aria-current={active ? "page" : undefined}
                className={`flex h-8 w-full cursor-pointer items-center justify-between rounded-md px-2.5 text-[13px] transition-colors ${
                  active
                    ? "bg-hover font-medium text-ink"
                    : "text-ink-2 hover:bg-muted hover:text-ink"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon
                    className={`h-4 w-4 ${active ? "text-ink" : "text-ink-3"}`}
                    strokeWidth={1.75}
                  />
                  {item.label}
                </span>
                {item.badge ? (
                  <span className="badge badge-warn tabular-nums">
                    {item.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <div className="space-y-3 border-t border-line px-4 py-3.5 text-xs">
          <div>
            <div className="flex items-center gap-2">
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
            </div>
            {providerSettings ? (
              <p className="mt-1 truncate pl-3.5 text-[11px] text-ink-3">
                模型：{providerSettings.chatModel} · {keySourceLabel}
              </p>
            ) : null}
          </div>

          {authStatus?.user ? (
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Avatar name={authStatus.user.username} />
                <span className="truncate text-[12px] font-medium text-ink">
                  {authStatus.user.username}
                  {authStatus.user.role === "admin" ? (
                    <span className="ml-1 font-normal text-ink-3">
                      （管理员）
                    </span>
                  ) : null}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="btn btn-ghost btn-sm"
              >
                <LogOut className="h-3.5 w-3.5" />
                退出
              </button>
            </div>
          ) : null}
        </div>
      </aside>

      {/* Mobile top header */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-line bg-canvas px-4 md:hidden">
        <div className="flex items-center gap-2">
          <LogoMark />
          <span className="text-[13px] font-semibold tracking-tight text-ink">
            AgentMeal
          </span>
        </div>
        <div className="flex items-center gap-1">
          <span className="inline-flex max-w-[9rem] items-center gap-1.5 truncate px-1.5 text-[11px] text-ink-3">
            <StatusDot online={serverOnline} />
            <span className="truncate">
              {serverOnline === false
                ? "未连接"
                : (providerSettings?.chatModel ?? "本地在线")}
            </span>
          </span>
          {authStatus?.user ? (
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="btn btn-ghost btn-sm"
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
            onGoToSettings={() => setActiveTab("profile")}
            onDataMutated={handleDataMutated}
          />
        ) : effectiveTab === "inventory" ? (
          <InventoryView onDataMutated={handleDataMutated} />
        ) : effectiveTab === "admin" && isAdmin && authStatus?.user ? (
          <AdminView
            currentUserId={authStatus.user.id}
            onSharedSettingsUpdated={handleDataMutated}
          />
        ) : (
          <ProfileSettingsView onSettingsUpdated={handleDataMutated} />
        )}
      </main>

      {/* Mobile bottom tab bar */}
      <nav
        className={`grid shrink-0 border-t border-line bg-canvas/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden ${
          navItems.length === 4 ? "grid-cols-4" : "grid-cols-3"
        }`}
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = effectiveTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              aria-current={active ? "page" : undefined}
              className={`relative flex min-h-[52px] cursor-pointer flex-col items-center justify-center gap-0.5 text-[10px] transition-colors ${
                active ? "font-medium text-ink" : "text-ink-3"
              }`}
            >
              <Icon className="h-5 w-5" strokeWidth={active ? 2 : 1.75} />
              <span>{item.label}</span>
              {item.badge ? (
                <span className="absolute top-1.5 right-[calc(50%-18px)] flex h-4 min-w-4 items-center justify-center rounded-full bg-warn px-1 text-[9px] font-semibold text-white tabular-nums">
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
  const box = size === "lg" ? "h-9 w-9 rounded-lg" : "h-6 w-6 rounded-md";
  const icon = size === "lg" ? "h-5 w-5" : "h-3.5 w-3.5";
  return (
    <div
      className={`flex shrink-0 items-center justify-center bg-ink text-white ${box}`}
    >
      <ChefHat className={icon} strokeWidth={2} />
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
  let count = 0;
  for (const item of items) {
    if (item.status === "consumed" || item.status === "discarded") continue;
    const days = getDaysRemaining(item.expiresAt);
    if (days !== null && days <= 3) {
      count += 1;
    }
  }
  return count;
}
