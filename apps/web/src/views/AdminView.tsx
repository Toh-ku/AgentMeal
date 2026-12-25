import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Coins,
  Copy,
  HardDrive,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Ticket,
  Users,
} from "lucide-react";
import type {
  AdminOverview,
  AdminUserSummary,
  InviteCode,
} from "@agent-meal/protocol";
import { MobileSectionNav } from "../components/MobileSectionNav";
import { api } from "../lib/api";
import { formatCredits, getAvailableCredits } from "../lib/credits";
import { formatBytes, formatDateShort } from "../lib/format";
import { useToast } from "../lib/use-toast";

interface AdminViewProps {
  currentUserId: string;
  onAdminDataUpdated?: () => void;
}

interface CreditAdjustDraft {
  deltaCredits: string;
  reason: string;
}

export function AdminView({
  currentUserId,
  onAdminDataUpdated,
}: AdminViewProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { toastMsg, showToast } = useToast();

  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [invites, setInvites] = useState<InviteCode[]>([]);
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [creditDrafts, setCreditDrafts] = useState<
    Record<string, CreditAdjustDraft>
  >({});

  // Create invite form
  const [maxUses, setMaxUses] = useState("1");
  const [expiresInDays, setExpiresInDays] = useState("7");
  const [inviteNote, setInviteNote] = useState("");
  const [creatingInvite, setCreatingInvite] = useState(false);

  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [busyInviteId, setBusyInviteId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [ov, invList, userList] = await Promise.all([
        api.getAdminOverview(),
        api.listAdminInvites(),
        api.listAdminUsers(),
      ]);
      setOverview(ov);
      setInvites(invList);
      setUsers(userList);
      setCreditDrafts((prev) =>
        Object.fromEntries(
          userList.map((u) => [
            u.id,
            prev[u.id] ?? { deltaCredits: "1000", reason: "" },
          ]),
        ),
      );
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

  async function handleAdjustUserCredits(user: AdminUserSummary) {
    const draft = creditDrafts[user.id] ?? { deltaCredits: "", reason: "" };
    const deltaCredits = Math.trunc(Number(draft.deltaCredits));
    if (!Number.isFinite(deltaCredits) || deltaCredits === 0) {
      setErrorMsg(`「${user.username}」的调整额度必须为非 0 整数（正数充值，负数扣减）。`);
      return;
    }
    const reason = draft.reason.trim();
    if (!reason) {
      setErrorMsg(`请填写调整「${user.username}」额度的原因说明。`);
      return;
    }

    setBusyUserId(user.id);
    setErrorMsg(null);
    try {
      const updated = await api.adjustAdminUserCredits(user.id, {
        deltaCredits,
        reason,
      });
      setCreditDrafts((prev) => ({
        ...prev,
        [user.id]: { deltaCredits: "1000", reason: "" },
      }));
      await loadAll();
      onAdminDataUpdated?.();
      showToast(
        `已为「${user.username}」调整额度 ${deltaCredits > 0 ? `+${deltaCredits}` : deltaCredits}，当前总额度 ${formatCredits(updated.account.balanceCredits)}`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "调整用户额度失败。");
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
      onAdminDataUpdated?.();
      showToast(
        nextStatus === "disabled"
          ? `已禁用「${user.username}」并即时吊销其活跃会话与进行中任务`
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
              统一查看 LLM 网关状态、管理邀请码、用户 Token 额度与对象存储占用。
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

        <MobileSectionNav
          items={[
            { id: "admin-overview", label: "概览" },
            { id: "admin-gateway", label: "网关状态" },
            { id: "admin-invites", label: "邀请码" },
            { id: "admin-users", label: "用户与额度" },
          ]}
        />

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
            <div
              id="admin-overview"
              className="grid scroll-mt-14 grid-cols-2 gap-3 sm:grid-cols-4"
            >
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
                  小票原图总占用
                </div>
                <p className="stat-value mt-2">
                  {formatBytes(overview.totalStorageBytes)}
                </p>
              </div>
              <div className="card card-pad">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <Coins className="h-3.5 w-3.5" strokeWidth={1.75} />
                  全站累计消耗额度
                </div>
                <p
                  data-testid="admin-total-credits-consumed"
                  className="stat-value mt-2"
                >
                  {formatCredits(overview.totalCreditsConsumed)}
                </p>
              </div>
            </div>
          ) : null}

          {/* Section 2: LLM Gateway Status */}
          {overview ? (
            <section
              id="admin-gateway"
              data-testid="admin-gateway-status"
              className="card card-pad scroll-mt-14 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Server className="h-4 w-4 text-ink-3" strokeWidth={1.75} />
                  <h3 className="section-title">无状态 LLM 网关状态</h3>
                </div>
                <span
                  className={`badge ${
                    overview.llmGatewayConfigured ? "badge-ok" : "badge-warn"
                  }`}
                >
                  {overview.llmGatewayConfigured
                    ? "LLM Gateway 已连接就绪"
                    : "LLM Gateway 未就绪"}
                </span>
              </div>
              <p className="section-desc">
                对话推理、多模态小票识别与后台上下文压缩均由独立的 <code>llm-gateway</code>{" "}
                服务统一路由与熔断降级，API 密钥与厂商池通过服务端部署配置托管，不在前端或业务副本间明文透传。
              </p>
            </section>
          ) : null}

          {/* Section 3: Invite Codes */}
          <section
            id="admin-invites"
            className="card card-pad scroll-mt-14 space-y-4"
          >
            <div>
              <h3 className="section-title">邀请码管理</h3>
              <p className="section-desc">
                生成一次性或限次邀请码，复制注册链接发送给亲友即可自助注册（新账号自动获赠初始额度）。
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

          {/* Section 4: User Ops & Account Token Credits */}
          <section
            id="admin-users"
            className="card card-pad scroll-mt-14 space-y-4"
          >
            <div>
              <h3 className="section-title">
                用户列表、原图占用与账号 Token 额度管理
              </h3>
              <p className="section-desc">
                多租户业务数据通过 PostgreSQL RLS 按用户强隔离；调额直接写入账号额度账本，禁用账号会即时吊销其会话并取消进行中的后台任务。
              </p>
            </div>

            <div className="divide-y divide-line rounded-lg border border-line">
              {users.map((u) => {
                const draft = creditDrafts[u.id] ?? {
                  deltaCredits: "1000",
                  reason: "",
                };
                const availableCredits = getAvailableCredits(u);
                const isSelf = u.id === currentUserId;

                return (
                  <div
                    key={u.id}
                    data-testid={`admin-user-row-${u.username}`}
                    className="flex flex-col gap-3 px-4 py-3.5 text-xs lg:flex-row lg:flex-wrap lg:items-center lg:justify-between"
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
                      </div>
                      <p className="text-[11px] text-ink-3 tabular-nums">
                        可用额度：
                        <strong className="text-ink">
                          {formatCredits(availableCredits)}
                        </strong>{" "}
                        （总额 {formatCredits(u.balanceCredits)} · 冻结{" "}
                        {formatCredits(u.frozenCredits)}） · 原图占用：
                        {formatBytes(u.storageBytes)} · 创建于{" "}
                        {formatDateShort(u.createdAt)}
                      </p>
                    </div>

                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          type="number"
                          step={100}
                          aria-label={`${u.username} 调整额度`}
                          value={draft.deltaCredits}
                          onChange={(e) =>
                            setCreditDrafts((prev) => ({
                              ...prev,
                              [u.id]: {
                                ...draft,
                                deltaCredits: e.target.value,
                              },
                            }))
                          }
                          placeholder="+1000 / -500"
                          className="input h-9 w-24 px-2 text-base tabular-nums md:h-7 md:text-xs"
                        />
                        <input
                          type="text"
                          aria-label={`${u.username} 调额原因`}
                          value={draft.reason}
                          onChange={(e) =>
                            setCreditDrafts((prev) => ({
                              ...prev,
                              [u.id]: {
                                ...draft,
                                reason: e.target.value,
                              },
                            }))
                          }
                          placeholder="调额原因（必填）"
                          className="input h-9 min-w-[140px] flex-1 px-2 text-base sm:w-40 sm:flex-none md:h-7 md:text-xs"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
                        <button
                          type="button"
                          disabled={busyUserId === u.id}
                          onClick={() => void handleAdjustUserCredits(u)}
                          className="btn btn-secondary btn-sm w-full sm:w-auto"
                        >
                          调整额度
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
