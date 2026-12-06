import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Copy,
  HardDrive,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Ticket,
  Users,
} from "lucide-react";
import type {
  AdminOverview,
  AdminUserSummary,
  InviteCode,
  ProviderKind,
  ProviderSettingsView,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import { formatDateShort } from "../lib/format";

interface AdminViewProps {
  currentUserId: string;
  onSharedSettingsUpdated: () => void;
}

const PROVIDER_LABELS: Record<ProviderKind, string> = {
  deepseek: "DeepSeek（默认推荐）",
  openai_compatible: "OpenAI 兼容接口",
  gemini: "Google Gemini",
  anthropic: "Anthropic Claude",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AdminView({
  currentUserId,
  onSharedSettingsUpdated,
}: AdminViewProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [invites, setInvites] = useState<InviteCode[]>([]);
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [quotaDrafts, setQuotaDrafts] = useState<
    Record<string, { chat: string; vision: string }>
  >({});

  // Shared provider form
  const [sharedView, setSharedView] = useState<ProviderSettingsView | null>(
    null,
  );
  const [providerKind, setProviderKind] = useState<ProviderKind>("deepseek");
  const [baseUrl, setBaseUrl] = useState("");
  const [chatModel, setChatModel] = useState("deepseek-chat");
  const [visionModel, setVisionModel] = useState("deepseek-flash");
  const [sharedApiKey, setSharedApiKey] = useState("");
  const [savingShared, setSavingShared] = useState(false);

  // Create invite form
  const [maxUses, setMaxUses] = useState("1");
  const [expiresInDays, setExpiresInDays] = useState("7");
  const [inviteNote, setInviteNote] = useState("");
  const [creatingInvite, setCreatingInvite] = useState(false);

  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [busyInviteId, setBusyInviteId] = useState<string | null>(null);

  function showToast(msg: string) {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? null : cur));
    }, 3500);
  }

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [ov, invList, userList, shared] = await Promise.all([
        api.getAdminOverview(),
        api.listAdminInvites(),
        api.listAdminUsers(),
        api.getSharedProviderSettings(),
      ]);
      setOverview(ov);
      setInvites(invList);
      setUsers(userList);
      setQuotaDrafts(
        Object.fromEntries(
          userList.map((u) => [
            u.id,
            {
              chat: String(u.dailyChatQuota),
              vision: String(u.dailyVisionQuota),
            },
          ]),
        ),
      );
      setSharedView(shared);
      setProviderKind(shared.provider);
      setBaseUrl(shared.baseUrl ?? "");
      setChatModel(shared.chatModel);
      setVisionModel(shared.visionModel);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "加载管理后台数据失败。",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleSaveSharedProvider(e: React.FormEvent) {
    e.preventDefault();
    setSavingShared(true);
    setErrorMsg(null);
    try {
      const updated = await api.updateSharedProviderSettings({
        provider: providerKind,
        baseUrl: baseUrl.trim() || undefined,
        chatModel: chatModel.trim() || "deepseek-chat",
        visionModel: visionModel.trim() || "deepseek-flash",
        apiKey: sharedApiKey.trim() || undefined,
      });
      setSharedView(updated);
      setSharedApiKey("");
      onSharedSettingsUpdated();
      await loadAll();
      showToast("管理员共享模型配置已安全保存至 secrets.json");
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "保存共享模型配置失败。",
      );
    } finally {
      setSavingShared(false);
    }
  }

  async function handleCreateInvite(e: React.FormEvent) {
    e.preventDefault();
    setCreatingInvite(true);
    setErrorMsg(null);
    try {
      const parsedUses = Math.max(1, Number(maxUses) || 1);
      const parsedDays = expiresInDays.trim()
        ? Math.max(1, Number(expiresInDays) || 7)
        : null;
      const created = await api.createAdminInvite({
        maxUses: parsedUses,
        expiresInDays: parsedDays,
        note: inviteNote.trim() || null,
      });
      setInviteNote("");
      await loadAll();
      showToast(`已生成邀请码 ${created.code}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "生成邀请码失败。");
    } finally {
      setCreatingInvite(false);
    }
  }

  async function handleCopyInviteLink(code: string) {
    const url = `${window.location.origin}/?invite=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(url);
      showToast(`已复制注册链接（${code}）`);
    } catch {
      showToast(`注册链接：${url}`);
    }
  }

  async function handleRevokeInvite(inviteId: string) {
    setBusyInviteId(inviteId);
    setErrorMsg(null);
    try {
      await api.revokeAdminInvite(inviteId);
      await loadAll();
      showToast("已吊销该邀请码");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "吊销邀请码失败。");
    } finally {
      setBusyInviteId(null);
    }
  }

  async function handleSaveUserQuota(userId: string) {
    const draft = quotaDrafts[userId];
    if (!draft) return;
    setBusyUserId(userId);
    setErrorMsg(null);
    try {
      await api.updateAdminUser(userId, {
        dailyChatQuota: Math.max(0, Number(draft.chat) || 0),
        dailyVisionQuota: Math.max(0, Number(draft.vision) || 0),
      });
      await loadAll();
      showToast("用户每日配额已更新");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "更新配额失败。");
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleToggleUserStatus(user: AdminUserSummary) {
    setBusyUserId(user.id);
    setErrorMsg(null);
    const nextStatus = user.status === "active" ? "disabled" : "active";
    try {
      await api.updateAdminUser(user.id, { status: nextStatus });
      await loadAll();
      showToast(
        nextStatus === "disabled"
          ? `已禁用「${user.username}」并即时吊销其活跃会话`
          : `已恢复「${user.username}」账号`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "更新用户状态失败。");
    } finally {
      setBusyUserId(null);
    }
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-stone-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载管理后台...
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-[#FAF8F5]">
      <div className="mx-auto max-w-5xl space-y-5 p-4 sm:p-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-amber-600" />
              <h2 className="text-lg font-bold text-stone-900">
                管理员轻运维后台
              </h2>
            </div>
            <p className="text-xs text-stone-500">
              统一管理邀请码、共享模型 Key、用户每日配额与 MiniPC 本地目录占用。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新统计
          </button>
        </div>

        {toastMsg ? (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-800">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {errorMsg ? (
          <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {/* Section 1: Overview stats */}
        {overview ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center gap-1.5 text-xs text-stone-500">
                <Users className="h-3.5 w-3.5 text-amber-600" />
                活跃 / 总用户
              </div>
              <p className="mt-1.5 text-xl font-bold text-stone-900">
                {overview.activeUsers} / {overview.totalUsers}
              </p>
            </div>
            <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center gap-1.5 text-xs text-stone-500">
                <Ticket className="h-3.5 w-3.5 text-emerald-600" />
                有效邀请码
              </div>
              <p className="mt-1.5 text-xl font-bold text-stone-900">
                {overview.activeInvites}
              </p>
            </div>
            <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center gap-1.5 text-xs text-stone-500">
                <HardDrive className="h-3.5 w-3.5 text-sky-600" />
                租户磁盘总占用
              </div>
              <p className="mt-1.5 text-xl font-bold text-stone-900">
                {formatBytes(overview.totalStorageBytes)}
              </p>
            </div>
            <div className="rounded-2xl border border-stone-200 bg-white p-4 shadow-2xs">
              <div className="flex items-center gap-1.5 text-xs text-stone-500">
                <KeyRound className="h-3.5 w-3.5 text-amber-600" />
                今日共享调用
              </div>
              <p className="mt-1.5 text-sm font-bold text-stone-900">
                对话 {overview.todaySharedChatUsed} · 小票{" "}
                {overview.todaySharedVisionUsed}
              </p>
            </div>
          </div>
        ) : null}

        {/* Section 2: Shared Provider Key */}
        <section className="space-y-3.5 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-stone-900">
                管理员共享模型 Key（供未填个人 Key 的受邀用户使用）
              </h3>
              <p className="text-xs text-stone-500">
                写入主机根目录 secrets.json（权限 0600），普通用户完全不可见。
              </p>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                sharedView?.apiKeyConfigured
                  ? "bg-emerald-100 text-emerald-800"
                  : "bg-amber-100 text-amber-900"
              }`}
            >
              {sharedView?.apiKeyConfigured
                ? `已配置 (${sharedView.apiKeyMasked ?? "***"})`
                : "未配置共享 Key"}
            </span>
          </div>

          <form
            onSubmit={(e) => void handleSaveSharedProvider(e)}
            className="grid gap-3 sm:grid-cols-2"
          >
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                共享 Provider
              </label>
              <select
                value={providerKind}
                onChange={(e) =>
                  setProviderKind(e.target.value as ProviderKind)
                }
                className="w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
              >
                {(Object.keys(PROVIDER_LABELS) as ProviderKind[]).map((k) => (
                  <option key={k} value={k}>
                    {PROVIDER_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                自定义 Base URL（可选）
              </label>
              <input
                type="url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.deepseek.com"
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                共享对话模型（chatModel）
              </label>
              <input
                type="text"
                required
                value={chatModel}
                onChange={(e) => setChatModel(e.target.value)}
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">
                共享小票视觉模型（visionModel）
              </label>
              <input
                type="text"
                required
                value={visionModel}
                onChange={(e) => setVisionModel(e.target.value)}
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
              />
            </div>
            <div className="sm:col-span-2">
              <label
                htmlFor="admin-shared-api-key"
                className="mb-1 block text-xs font-medium text-stone-700"
              >
                共享 API Key（只写提交，留空保持当前密钥不变）
              </label>
              <div className="flex flex-wrap gap-2">
                <input
                  id="admin-shared-api-key"
                  type="password"
                  autoComplete="off"
                  value={sharedApiKey}
                  onChange={(e) => setSharedApiKey(e.target.value)}
                  placeholder={
                    sharedView?.apiKeyConfigured
                      ? `当前已保存：${sharedView.apiKeyMasked ?? "***"}`
                      : "sk-..."
                  }
                  className="min-w-[220px] flex-1 rounded-xl border border-stone-200 px-3 py-2 text-xs focus:border-amber-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={savingShared}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {savingShared ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  保存共享配置
                </button>
              </div>
            </div>
          </form>
        </section>

        {/* Section 3: Invite Codes */}
        <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div>
            <h3 className="text-sm font-bold text-stone-900">邀请码管理</h3>
            <p className="text-xs text-stone-500">
              生成一次性或限次邀请码，复制注册链接发送给亲友即可自助注册。
            </p>
          </div>

          <form
            onSubmit={(e) => void handleCreateInvite(e)}
            className="grid gap-2 sm:grid-cols-6"
          >
            <div>
              <label
                htmlFor="invite-max-uses"
                className="mb-1 block text-[11px] text-stone-600"
              >
                可用次数
              </label>
              <input
                id="invite-max-uses"
                type="number"
                min={1}
                max={1000}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="invite-expire-days"
                className="mb-1 block text-[11px] text-stone-600"
              >
                有效天数（留空不过期）
              </label>
              <input
                id="invite-expire-days"
                type="number"
                min={1}
                max={365}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs"
              />
            </div>
            <div className="sm:col-span-3">
              <label
                htmlFor="invite-note"
                className="mb-1 block text-[11px] text-stone-600"
              >
                备注（可选）
              </label>
              <input
                id="invite-note"
                type="text"
                value={inviteNote}
                onChange={(e) => setInviteNote(e.target.value)}
                placeholder="例如：家人群 / 朋友试用"
                className="w-full rounded-xl border border-stone-200 px-3 py-2 text-xs"
              />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={creatingInvite}
                className="inline-flex min-h-[38px] w-full items-center justify-center gap-1 rounded-xl bg-stone-900 px-3 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
              >
                {creatingInvite ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                生成邀请码
              </button>
            </div>
          </form>

          {invites.length === 0 ? (
            <p className="py-3 text-center text-xs text-stone-400">
              暂无邀请码，点击上方按钮生成
            </p>
          ) : (
            <div className="space-y-2">
              {invites.map((inv) => {
                const exhausted = inv.usedCount >= inv.maxUses;
                const revoked = inv.revokedAt !== null;
                const expired =
                  inv.expiresAt !== null && Date.parse(inv.expiresAt) <= Date.now();
                const usable = !exhausted && !revoked && !expired;

                return (
                  <div
                    key={inv.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200/80 bg-stone-50/70 px-3.5 py-2.5 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="rounded bg-white px-2 py-0.5 font-mono font-bold text-stone-900">
                          {inv.code}
                        </code>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            usable
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-stone-200 text-stone-600"
                          }`}
                        >
                          {revoked
                            ? "已吊销"
                            : exhausted
                              ? "已用完"
                              : expired
                                ? "已过期"
                                : "可用"}
                        </span>
                        <span className="text-stone-600">
                          已用 {inv.usedCount} / {inv.maxUses}
                        </span>
                        {inv.expiresAt ? (
                          <span className="text-stone-400">
                            截止 {formatDateShort(inv.expiresAt)}
                          </span>
                        ) : null}
                      </div>
                      {inv.note ? (
                        <p className="text-[11px] text-stone-500">
                          备注：{inv.note}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1.5">
                      {usable ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleCopyInviteLink(inv.code)}
                            className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50"
                          >
                            <Copy className="h-3.5 w-3.5" />
                            复制注册链接
                          </button>
                          <button
                            type="button"
                            disabled={busyInviteId === inv.id}
                            onClick={() => void handleRevokeInvite(inv.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40"
                          >
                            <Ban className="h-3.5 w-3.5" />
                            吊销
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 4: User Ops Table */}
        <section className="space-y-3.5 rounded-2xl border border-stone-200 bg-white p-5 shadow-2xs">
          <div>
            <h3 className="text-sm font-bold text-stone-900">
              用户列表、磁盘占用与每日配额
            </h3>
            <p className="text-xs text-stone-500">
              每位用户独占独立物理目录；禁用账号会即时吊销其所有活跃会话并释放句柄。
            </p>
          </div>

          <div className="space-y-2.5">
            {users.map((u) => {
              const draft = quotaDrafts[u.id] ?? {
                chat: String(u.dailyChatQuota),
                vision: String(u.dailyVisionQuota),
              };
              const isSelf = u.id === currentUserId;

              return (
                <div
                  key={u.id}
                  data-testid={`admin-user-row-${u.username}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200/80 p-3.5 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-stone-900">
                        {u.username}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          u.role === "admin"
                            ? "bg-amber-100 text-amber-900"
                            : "bg-stone-100 text-stone-700"
                        }`}
                      >
                        {u.role === "admin" ? "管理员" : "用户"}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          u.status === "active"
                            ? "bg-emerald-100 text-emerald-800"
                            : "bg-rose-100 text-rose-800"
                        }`}
                      >
                        {u.status === "active" ? "正常" : "已禁用"}
                      </span>
                      {u.hasPersonalApiKey ? (
                        <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-semibold text-sky-800">
                          个人 BYOK
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-stone-500">
                      目录占用：{formatBytes(u.storageBytes)} · 今日共享消耗：对话{" "}
                      {u.todayChatUsed}/{u.dailyChatQuota}，小票{" "}
                      {u.todayVisionUsed}/{u.dailyVisionQuota} · 创建于{" "}
                      {formatDateShort(u.createdAt)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1">
                      <span className="text-[11px] text-stone-500">对话限额</span>
                      <input
                        type="number"
                        min={0}
                        max={10000}
                        aria-label={`${u.username} 对话限额`}
                        value={draft.chat}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({
                            ...prev,
                            [u.id]: { ...draft, chat: e.target.value },
                          }))
                        }
                        className="w-16 rounded-lg border border-stone-200 px-2 py-1 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-[11px] text-stone-500">小票限额</span>
                      <input
                        type="number"
                        min={0}
                        max={1000}
                        aria-label={`${u.username} 小票限额`}
                        value={draft.vision}
                        onChange={(e) =>
                          setQuotaDrafts((prev) => ({
                            ...prev,
                            [u.id]: { ...draft, vision: e.target.value },
                          }))
                        }
                        className="w-16 rounded-lg border border-stone-200 px-2 py-1 text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={busyUserId === u.id}
                      onClick={() => void handleSaveUserQuota(u.id)}
                      className="rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-40"
                    >
                      保存配额
                    </button>
                    <button
                      type="button"
                      disabled={isSelf || busyUserId === u.id}
                      onClick={() => void handleToggleUserStatus(u)}
                      className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition disabled:opacity-40 ${
                        u.status === "active"
                          ? "border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
                          : "border border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                      }`}
                    >
                      {u.status === "active" ? "禁用" : "恢复"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
