import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  HardDrive,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import type { AdminOverview, AdminUserSummary } from "@agent-meal/protocol";
import {
  MobileSectionNav,
  type SectionNavItem,
} from "../components/MobileSectionNav";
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

const ADMIN_SECTIONS: ReadonlyArray<SectionNavItem> = [
  { id: "admin-overview", label: "状态概览" },
  { id: "admin-users", label: "用户与额度" },
];

export function AdminView({
  currentUserId,
  onAdminDataUpdated,
}: AdminViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [activeSection, setActiveSection] = useState<string>("admin-overview");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { toastMsg, showToast } = useToast();

  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [creditDrafts, setCreditDrafts] = useState<
    Record<string, CreditAdjustDraft>
  >({});
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const loadAll = useCallback(async (isRefresh = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setErrorMsg(null);
    try {
      const [ov, userList] = await Promise.all([
        api.getAdminOverview(),
        api.listAdminUsers(),
      ]);
      setOverview(ov);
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
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (loading) return;
    const container = scrollRef.current;
    if (!container) return;

    function handleScroll() {
      const root = scrollRef.current;
      if (!root) return;
      const rootTop = root.getBoundingClientRect().top;
      let current = ADMIN_SECTIONS[0]!.id;
      for (const sec of ADMIN_SECTIONS) {
        const el = document.getElementById(sec.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top - rootTop <= 120) {
          current = sec.id;
        }
      }
      setActiveSection(current);
    }

    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => container.removeEventListener("scroll", handleScroll);
  }, [loading]);

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => u.username.toLowerCase().includes(q));
  }, [users, searchQuery]);

  async function handleAdjustUserCredits(user: AdminUserSummary) {
    const draft = creditDrafts[user.id] ?? { deltaCredits: "", reason: "" };
    const deltaCredits = Math.trunc(Number(draft.deltaCredits));
    if (!Number.isFinite(deltaCredits) || deltaCredits === 0) {
      setErrorMsg(
        `「${user.username}」的调整额度必须为非 0 整数（正数充值，负数扣减）。`,
      );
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
      setExpandedUserId(null);
      await loadAll(true);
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
      await loadAll(true);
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
      <div className="h-full overflow-y-auto bg-canvas">
        <div className="page max-w-4xl space-y-6">
          <div className="space-y-2">
            <div className="skeleton h-7 w-48" />
            <div className="skeleton h-4 w-72" />
          </div>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="skeleton h-24 rounded-2xl" />
            ))}
          </div>
          <div className="skeleton h-64 rounded-2xl" />
        </div>
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="h-full overflow-y-auto bg-canvas">
      <div className="page max-w-4xl pb-16">
        {/* Header */}
        <div className="page-header">
          <div>
            <h2 className="page-title hidden md:block">管理员轻运维后台</h2>
            <p className="page-desc">
              查看模型网关状态、管理用户账号与 Token 额度。
            </p>
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void loadAll(true)}
            className="btn btn-secondary btn-sm"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            刷新统计
          </button>
        </div>

        <MobileSectionNav
          scrollContainerRef={scrollRef}
          items={ADMIN_SECTIONS}
          activeId={activeSection}
          onSelect={setActiveSection}
        />

        {toastMsg ? (
          <div className="notice notice-ok mb-5 text-xs font-medium">
            <CheckCircle2
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{toastMsg}</span>
          </div>
        ) : null}

        {errorMsg ? (
          <div role="alert" className="notice notice-danger mb-5 text-xs">
            <AlertTriangle
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        <div className="space-y-8">
          {/* Borderless surface KPI cards */}
          {overview ? (
            <section
              id="admin-overview"
              className="scroll-mt-16 grid grid-cols-2 gap-3 lg:grid-cols-4 md:scroll-mt-8"
            >
              <div
                data-testid="admin-gateway-status"
                className="surface-card flex flex-col justify-between p-4 md:p-5"
              >
                <div className="flex items-center justify-between gap-2 text-xs text-ink-3">
                  <span className="inline-flex items-center gap-1.5">
                    <Server
                      className="h-3.5 w-3.5"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    AI 网关
                  </span>
                  <span
                    className={`h-2 w-2 rounded-full ${
                      overview.llmGatewayConfigured ? "bg-ok" : "bg-warn"
                    }`}
                    aria-hidden="true"
                  />
                </div>
                <div className="mt-3">
                  <span
                    className={`badge ${
                      overview.llmGatewayConfigured ? "badge-ok" : "badge-warn"
                    }`}
                  >
                    {overview.llmGatewayConfigured
                      ? "LLM Gateway 已连接就绪"
                      : "LLM Gateway 未就绪"}
                  </span>
                  <p className="mt-1.5 text-[11.5px] text-ink-3">
                    服务端统一托管
                  </p>
                </div>
              </div>

              <div className="surface-card flex flex-col justify-between p-4 md:p-5">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <Users
                    className="h-3.5 w-3.5"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  活跃 / 总用户
                </div>
                <div className="mt-3">
                  <p className="stat-value text-2xl">
                    {overview.activeUsers}
                    <span className="mx-1 text-base font-normal text-ink-3">
                      /
                    </span>
                    {overview.totalUsers}
                  </p>
                  <p className="mt-1 text-[11.5px] text-ink-3">数据独立隔离</p>
                </div>
              </div>

              <div className="surface-card flex flex-col justify-between p-4 md:p-5">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <HardDrive
                    className="h-3.5 w-3.5"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  小票原图占用
                </div>
                <div className="mt-3">
                  <p className="stat-value text-2xl">
                    {formatBytes(overview.totalStorageBytes)}
                  </p>
                  <p className="mt-1 text-[11.5px] text-ink-3">对象存储汇总</p>
                </div>
              </div>

              <div className="surface-card flex flex-col justify-between p-4 md:p-5">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <Coins
                    className="h-3.5 w-3.5"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  全站累计消耗
                </div>
                <div className="mt-3">
                  <p
                    data-testid="admin-total-credits-consumed"
                    className="stat-value text-2xl"
                  >
                    {formatCredits(overview.totalCreditsConsumed)}
                  </p>
                  <p className="mt-1 text-[11.5px] text-ink-3">Token 额度</p>
                </div>
              </div>
            </section>
          ) : null}

          {/* Clean User List with expandable credit adjustment */}
          <section
            id="admin-users"
            className="scroll-mt-16 space-y-3 md:scroll-mt-8"
          >
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="section-title">用户与额度</h3>
                  <span className="badge tabular-nums">{users.length} 人</span>
                </div>
                <p className="section-desc">
                  点击「调额」可增减账号额度；禁用账号会即时吊销其登录态。
                </p>
              </div>
              {users.length > 3 ? (
                <div className="relative w-full sm:w-56">
                  <Search className="search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索用户名…"
                    className="input h-9 rounded-full pl-9 text-base md:h-8 md:text-xs"
                  />
                </div>
              ) : null}
            </div>

            {filteredUsers.length === 0 ? (
              <div className="empty py-10">未找到匹配的用户</div>
            ) : (
              <div className="list-group">
                {filteredUsers.map((u) => {
                  const draft = creditDrafts[u.id] ?? {
                    deltaCredits: "1000",
                    reason: "",
                  };
                  const availableCredits = getAvailableCredits(u);
                  const isSelf = u.id === currentUserId;
                  const isExpanded = expandedUserId === u.id;
                  const initial = u.username.slice(0, 1).toUpperCase();

                  return (
                    <div
                      key={u.id}
                      data-testid={`admin-user-row-${u.username}`}
                      className="px-4 py-4 transition-colors md:px-5"
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        {/* Identity & metrics */}
                        <div className="flex min-w-0 items-center gap-3">
                          <div
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                              u.status === "active"
                                ? "bg-canvas text-ink"
                                : "bg-danger-soft text-danger-strong"
                            }`}
                            aria-hidden="true"
                          >
                            {initial}
                          </div>
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-semibold text-ink">
                                {u.username}
                              </span>
                              <span
                                className={`badge ${
                                  u.role === "admin" ? "badge-accent" : ""
                                }`}
                              >
                                {u.role === "admin" ? "管理员" : "用户"}
                              </span>
                              {isSelf ? (
                                <span className="badge">当前账号</span>
                              ) : (
                                <span
                                  className={`badge ${
                                    u.status === "active"
                                      ? "badge-ok"
                                      : "badge-danger"
                                  }`}
                                >
                                  {u.status === "active" ? "正常" : "已禁用"}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-ink-3 tabular-nums">
                              可用额度：
                              <strong className="font-medium text-ink">
                                {formatCredits(availableCredits)}
                              </strong>
                              {" · "}原图占用：{formatBytes(u.storageBytes)}
                              {" · "}加入于 {formatDateShort(u.createdAt)}
                            </p>
                          </div>
                        </div>

                        {/* Clean compact row actions */}
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            disabled={busyUserId === u.id}
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedUserId((prev) =>
                                prev === u.id ? null : u.id,
                              )
                            }
                            className={`btn btn-sm ${
                              isExpanded ? "btn-primary" : "btn-secondary"
                            }`}
                          >
                            <SlidersHorizontal className="h-3.5 w-3.5" />
                            调额
                          </button>

                          {!isSelf ? (
                            <button
                              type="button"
                              disabled={busyUserId === u.id}
                              onClick={() => void handleToggleUserStatus(u)}
                              className={`btn btn-sm ${
                                u.status === "active"
                                  ? "btn-danger"
                                  : "btn-secondary text-ok"
                              }`}
                            >
                              {u.status === "active" ? "禁用" : "恢复"}
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {/* Expandable inline credit adjustment panel */}
                      {isExpanded ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleAdjustUserCredits(u);
                          }}
                          className="mt-3.5 flex flex-col gap-2 rounded-xl bg-canvas p-3 sm:flex-row sm:items-center animate-fade-in"
                        >
                          <div className="flex flex-1 items-center gap-2">
                            <input
                              type="number"
                              step={100}
                              autoFocus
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
                              placeholder="+1000"
                              className="input h-9 w-28 px-3 text-base tabular-nums md:h-8 md:text-xs"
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
                              placeholder="填写调额原因（必填）"
                              className="input h-9 min-w-0 flex-1 px-3 text-base md:h-8 md:text-xs"
                            />
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="submit"
                              disabled={busyUserId === u.id}
                              className="btn btn-primary btn-sm"
                            >
                              调整额度
                            </button>
                            <button
                              type="button"
                              aria-label="取消调额"
                              onClick={() => setExpandedUserId(null)}
                              className="icon-btn icon-btn-sm"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </form>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
