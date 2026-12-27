import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  ChefHat,
  ChevronDown,
  Clock,
  Copy,
  Flame,
  Loader2,
  MoreHorizontal,
  PanelLeft,
  PanelLeftOpen,
  Pencil,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  UtensilsCrossed,
  WifiOff,
  X,
} from "lucide-react";
import type {
  Conversation,
  InventoryItem,
  PatchWorkingContextInput,
  UpdateUserProfileInput,
  UserProfile,
} from "@agent-meal/protocol";
import { useChatRunStore } from "../lib/chat-run-store";
import { formatTimeShort, partitionExpiringItems } from "../lib/format";
import { MarkdownMessage } from "../components/MarkdownMessage";
import { ToolActivityBar } from "../components/ToolActivityBar";
import {
  OnboardingGuide,
  type OnboardingFinishAction,
} from "../components/OnboardingGuide";
import { WorkingContextBar } from "../components/WorkingContextBar";
import { PendingActionCard } from "../components/PendingActionCard";
import { ReceiptIntakeModal } from "../components/ReceiptIntakeModal";

interface ChatViewProps {
  apiKeyConfigured: boolean;
  userProfile?: UserProfile | null;
  inventoryItems?: InventoryItem[];
  username?: string;
  isAdmin?: boolean;
  serverOnline?: boolean | null;
  forceShowOnboarding?: boolean;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  onOpenMobileDrawer?: () => void;
  onCompleteOnboarding?: (
    patch: UpdateUserProfileInput,
    action: OnboardingFinishAction,
  ) => Promise<void>;
  onSkipOnboarding?: () => Promise<void>;
  onGoToSettings: () => void;
  onGoToInventory?: () => void;
  onDataMutated?: () => void;
}

interface StarterCard {
  id: string;
  tag: string;
  icon: typeof Clock;
  text: string;
  action: "send" | "receipt";
}

const NEW_DRAFT_KEY = "__new__";

