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
      <div className="flex h-full items-center justify-center bg-canvas text-[13px] text-ink-3">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载管理后台...
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-canvas">
      <div className="page max-w-5xl">
        {/* Header */}
        <div className="page-header">
          <div>
            <h2 className="page-title">管理员轻运维后台</h2>
            <p className="page-desc">
              统一管理邀请码、共享模型 Key、用户每日配额与 MiniPC 本地目录占用。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="btn btn-secondary"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新统计
          </button>
        </div>

        {/* Mobile quick-jump anchor bar */}
        <div className="no-scrollbar sticky top-0 z-20 -mx-4 mb-5 flex items-center gap-1.5 overflow-x-auto border-y border-line bg-canvas/95 px-4 py-2 backdrop-blur-md md:hidden">
          {[
            { id: "admin-overview", label: "概览" },
            { id: "admin-shared", label: "共享 Key" },
            { id: "admin-invites", label: "邀请码" },
            { id: "admin-users", label: "用户列表" },
          ].map((nav) => (
            <button
              key={nav.id}
              type="button"
              onClick={() =>
                document
                  .getElementById(nav.id)
                  ?.scrollIntoView({ behavior: "smooth", block: "start" })
              }
              className="h-8 shrink-0 cursor-pointer rounded-full border border-line bg-subtle px-3 text-xs font-medium text-ink-2 transition-colors active:bg-muted"
            >
              {nav.label}
            </button>
          ))}
        </div>

        {toastMsg ? (
          <div className="notice notice-ok mb-5 text-xs font-medium">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {errorMsg ? (
          <div className="notice notice-danger mb-5 text-xs">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        <div className="space-y-6">
          {/* Section 1: Overview stats */}
          {overview ? (
            <div id="admin-overview" className="grid scroll-mt-14 grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="card card-pad">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <Users className="h-3.5 w-3.5" strokeWidth={1.75} />
                  活跃 / 总用户
                </div>
                <p className="stat-value mt-2">
                  {overview.activeUsers} / {overview.totalUsers}
                </p>
              </div>
              <div className="card card-pad">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <Ticket className="h-3.5 w-3.5" strokeWidth={1.75} />
                  有效邀请码
                </div>
                <p className="stat-value mt-2">{overview.activeInvites}</p>
              </div>
              <div className="card card-pad">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <HardDrive className="h-3.5 w-3.5" strokeWidth={1.75} />
                  租户磁盘总占用
                </div>
                <p className="stat-value mt-2">
                  {formatBytes(overview.totalStorageBytes)}
                </p>
              </div>
              <div className="card card-pad">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} />
                  今日共享调用
                </div>
                <p className="stat-value mt-2 text-sm">
                  对话 {overview.todaySharedChatUsed} · 小票{" "}
                  {overview.todaySharedVisionUsed}
                </p>
              </div>
            </div>
          ) : null}

          {/* Section 2: Shared Provider Key */}
          <section id="admin-shared" className="card card-pad scroll-mt-14 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="section-title">
                  管理员共享模型 Key（供未填个人 Key 的受邀用户使用）
                </h3>
                <p className="section-desc">
                  写入主机根目录 secrets.json（权限 0600），普通用户完全不可见。
                </p>
              </div>
              <span
                className={`badge ${
                  sharedView?.apiKeyConfigured ? "badge-ok" : "badge-warn"
                }`}
              >
                {sharedView?.apiKeyConfigured
                  ? `已配置 (${sharedView.apiKeyMasked ?? "***"})`
                  : "未配置共享 Key"}
              </span>
            </div>

            <form
              onSubmit={(e) => void handleSaveSharedProvider(e)}
              className="grid gap-3.5 sm:grid-cols-2"
            >
              <div>
                <label className="label">共享 Provider</label>
                <select
                  value={providerKind}
                  onChange={(e) =>
                    setProviderKind(e.target.value as ProviderKind)
                  }
                  className="input text-base md:text-xs"
                >
                  {(Object.keys(PROVIDER_LABELS) as ProviderKind[]).map((k) => (
                    <option key={k} value={k}>
                      {PROVIDER_LABELS[k]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label">自定义 Base URL（可选）</label>
                <input
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.deepseek.com"
                  className="input text-base md:text-xs"
                />
              </div>
              <div>
                <label className="label">共享对话模型（chatModel）</label>
                <input
                  type="text"
                  required
                  value={chatModel}
                  onChange={(e) => setChatModel(e.target.value)}
                  className="input font-mono text-base md:text-xs"
                />
              </div>
              <div>
                <label className="label">共享小票视觉模型（visionModel）</label>
                <input
                  type="text"
                  required
                  value={visionModel}
                  onChange={(e) => setVisionModel(e.target.value)}
                  className="input font-mono text-base md:text-xs"
                />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="admin-shared-api-key" className="label">
                  共享 API Key（只写提交，留空保持当前密钥不变）
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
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
                    className="input min-w-0 flex-1 font-mono text-base md:text-xs"
                  />
                  <button
                    type="submit"
                    disabled={savingShared}
                    className="btn btn-primary w-full px-4 sm:w-auto md:h-9"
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
          <section id="admin-invites" className="card card-pad scroll-mt-14 space-y-4">
            <div>
              <h3 className="section-title">邀请码管理</h3>
              <p className="section-desc">
                生成一次性或限次邀请码，复制注册链接发送给亲友即可自助注册。
              </p>
            </div>

            <form
              onSubmit={(e) => void handleCreateInvite(e)}
              className="grid grid-cols-2 gap-2.5 sm:grid-cols-6"
            >
              <div>
                <label htmlFor="invite-max-uses" className="label">
                  可用次数
                </label>
                <input
                  id="invite-max-uses"
                  type="number"
                  min={1}
                  max={1000}
                  value={maxUses}
                  onChange={(e) => setMaxUses(e.target.value)}
                  className="input h-10 text-base tabular-nums md:h-8 md:text-xs"
                />
              </div>
              <div>
                <label htmlFor="invite-expire-days" className="label">
                  有效天数（留空不过期）
                </label>
                <input
                  id="invite-expire-days"
                  type="number"
                  min={1}
                  max={365}
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                  className="input h-10 text-base tabular-nums md:h-8 md:text-xs"
                />
              </div>
              <div className="col-span-2 sm:col-span-3">
                <label htmlFor="invite-note" className="label">
                  备注（可选）
                </label>
                <input
                  id="invite-note"
                  type="text"
                  value={inviteNote}
                  onChange={(e) => setInviteNote(e.target.value)}
                  placeholder="例如：家人群 / 朋友试用"
                  className="input h-10 text-base md:h-8 md:text-xs"
                />
              </div>
              <div className="col-span-2 flex items-end sm:col-span-1">
                <button
                  type="submit"
                  disabled={creatingInvite}
                  className="btn btn-primary w-full"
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
              <p className="py-4 text-center text-xs text-ink-3">
                暂无邀请码，点击上方按钮生成
              </p>
            ) : (
              <div className="divide-y divide-line rounded-lg border border-line">
                {invites.map((inv) => {
                  const exhausted = inv.usedCount >= inv.maxUses;
                  const revoked = inv.revokedAt !== null;
                  const expired =
                    inv.expiresAt !== null &&
                    Date.parse(inv.expiresAt) <= Date.now();
                  const usable = !exhausted && !revoked && !expired;

                  return (
                    <div
                      key={inv.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 text-xs"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="rounded border border-line bg-subtle px-2 py-0.5 font-mono font-semibold text-ink">
                            {inv.code}
                          </code>
                          <span
                            className={`badge ${usable ? "badge-ok" : ""}`}
                          >
                            {revoked
                              ? "已吊销"
                              : exhausted
                                ? "已用完"
                                : expired
                                  ? "已过期"
                                  : "可用"}
                          </span>
                          <span className="text-ink-2 tabular-nums">
                            已用 {inv.usedCount} / {inv.maxUses}
                          </span>
                          {inv.expiresAt ? (
                            <span className="text-ink-3 tabular-nums">
                              截止 {formatDateShort(inv.expiresAt)}
                            </span>
                          ) : null}
                        </div>
                        {inv.note ? (
                          <p className="text-[11px] text-ink-3">
                            备注：{inv.note}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {usable ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyInviteLink(inv.code)
                              }
                              className="btn btn-secondary btn-sm"
                            >
                              <Copy className="h-3 w-3" />
                              复制注册链接
                            </button>
                            <button
                              type="button"
                              disabled={busyInviteId === inv.id}
                              onClick={() => void handleRevokeInvite(inv.id)}
                              className="btn btn-danger btn-sm"
                            >
                              <Ban className="h-3 w-3" />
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
          <section id="admin-users" className="card card-pad scroll-mt-14 space-y-4">
            <div>
              <h3 className="section-title">用户列表、磁盘占用与每日配额</h3>
              <p className="section-desc">
                每位用户独占独立物理目录；禁用账号会即时吊销其所有活跃会话并释放句柄。
              </p>
            </div>

            <div className="divide-y divide-line rounded-lg border border-line">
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
                    className="flex flex-col gap-3 px-4 py-3.5 text-xs md:flex-row md:flex-wrap md:items-center md:justify-between"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-semibold text-ink">
                          {u.username}
                        </span>
                        <span
                          className={`badge ${
                            u.role === "admin" ? "badge-accent" : ""
                          }`}
                        >
                          {u.role === "admin" ? "管理员" : "用户"}
                        </span>
                        <span
                          className={`badge ${
                            u.status === "active"
                              ? "badge-ok"
                              : "badge-danger"
                          }`}
                        >
                          {u.status === "active" ? "正常" : "已禁用"}
                        </span>
                        {u.hasPersonalApiKey ? (
                          <span className="badge badge-info">个人 BYOK</span>
                        ) : null}
                      </div>
                      <p className="text-[11px] text-ink-3 tabular-nums">
                        目录占用：{formatBytes(u.storageBytes)} · 今日共享消耗：对话{" "}
                        {u.todayChatUsed}/{u.dailyChatQuota}，小票{" "}
                        {u.todayVisionUsed}/{u.dailyVisionQuota} · 创建于{" "}
                        {formatDateShort(u.createdAt)}
                      </p>
                    </div>

                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                      <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 text-[11px] text-ink-3">
                            对话限额
                          </span>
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
                            className="input h-9 flex-1 px-2 text-base tabular-nums sm:w-16 sm:flex-none md:h-7 md:text-xs"
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 text-[11px] text-ink-3">
                            小票限额
                          </span>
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
                            className="input h-9 flex-1 px-2 text-base tabular-nums sm:w-16 sm:flex-none md:h-7 md:text-xs"
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
                        <button
                          type="button"
                          disabled={busyUserId === u.id}
                          onClick={() => void handleSaveUserQuota(u.id)}
                          className="btn btn-secondary btn-sm w-full sm:w-auto"
                        >
                          保存配额
                        </button>
                        <button
                          type="button"
                          disabled={isSelf || busyUserId === u.id}
                          onClick={() => void handleToggleUserStatus(u)}
                          className={`btn btn-sm w-full sm:w-auto ${
                            u.status === "active"
                              ? "btn-danger"
                              : "btn-secondary text-ok"
                          }`}
                        >
                          {u.status === "active" ? "禁用" : "恢复"}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
