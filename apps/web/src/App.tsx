import { useCallback, useEffect, useState } from "react";
import {
  ChefHat,
  LogOut,
  MessageSquareHeart,
  Refrigerator,
  ShieldCheck,
  UserRoundCog,
  Wifi,
  WifiOff,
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
      <div className="flex min-h-full items-center justify-center bg-[#FAF8F5] p-6">
        <p className="text-sm text-stone-500">正在连接 AgentMeal 服务...</p>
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

  return (
    <div className="flex h-full flex-col bg-[#FAF8F5] text-stone-900 md:flex-row">
      {/* Desktop sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-stone-200 bg-white md:flex">
        <div className="flex items-center gap-2.5 border-b border-stone-100 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-600 text-white shadow-xs">
            <ChefHat className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-sm font-bold tracking-tight text-stone-900">
              AgentMeal
            </h1>
            <p className="text-[11px] text-stone-500">本地饮食决策助手</p>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = effectiveTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center justify-between rounded-xl px-3.5 py-2.5 text-sm font-medium transition ${
                  active
                    ? "bg-amber-50 text-amber-900"
                    : "text-stone-600 hover:bg-stone-50 hover:text-stone-900"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon
                    className={`h-4 w-4 ${active ? "text-amber-600" : "text-stone-400"}`}
                  />
                  {item.label}
                </span>
                {item.badge ? (
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                    {item.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-stone-100 p-4 text-xs">
          <div className="flex items-center gap-2">
            {serverOnline === false ? (
              <>
                <WifiOff className="h-3.5 w-3.5 text-rose-500" />
                <span className="text-rose-700">本地服务未连接</span>
              </>
            ) : (
              <>
                <Wifi className="h-3.5 w-3.5 text-emerald-600" />
                <span className="text-stone-600">
                  {serverOnline === null ? "正在检查连接..." : "本地服务已连接"}
                </span>
              </>
            )}
          </div>
          {providerSettings ? (
            <p className="mt-1.5 truncate text-[11px] text-stone-500">
              模型：{providerSettings.chatModel} ·{" "}
              {providerSettings.quota?.source === "personal_key"
                ? "个人 Key"
                : providerSettings.quota?.source === "shared_quota"
                  ? "共享配额"
                  : "未配置 Key"}
            </p>
          ) : null}
          {authStatus?.user ? (
            <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-stone-100 pt-2.5">
              <span className="truncate text-[11px] font-medium text-stone-700">
                {authStatus.user.username}
                {authStatus.user.role === "admin" ? "（管理员）" : ""}
              </span>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-medium text-stone-700 transition hover:bg-stone-100"
              >
                <LogOut className="h-3 w-3" />
                退出
              </button>
            </div>
          ) : null}
        </div>
      </aside>

      {/* Mobile top header */}
      <header className="flex items-center justify-between border-b border-stone-200 bg-white px-4 py-2.5 md:hidden">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-600 text-white">
            <ChefHat className="h-4 w-4" />
          </div>
          <span className="text-sm font-bold text-stone-900">AgentMeal</span>
        </div>
        <div className="flex items-center gap-1.5 text-xs">
          {authStatus?.user ? (
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1 rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-stone-700"
            >
              <LogOut className="h-3 w-3" />
              退出
            </button>
          ) : null}
          {serverOnline === false ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-rose-700">
              <WifiOff className="h-3 w-3" />
              未连接
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-700">
              <Wifi className="h-3 w-3" />
              {providerSettings?.chatModel ?? "本地在线"}
            </span>
          )}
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
        className={`grid border-t border-stone-200 bg-white pb-[env(safe-area-inset-bottom)] md:hidden ${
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
              className={`relative flex min-h-[54px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition ${
                active ? "text-amber-700" : "text-stone-500"
              }`}
            >
              <Icon className="h-5 w-5" />
              <span>{item.label}</span>
              {item.badge ? (
                <span className="absolute top-1.5 right-[calc(50%-20px)] rounded-full bg-rose-600 px-1.5 text-[10px] font-semibold text-white">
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