export function ChatView({
  apiKeyConfigured,
  userProfile,
  inventoryItems = [],
  username,
  isAdmin = false,
  serverOnline = true,
  forceShowOnboarding = false,
  sidebarCollapsed = false,
  onExpandSidebar,
  onOpenMobileDrawer,
  onCompleteOnboarding,
  onSkipOnboarding,
  onGoToSettings,
  onGoToInventory,
  onDataMutated,
}: ChatViewProps) {
  const {
    conversations,
    activeId,
    activeStreamingIds,
    loadingList,
    loadingDetail,
    detailsById,
    runsById,
    draftById,
    errorById,
    globalError,
    initIfNeeded,
    selectConversation,
    createConversation,
    renameConversation,
    toggleArchiveConversation,
    deleteConversation,
    patchWorkingContext,
    decidePendingAction,
    approveAllPendingActions,
    setDraft,
    sendMessage,
    stopRun,
  } = useChatRunStore();

  const [patchingContext, setPatchingContext] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [sessionFilter, setSessionFilter] = useState<"active" | "archived">(
    "active",
  );
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [rowActionsId, setRowActionsId] = useState<string | null>(null);
  const [mutatingConvId, setMutatingConvId] = useState<string | null>(null);
  const [approvingAll, setApprovingAll] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [receiptToast, setReceiptToast] = useState<string | null>(null);

  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isStickyBottomRef = useRef(true);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    void initIfNeeded();
  }, [initIfNeeded]);

  const activeDetail = activeId ? detailsById[activeId] : undefined;
  const activeRun = activeId ? runsById[activeId] : undefined;
  const streaming = Boolean(activeRun);
  const stopping = activeRun?.status === "stopping";
  const streamingText = activeRun?.streamingText ?? "";
  const toolTraces = activeRun?.toolTraces ?? [];
  const messages = activeDetail?.messages ?? [];
  const workingContext =
    activeRun?.workingContext ?? activeDetail?.workingContext ?? null;
  const pendingActions = activeDetail?.pendingActions ?? [];
  const tracesByMessageId = activeDetail?.tracesByMessageId ?? {};

  const draftKey = activeId ?? NEW_DRAFT_KEY;
  const input = draftById[draftKey] ?? "";
  const errorBanner =
    localError ?? (activeId ? errorById[activeId] : null) ?? globalError;

  // 根据真实冰箱库存动态生成欢迎页建议
  const { activeFridgeItems, expiringSpotlight, starterCards } = useMemo(() => {
    const active = inventoryItems.filter(
      (i) => i.status !== "consumed" && i.status !== "discarded",
    );
    const { expired, expiringSoon } = partitionExpiringItems(active);
    const urgent = [...expired, ...expiringSoon];
    const servings = userProfile?.defaultServings ?? 2;
    const prep = userProfile?.defaultMaxPrepMinutes ?? 20;

    if (urgent.length > 0) {
      const topNames = urgent
        .slice(0, 3)
        .map((i) => i.name)
        .join("、");
      const suffix = urgent.length > 3 ? ` 等 ${urgent.length} 样` : "";
      const cards: StarterCard[] = [
        {
          id: "expiring",
          tag: "优先清临期",
          icon: Flame,
          text: `冰箱里的 ${topNames}${suffix} 快到期了，帮我安排一顿 ${prep} 分钟快手菜。`,
          action: "send",
        },
        {
          id: "quick-meal",
          tag: `${prep} 分钟快手`,
          icon: Clock,
          text: `结合现有食材，今晚 ${servings} 人份 ${prep} 分钟内推荐吃什么？`,
          action: "send",
        },
        {
          id: "log-meal",
          tag: "餐后记一笔",
          icon: UtensilsCrossed,
          text: `刚做好饭了，帮我记录这顿餐食并顺手扣减冰箱库存。`,
          action: "send",
        },
      ];
      return {
        activeFridgeItems: active,
        expiringSpotlight: {
          count: urgent.length,
          names: topNames,
          hasExpired: expired.length > 0,
        },
        starterCards: cards,
      };
    }

    if (active.length > 0) {
      const sample = active
        .slice(0, 2)
        .map((i) => i.name)
        .join("、");
      const cards: StarterCard[] = [
        {
          id: "quick-meal",
          tag: `${prep} 分钟快手`,
          icon: Clock,
          text: `冰箱里有 ${sample} 等食材，今晚 ${servings} 人 ${prep} 分钟内推荐吃什么？`,
          action: "send",
        },
        {
          id: "light-dinner",
          tag: "换换口味",
          icon: Sparkles,
          text: "结合最近吃过的菜，推荐两道清淡不重样的家常菜。",
          action: "send",
        },
        {
          id: "log-meal",
          tag: "餐后记一笔",
          icon: UtensilsCrossed,
          text: "刚才做了顿晚饭，帮我记录餐史并核对一下冰箱库存。",
          action: "send",
        },
      ];
      return {
        activeFridgeItems: active,
        expiringSpotlight: null,
        starterCards: cards,
      };
    }

    const cards: StarterCard[] = [
      {
        id: "receipt-first",
        tag: "先录冰箱",
        icon: Camera,
        text: "拍张买菜小票或订单截图，30 秒把冰箱库存建起来。",
        action: "receipt",
      },
      {
        id: "quick-meal",
        tag: "灵感推荐",
        icon: Sparkles,
        text: `今晚 ${servings} 人 ${prep} 分钟快手晚餐有什么好主意？顺便列个待买清单。`,
        action: "send",
      },
      {
        id: "prep-plan",
        tag: "采购规划",
        icon: Clock,
        text: "帮我规划未来 3 天的简单三餐，列出需要采购的食材。",
        action: "send",
      },
    ];
    return {
      activeFridgeItems: active,
      expiringSpotlight: null,
      starterCards: cards,
    };
  }, [inventoryItems, userProfile]);

  useEffect(() => {
    setLocalError(null);
    isStickyBottomRef.current = true;
    setShowJumpBottom(false);
  }, [activeId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  }, [input]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    bottomRef.current?.scrollIntoView({ behavior });
    isStickyBottomRef.current = true;
    setShowJumpBottom(false);
  }, []);

  useEffect(() => {
    if (isStickyBottomRef.current) {
      bottomRef.current?.scrollIntoView({
        behavior: streaming ? "auto" : "smooth",
      });
    }
  }, [
    messages.length,
    streamingText,
    toolTraces.length,
    pendingActions.length,
    streaming,
  ]);

  function handleScrollArea() {
    const el = scrollAreaRef.current;
    if (!el) return;
    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 120;
    isStickyBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && el.scrollHeight > el.clientHeight + 200);
  }

  useEffect(() => {
    if (!sessionMenuOpen) {
      setRenamingId(null);
      setConfirmDeleteId(null);
      setRowActionsId(null);
      return;
    }
    function handlePointerDown(e: MouseEvent) {
      if (
        sessionMenuRef.current &&
        !sessionMenuRef.current.contains(e.target as Node)
      ) {
        setSessionMenuOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (renamingId) {
          setRenamingId(null);
          return;
        }
        if (confirmDeleteId) {
          setConfirmDeleteId(null);
          return;
        }
        setSessionMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [sessionMenuOpen, renamingId, confirmDeleteId]);

  async function handleNewConversation() {
    setSessionMenuOpen(false);
    setSessionFilter("active");
    setLocalError(null);
    await createConversation();
  }

  async function handleSelectConversation(id: string) {
    setSessionMenuOpen(false);
    if (id === activeId) return;
    setLocalError(null);
    await selectConversation(id);
  }

  function startRenaming(conv: Conversation) {
    setConfirmDeleteId(null);
    setRenamingId(conv.id);
    setRenameDraft(conv.title);
  }

  async function handleCommitRename(id: string) {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    setMutatingConvId(id);
    setLocalError(null);
    try {
      await renameConversation(id, trimmed);
      setRenamingId(null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "重命名对话失败。");
    } finally {
      setMutatingConvId(null);
    }
  }

  async function handleToggleArchive(conv: Conversation) {
    if (activeStreamingIds.includes(conv.id)) return;
    const nextArchived = !conv.archivedAt;
    setMutatingConvId(conv.id);
    setConfirmDeleteId(null);
    setRenamingId(null);
    setLocalError(null);
    try {
      await toggleArchiveConversation(conv);
    } catch (err) {
      setLocalError(
        err instanceof Error
          ? err.message
          : nextArchived
            ? "归档对话失败。"
            : "取消归档失败。",
      );
    } finally {
      setMutatingConvId(null);
    }
  }

  async function handleDeleteConversation(id: string) {
    if (activeStreamingIds.includes(id)) {
      setLocalError("该会话正在生成回复，请先停止生成后再删除。");
      return;
    }
    setMutatingConvId(id);
    setLocalError(null);
    try {
      await deleteConversation(id);
      setConfirmDeleteId(null);
      setRenamingId(null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "删除对话失败。");
    } finally {
      setMutatingConvId(null);
    }
  }

  async function handlePatchWorkingContext(patch: PatchWorkingContextInput) {
    if (!activeId) return;
    setPatchingContext(true);
    setLocalError(null);
    try {
      await patchWorkingContext(activeId, patch);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "更新当餐约束失败。");
    } finally {
      setPatchingContext(false);
    }
  }

  async function handleDecidePendingAction(
    id: string,
    decision: "approve" | "reject",
    overridePayload?: Record<string, unknown>,
  ) {
    if (!activeId) return;
    await decidePendingAction(activeId, id, decision, overridePayload);
  }

  async function handleApproveAllPending() {
    if (!activeId || approvingAll) return;
    setApprovingAll(true);
    setLocalError(null);
    try {
      await approveAllPendingActions(activeId);
    } finally {
      setApprovingAll(false);
    }
  }

  async function handleSend(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || streaming) return;
    setLocalError(null);
    isStickyBottomRef.current = true;
    await sendMessage(activeId, text);
  }

  function handleStop() {
    if (!activeId || stopping) return;
    void stopRun(activeId);
  }

  async function handleCopyMessage(id: string, content: string) {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedMsgId(id);
      window.setTimeout(() => {
        setCopiedMsgId((curr) => (curr === id ? null : curr));
      }, 1800);
    } catch {
      // 剪贴板不可用时静默忽略
    }
  }

  const activeConversation = conversations.find((c) => c.id === activeId);
  const activeConversations = conversations.filter((c) => !c.archivedAt);
  const archivedConversations = conversations.filter((c) =>
    Boolean(c.archivedAt),
  );
  const displayedConversations =
    sessionFilter === "active" ? activeConversations : archivedConversations;
  const quickPrepActive = workingContext?.maxPrepMinutes === 20;

  const baseVisibleMessages = messages.filter(
    (m) =>
      m.role === "user" || m.role === "assistant" || m.role === "system_note",
  );
  const optimistic = activeRun?.optimisticUserMessage ?? null;
  const lastBaseMsg = baseVisibleMessages[baseVisibleMessages.length - 1];
  const shouldAppendOptimistic = Boolean(
    optimistic &&
      !(
        lastBaseMsg &&
        lastBaseMsg.role === "user" &&
        lastBaseMsg.content === optimistic.content
      ),
  );
  const visibleMessages =
    shouldAppendOptimistic && optimistic
      ? [...baseVisibleMessages, optimistic]
      : baseVisibleMessages;

  const otherBackgroundRunningCount = activeStreamingIds.filter(
    (id) => id !== activeId,
  ).length;

  const pendingCount = pendingActions.filter(
    (p) => p.status === "pending",
  ).length;

  return (
    <div className="relative flex h-full flex-col bg-canvas">
      {/* Unified single header: 48px on mobile (replaces double header!), ultra-minimal on desktop */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 bg-canvas/90 px-3 backdrop-blur-md md:h-13 md:px-5">
        <div className="flex min-w-0 items-center gap-1">
          {/* Mobile drawer trigger */}
          {onOpenMobileDrawer ? (
            <button
              type="button"
              aria-label="打开历史对话"
              onClick={onOpenMobileDrawer}
              className="icon-btn h-9 w-9 md:hidden"
            >
              <PanelLeft className="h-[18px] w-[18px]" strokeWidth={1.75} />
            </button>
          ) : null}

          {/* Desktop expand sidebar button (only when collapsed) */}
          {sidebarCollapsed && onExpandSidebar ? (
            <button
              type="button"
              aria-label="展开侧栏"
              title="展开侧栏"
              onClick={onExpandSidebar}
              className="icon-btn hidden md:inline-flex"
            >
              <PanelLeftOpen className="h-[18px] w-[18px]" strokeWidth={1.75} />
            </button>
          ) : null}

          {/* Minimal conversation title switcher */}
          <div ref={sessionMenuRef} className="relative min-w-0">
            <button
              type="button"
              disabled={loadingList}
              aria-label="选择对话会话"
              aria-expanded={sessionMenuOpen}
              aria-haspopup="listbox"
              onClick={() => setSessionMenuOpen((open) => !open)}
              className="group inline-flex h-9 max-w-[220px] cursor-pointer items-center gap-1 rounded-xl px-2.5 text-[15px] font-medium tracking-[-0.015em] text-ink transition-colors hover:bg-surface disabled:opacity-50 md:max-w-[340px]"
            >
              <span className="truncate">
                {activeConversation?.title ?? "今天吃什么"}
              </span>
              {otherBackgroundRunningCount > 0 ? (
                <span
                  title={`另有 ${otherBackgroundRunningCount} 个对话正在后台生成`}
                  className="inline-flex h-2 w-2 shrink-0 rounded-full bg-accent animate-pulse"
                />
              ) : null}
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 text-ink-3 opacity-60 transition-all group-hover:opacity-100 ${
                  sessionMenuOpen ? "rotate-180 opacity-100" : ""
                }`}
                strokeWidth={2}
              />
            </button>

            {sessionMenuOpen ? (
              <div
                role="dialog"
                aria-label="管理历史对话"
                className="popover absolute top-full left-0 mt-1.5 w-[312px] p-2 sm:w-[344px]"
              >
                {/* Clean lightweight header (no bulky segmented tab box) */}
                <div className="mb-1 flex items-center justify-between px-2 py-1">
                  <span className="text-[11.5px] font-medium text-ink-3">
                    {sessionFilter === "archived"
                      ? `已归档对话 (${archivedConversations.length})`
                      : `近期对话 (${activeConversations.length})`}
                  </span>
                  {archivedConversations.length > 0 ||
                  sessionFilter === "archived" ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSessionFilter((prev) =>
                          prev === "active" ? "archived" : "active",
                        );
                        setRenamingId(null);
                        setConfirmDeleteId(null);
                        setRowActionsId(null);
                      }}
                      className="cursor-pointer rounded-md px-2 py-0.5 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                    >
                      {sessionFilter === "archived"
                        ? "返回全部"
                        : `已归档 (${archivedConversations.length})`}
                    </button>
                  ) : null}
                </div>

                <div
                  role="listbox"
                  aria-label="历史对话列表"
                  className="max-h-72 space-y-0.5 overflow-y-auto"
                >
                  {displayedConversations.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-ink-3">
                      {sessionFilter === "archived"
                        ? "暂无已归档对话"
                        : "暂无对话记录"}
                    </div>
                  ) : (
                    displayedConversations.map((conv) => {
                      const selected = conv.id === activeId;
                      const isRenaming = renamingId === conv.id;
                      const isConfirmingDelete = confirmDeleteId === conv.id;
                      const isActionsOpen = rowActionsId === conv.id;
                      const isBusy = mutatingConvId === conv.id;
                      const isConvStreaming = activeStreamingIds.includes(
                        conv.id,
                      );

                      if (isRenaming) {
                        return (
                          <form
                            key={conv.id}
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleCommitRename(conv.id);
                            }}
                            className="flex items-center gap-1 rounded-xl bg-surface px-2 py-1.5"
                          >
                            <input
                              type="text"
                              autoFocus
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              maxLength={160}
                              aria-label="输入新对话标题"
                              className="min-w-0 flex-1 rounded-lg bg-canvas px-2.5 py-1 text-base text-ink outline-none focus:ring-1 focus:ring-line-strong md:text-[13px]"
                            />
                            <button
                              type="submit"
                              disabled={isBusy}
                              aria-label="保存标题"
                              className="icon-btn icon-btn-sm text-ink"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label="取消重命名"
                              onClick={() => setRenamingId(null)}
                              className="icon-btn icon-btn-sm"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </form>
                        );
                      }

                      if (isConfirmingDelete) {
                        return (
                          <div
                            key={conv.id}
                            className="flex items-center justify-between gap-2 rounded-xl bg-danger-soft px-3 py-2 text-xs"
                          >
                            <span className="truncate font-medium text-danger-strong">
                              确认删除这条对话？
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                disabled={isBusy || isConvStreaming}
                                onClick={() =>
                                  void handleDeleteConversation(conv.id)
                                }
                                className="cursor-pointer rounded-lg bg-danger-strong px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
                              >
                                删除
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteId(null)}
                                className="cursor-pointer rounded-lg px-2 py-1 text-xs text-ink-2 hover:bg-canvas"
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={conv.id}
                          role="option"
                          aria-selected={selected}
                          className={`group rounded-xl transition-colors ${
                            selected
                              ? "bg-surface text-ink"
                              : "text-ink-2 hover:bg-subtle hover:text-ink"
                          }`}
                        >
                          <div className="flex w-full items-center gap-1 px-2 py-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void handleSelectConversation(conv.id)
                              }
                              className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-0.5 text-left text-[13.5px] ${
                                selected ? "font-medium text-ink" : ""
                              }`}
                            >
                              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                {isConvStreaming ? (
                                  <Loader2
                                    aria-label="生成中"
                                    className="h-3.5 w-3.5 animate-spin text-accent"
                                  />
                                ) : selected ? (
                                  <Check
                                    className="h-3.5 w-3.5 text-accent"
                                    strokeWidth={2.25}
                                  />
                                ) : null}
                              </span>
                              <span className="truncate">{conv.title}</span>
                            </button>

                            <button
                              type="button"
                              disabled={isBusy}
                              aria-label={`管理对话 ${conv.title}`}
                              aria-expanded={isActionsOpen}
                              onClick={(e) => {
                                e.stopPropagation();
                                setRowActionsId((prev) =>
                                  prev === conv.id ? null : conv.id,
                                );
                              }}
                              className={`icon-btn icon-btn-sm shrink-0 transition-opacity ${
                                isActionsOpen
                                  ? "bg-hover text-ink opacity-100"
                                  : "opacity-70 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                              }`}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          {/* Expandable sleek row actions — zero clutter by default */}
                          {isActionsOpen ? (
                            <div className="flex items-center justify-end gap-1 border-t border-line/60 px-2 py-1.5 animate-fade-in">
                              <button
                                type="button"
                                disabled={isBusy}
                                aria-label="重命名对话"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRowActionsId(null);
                                  startRenaming(conv);
                                }}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs text-ink-2 transition-colors hover:bg-canvas hover:text-ink disabled:opacity-40"
                              >
                                <Pencil className="h-3 w-3" />
                                重命名
                              </button>
                              <button
                                type="button"
                                disabled={isBusy || isConvStreaming}
                                aria-label={
                                  conv.archivedAt ? "取消归档" : "归档对话"
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRowActionsId(null);
                                  void handleToggleArchive(conv);
                                }}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs text-ink-2 transition-colors hover:bg-canvas hover:text-ink disabled:opacity-40"
                              >
                                {conv.archivedAt ? (
                                  <ArchiveRestore className="h-3 w-3" />
                                ) : (
                                  <Archive className="h-3 w-3" />
                                )}
                                {conv.archivedAt ? "恢复" : "归档"}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy || isConvStreaming}
                                aria-label="删除对话"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRowActionsId(null);
                                  setRenamingId(null);
                                  setConfirmDeleteId(conv.id);
                                }}
                                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs text-danger-strong transition-colors hover:bg-danger-soft disabled:opacity-40"
                              >
                                <Trash2 className="h-3 w-3" />
                                删除
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="menu-sep" />
                <button
                  type="button"
                  onClick={() => void handleNewConversation()}
                  className="menu-item justify-between font-medium"
                >
                  <span className="flex items-center gap-2.5">
                    <SquarePen className="h-4 w-4 text-ink-2" />
                    <span>新建对话</span>
                  </span>
                  <span className="kbd hidden sm:inline-flex">⇧⌘O</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {serverOnline === false ? (
            <span className="badge badge-danger">
              <WifiOff className="h-3 w-3" />
              未连接
            </span>
          ) : null}

          {otherBackgroundRunningCount > 0 ? (
            <span className="badge badge-accent hidden sm:inline-flex">
              <Loader2 className="h-3 w-3 animate-spin" />
              {otherBackgroundRunningCount} 个后台生成中
            </span>
          ) : null}

          {/* 仅在移动端或桌面侧栏折叠时展示，确保全局可见「新对话」按钮唯一 */}
          <button
            type="button"
            aria-label="新对话"
            title="新对话"
            onClick={() => void handleNewConversation()}
            className={`icon-btn h-9 w-9 md:w-auto md:px-3 md:gap-1.5 ${
              sidebarCollapsed ? "" : "md:hidden"
            }`}
          >
            <SquarePen className="h-[18px] w-[18px]" strokeWidth={1.75} />
            <span className="hidden text-[13.5px] font-medium md:inline">
              新对话
            </span>
          </button>
        </div>
      </header>

      {/* Single-row WorkingContext chips */}
      <WorkingContextBar
        workingContext={workingContext}
        busy={patchingContext || streaming}
        onPatch={(patch) => void handlePatchWorkingContext(patch)}
      />

      {/* Archived conversation banner */}
      {activeConversation?.archivedAt ? (
        <div className="px-4 py-1.5 text-[12.5px] text-ink-2 md:px-6">
          <div className="mx-auto flex max-w-[48rem] flex-wrap items-center justify-between gap-2 rounded-xl bg-subtle px-3.5 py-2">
            <span className="inline-flex items-center gap-1.5">
              <Archive className="h-3.5 w-3.5 text-ink-3" />
              该对话已归档（继续发送消息会自动恢复）
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={streaming || mutatingConvId === activeConversation.id}
                onClick={() => void handleToggleArchive(activeConversation)}
                className="cursor-pointer font-medium text-ink underline-offset-2 hover:underline disabled:opacity-40"
              >
                取消归档
              </button>
              <button
                type="button"
                disabled={streaming || mutatingConvId === activeConversation.id}
                onClick={() =>
                  void handleDeleteConversation(activeConversation.id)
                }
                className="cursor-pointer font-medium text-danger-strong underline-offset-2 hover:underline disabled:opacity-40"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Message stream */}
      <div
        ref={scrollAreaRef}
        onScroll={handleScrollArea}
        className="flex-1 overflow-y-auto px-4 py-3 md:px-6 md:py-5"
      >
        <div className="mx-auto flex min-h-full max-w-[48rem] flex-col">
          {/* In-place receipt confirmation toast */}
          {receiptToast ? (
            <div className="notice notice-ok mb-4 items-center justify-between py-2.5 text-xs font-medium animate-fade-in">
              <span className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                {receiptToast}
              </span>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => setReceiptToast(null)}
                className="icon-btn icon-btn-sm text-ok hover:bg-ok/10"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}

          {!apiKeyConfigured ? (
            <div className="notice mb-5 flex-wrap items-center justify-between gap-3 py-2.5 text-[13px]">
              <div className="flex items-center gap-2.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
                <span>
                  {isAdmin
                    ? "AI 模型服务暂未就绪，请前往「管理后台」检查状态。"
                    : "AI 服务暂不可用，请联系管理员；本地库存与画像仍可正常使用。"}
                </span>
              </div>
              {isAdmin ? (
                <button
                  type="button"
                  onClick={onGoToSettings}
                  className="btn btn-secondary btn-sm"
                >
                  去检查
                </button>
              ) : null}
            </div>
          ) : null}

          {loadingList || (loadingDetail && !activeDetail) ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-sm text-ink-3">
              <Loader2 className="h-5 w-5 animate-spin text-ink-3" />
              <span>正在加载对话…</span>
            </div>
          ) : userProfile &&
            userProfile.onboardingCompletedAt === null &&
            onCompleteOnboarding &&
            onSkipOnboarding &&
            (visibleMessages.length === 0 || forceShowOnboarding) &&
            !streaming ? (
            <OnboardingGuide
              profile={userProfile}
              username={username}
              isAdmin={isAdmin}
              apiKeyConfigured={apiKeyConfigured}
              onComplete={onCompleteOnboarding}
              onSkip={onSkipOnboarding}
            />
          ) : visibleMessages.length === 0 && !streaming ? (
            <div className="my-auto py-8 md:py-16">
              <div className="mb-4 flex justify-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-surface text-ink">
                  <ChefHat className="h-5 w-5" strokeWidth={1.75} />
                </div>
              </div>
              <h2 className="text-center text-2xl font-semibold tracking-[-0.025em] text-ink md:text-[30px]">
                今天想吃点什么？
              </h2>

              {/* Dynamic real-fridge status pill */}
              <div className="mt-3 flex justify-center">
                {expiringSpotlight ? (
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
                      expiringSpotlight.hasExpired
                        ? "bg-danger-soft text-danger-strong"
                        : "bg-warn-soft text-warn"
                    }`}
                  >
                    <Flame className="h-3.5 w-3.5 shrink-0" />
                    冰箱有 {expiringSpotlight.count} 样需尽快消耗：
                    {expiringSpotlight.names}
                  </span>
                ) : activeFridgeItems.length > 0 ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-subtle px-3 py-1 text-xs text-ink-2">
                    当前冰箱在库 {activeFridgeItems.length} 样食材，直接告诉我你的口味或时间
                  </span>
                ) : (
                  <p className="max-w-md text-center text-sm text-ink-2">
                    结合你的冰箱库存、近 5 天餐史与过敏原红线，给出具体可做的方案。
                  </p>
                )}
              </div>

              <div className="mt-8 grid gap-2.5 sm:grid-cols-3">
                {starterCards.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (item.action === "receipt") {
                          setReceiptModalOpen(true);
                        } else {
                          void handleSend(item.text);
                        }
                      }}
                      className="group flex cursor-pointer flex-col justify-between gap-3 rounded-2xl bg-subtle p-4 text-left transition-colors hover:bg-surface active:scale-[0.99]"
                    >
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-ink-2">
                            <Icon
                              className="h-3.5 w-3.5 text-accent"
                              strokeWidth={1.85}
                            />
                            {item.tag}
                          </span>
                          <ArrowUpRight className="h-3.5 w-3.5 text-ink-3 opacity-50 transition-all group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-ink group-hover:opacity-100" />
                        </div>
                        <p className="text-[13.5px] leading-snug text-ink-2 group-hover:text-ink">
                          {item.text}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="space-y-6 pb-4">
            {visibleMessages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[85%] rounded-3xl bg-surface px-4 py-2.5 text-[15px] leading-[1.6] text-ink md:max-w-[70%]">
                      <p className="whitespace-pre-wrap">{msg.content}</p>
                    </div>
                  </div>
                );
              }

              if (msg.role === "system_note") {
                return (
                  <div key={msg.id} className="notice notice-danger text-xs">
                    {msg.content}
                  </div>
                );
              }

              const isCopied = copiedMsgId === msg.id;

              return (
                <div
                  key={msg.id}
                  className="group md:flex md:items-start md:gap-4"
                >
                  <div className="mb-1.5 flex items-center gap-2 md:hidden">
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-surface text-ink">
                      <Bot className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </span>
                    <span className="text-xs font-medium text-ink">
                      AgentMeal
                    </span>
                    <span className="text-[11px] text-ink-3 tabular-nums">
                      {formatTimeShort(msg.createdAt)}
                    </span>
                  </div>
                  <div className="mt-0.5 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface text-ink md:flex">
                    <Bot className="h-4 w-4" strokeWidth={1.75} />
                  </div>
                  <div className="min-w-0 flex-1">
                    {tracesByMessageId[msg.id]?.length ? (
                      <ToolActivityBar traces={tracesByMessageId[msg.id]!} />
                    ) : null}
                    <MarkdownMessage content={msg.content} />
                    <div className="mt-2 flex items-center gap-2 text-[11.5px] text-ink-3 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyMessage(msg.id, msg.content)
                        }
                        aria-label="复制回复内容"
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-ink-3 transition-colors hover:bg-surface hover:text-ink"
                      >
                        {isCopied ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-accent" />
                            <span className="text-accent">已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                      <span className="hidden tabular-nums md:inline">
                        {formatTimeShort(msg.createdAt)}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Live tool trace + streaming assistant bubble */}
            {streaming ? (
              <div className="md:flex md:items-start md:gap-4">
                <div className="mb-1.5 flex items-center gap-2 md:hidden">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-surface text-ink">
                    <Bot className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </span>
                  <span className="text-xs font-medium text-ink">
                    AgentMeal
                  </span>
                </div>
                <div className="mt-0.5 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface text-ink md:flex">
                  <Bot className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div className="min-w-0 flex-1 space-y-2">
                  <ToolActivityBar traces={toolTraces} />

                  {streamingText ? (
                    <MarkdownMessage content={streamingText} isStreaming />
                  ) : toolTraces.length === 0 ? (
                    <div className="flex items-center gap-2 py-1 text-sm text-ink-3">
                      <Loader2 className="h-4 w-4 animate-spin text-accent" />
                      <span>
                        {stopping ? "正在停止生成…" : "正在想这顿吃什么好…"}
                      </span>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* PendingAction confirmation cards */}
            {pendingActions.length > 0 ? (
              <div className="space-y-2.5 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-ink-3">
                    请确认以下更新
                  </p>
                  {pendingCount >= 2 ? (
                    <button
                      type="button"
                      disabled={approvingAll || streaming}
                      onClick={() => void handleApproveAllPending()}
                      className="btn btn-secondary btn-sm h-7 rounded-full px-3 text-xs"
                    >
                      {approvingAll ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3 text-accent" />
                      )}
                      全部确认（{pendingCount}）
                    </button>
                  ) : null}
                </div>
                {pendingActions.map((pa) => (
                  <PendingActionCard
                    key={pa.id}
                    action={pa}
                    onDecide={handleDecidePendingAction}
                  />
                ))}
              </div>
            ) : null}

            {errorBanner ? (
              <div className="notice notice-danger text-xs">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorBanner}</span>
              </div>
            ) : null}
          </div>

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Floating jump-to-bottom button */}
      {showJumpBottom ? (
        <div className="pointer-events-none absolute right-0 bottom-[132px] left-0 z-20 flex justify-center md:bottom-[142px]">
          <button
            type="button"
            aria-label="滚动到底部"
            onClick={() => scrollToBottom("smooth")}
            className="pointer-events-auto flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-elevated text-ink shadow-pop transition-transform hover:bg-hover active:scale-95 animate-pop-in"
          >
            <ArrowDown className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>
      ) : null}

      {/* Borderless soft-surface ChatGPT Composer */}
      <div className="shrink-0 bg-canvas px-3 pt-1 pb-2.5 md:px-6 md:pb-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
          className="composer-shell mx-auto max-w-[48rem]"
        >
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            disabled={streaming}
            onChange={(e) => setDraft(draftKey, e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="今晚吃什么？说说人数、耗时或口味"
            className="max-h-44 min-h-[28px] w-full resize-none overflow-y-auto bg-transparent text-base leading-6 text-ink outline-none placeholder:truncate placeholder:text-ink-3 disabled:opacity-50 md:text-[15px]"
          />

          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setReceiptModalOpen(true)}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-canvas/80 px-3 text-xs font-medium text-ink-2 transition-colors hover:bg-canvas hover:text-ink dark:bg-hover/70 dark:hover:bg-hover"
              >
                <Camera className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>录小票</span>
              </button>
              <button
                type="button"
                disabled={patchingContext || streaming || !activeId}
                aria-pressed={quickPrepActive}
                onClick={() =>
                  void handlePatchWorkingContext({
                    maxPrepMinutes: quickPrepActive ? null : 20,
                  })
                }
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors disabled:opacity-40 ${
                  quickPrepActive
                    ? "bg-accent-soft text-accent"
                    : "bg-canvas/80 text-ink-2 hover:bg-canvas hover:text-ink dark:bg-hover/70 dark:hover:bg-hover"
                }`}
              >
                <Clock className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>20 分钟快手</span>
              </button>
            </div>

            {streaming ? (
              <button
                type="button"
                disabled={stopping}
                onClick={handleStop}
                aria-label="停止"
                title="停止"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-on-ink transition-transform hover:bg-ink/85 active:scale-95 disabled:opacity-50"
              >
                {stopping ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3 w-3 fill-current" />
                )}
              </button>
            ) : (
              <button
                type="submit"
                disabled={input.trim().length === 0}
                aria-label="发送"
                title="发送 (Enter)"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-on-ink transition-all hover:bg-ink/85 active:scale-95 disabled:cursor-not-allowed disabled:bg-hover disabled:text-ink-3"
              >
                <ArrowUp className="h-[17px] w-[17px]" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </form>
        <p className="mt-2 hidden text-center text-[11.5px] text-ink-3 md:block">
          结合你的冰箱库存与过敏原红线生成，关键变动会先经你确认。
        </p>
      </div>

      {/* In-place Receipt Intake Modal — stay in conversation! */}
      {receiptModalOpen ? (
        <ReceiptIntakeModal
          onClose={() => setReceiptModalOpen(false)}
          onSwitchToManual={() => {
            setReceiptModalOpen(false);
            onGoToInventory?.();
          }}
          onConfirmed={(createdCount, reconciledShoppingCount = 0) => {
            setReceiptModalOpen(false);
            onDataMutated?.();
            const reconciledSuffix =
              reconciledShoppingCount > 0
                ? `，并划掉 ${reconciledShoppingCount} 项待买`
                : "";
            setReceiptToast(
              `已入库 ${createdCount} 项食材${reconciledSuffix}，可以直接问今晚吃什么了`,
            );
            window.setTimeout(() => setReceiptToast(null), 5000);
          }}
        />
      ) : null}
    </div>
  );
}
