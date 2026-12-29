import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  CheckCircle2,
  ChefHat,
  CirclePlus,
  Clock,
  Copy,
  Flame,
  Loader2,
  PanelLeft,
  PanelLeftOpen,
  Square,
  WifiOff,
  X,
} from "lucide-react";
import type {
  CreateInventoryItemInput,
  InventoryItem,
  PatchWorkingContextInput,
  UpdateInventoryItemInput,
  UpdateUserProfileInput,
  UserProfile,
} from "@agent-meal/protocol";
import { api } from "../lib/api";
import { useChatRunStore } from "../lib/chat-run-store";
import { formatTimeShort, partitionExpiringItems } from "../lib/format";
import { ManualInventoryModal } from "../components/ManualInventoryModal";
import { MarkdownMessage } from "../components/MarkdownMessage";
import {
  OnboardingGuide,
  type OnboardingFinishAction,
} from "../components/OnboardingGuide";
import { PendingActionCard } from "../components/PendingActionCard";
import { ReceiptIntakeModal } from "../components/ReceiptIntakeModal";
import { ToolActivityBar } from "../components/ToolActivityBar";
import { WorkingContextBar } from "../components/WorkingContextBar";

interface ChatViewProps {
  apiKeyConfigured: boolean;
  userProfile?: UserProfile | null;
  inventoryItems?: InventoryItem[];
  expiringCount?: number;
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
  onOpenAdmin?: () => void;
  onOpenInventory?: () => void;
  onDataMutated?: () => void;
}

const NEW_DRAFT_KEY = "__new__";

export function ChatView({
  apiKeyConfigured,
  userProfile,
  inventoryItems = [],
  expiringCount = 0,
  username,
  isAdmin = false,
  serverOnline = true,
  forceShowOnboarding = false,
  sidebarCollapsed = false,
  onExpandSidebar,
  onOpenMobileDrawer,
  onCompleteOnboarding,
  onSkipOnboarding,
  onOpenAdmin,
  onOpenInventory,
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
    createConversation,
    patchWorkingContext,
    decidePendingAction,
    approveAllPendingActions,
    setDraft,
    sendMessage,
    stopRun,
  } = useChatRunStore();

  const [patchingContext, setPatchingContext] = useState(false);
  const [approvingAll, setApprovingAll] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [actionToast, setActionToast] = useState<string | null>(null);

  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isStickyBottomRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const overridePayloadsRef = useRef<
    Record<string, Record<string, unknown> | undefined>
  >({});

  useEffect(() => {
    void initIfNeeded();
  }, [initIfNeeded]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setActionToast(message);
    toastTimerRef.current = setTimeout(() => {
      setActionToast(null);
      toastTimerRef.current = null;
    }, 5000);
  }, []);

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

  const expiringSpotlight = useMemo(() => {
    const active = inventoryItems.filter(
      (i) => i.status !== "consumed" && i.status !== "discarded",
    );
    const { expired, expiringSoon } = partitionExpiringItems(active);
    const urgent = [...expired, ...expiringSoon];
    if (urgent.length === 0) return null;
    const topNames = urgent
      .slice(0, 3)
      .map((i) => i.name)
      .join("、");
    return {
      count: urgent.length,
      names: topNames,
      hasExpired: expired.length > 0,
    };
  }, [inventoryItems]);

  useEffect(() => {
    setLocalError(null);
    isStickyBottomRef.current = true;
    setShowJumpBottom(false);
    overridePayloadsRef.current = {};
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

  async function handleNewConversation() {
    setLocalError(null);
    await createConversation();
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

  const handlePendingOverrideChange = useCallback(
    (actionId: string, overridePayload: Record<string, unknown> | undefined) => {
      if (overridePayload === undefined) {
        delete overridePayloadsRef.current[actionId];
      } else {
        overridePayloadsRef.current[actionId] = overridePayload;
      }
    },
    [],
  );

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
      await approveAllPendingActions(activeId, {
        ...overridePayloadsRef.current,
      });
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

  async function handleManualCreate(input: CreateInventoryItemInput) {
    await api.createInventoryItem(input);
    onDataMutated?.();
    showToast(`已添加「${input.name}」到冰箱库存`);
  }

  async function handleManualUpdate(
    id: string,
    input: UpdateInventoryItemInput,
  ) {
    await api.updateInventoryItem(id, input);
    onDataMutated?.();
    showToast("食材已更新");
  }

  const activeConversation = conversations.find((c) => c.id === activeId);
  const quickPrepMinutes = userProfile?.defaultMaxPrepMinutes ?? 20;
  const quickPrepActive = workingContext?.maxPrepMinutes === quickPrepMinutes;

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

  const isLoading = loadingList || (loadingDetail && !activeDetail);
  const showOnboarding = Boolean(
    !isLoading &&
      userProfile &&
      userProfile.onboardingCompletedAt === null &&
      onCompleteOnboarding &&
      onSkipOnboarding &&
      (visibleMessages.length === 0 || forceShowOnboarding) &&
      !streaming,
  );
  const isCenteredEmptyState =
    !isLoading && !showOnboarding && visibleMessages.length === 0 && !streaming;

  function renderComposer() {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend();
        }}
        className="composer-shell mx-auto w-full max-w-[48rem]"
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
          placeholder="给 AgentMeal 发消息，说说想吃的口味、人数或时间"
          className="max-h-44 min-h-[28px] w-full resize-none overflow-y-auto bg-transparent text-base leading-6 text-ink outline-none placeholder:truncate placeholder:text-ink-3 disabled:opacity-50 md:text-[15px]"
        />

        <div className="mt-2.5 flex items-center justify-between gap-2">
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
                  maxPrepMinutes: quickPrepActive ? null : quickPrepMinutes,
                })
              }
              className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors disabled:opacity-40 ${
                quickPrepActive
                  ? "bg-accent-soft text-accent"
                  : "bg-canvas/80 text-ink-2 hover:bg-canvas hover:text-ink dark:bg-hover/70 dark:hover:bg-hover"
              }`}
            >
              <Clock className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{quickPrepMinutes} 分钟快手</span>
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
    );
  }

  return (
    <div className="relative flex h-full flex-col bg-canvas">
      {/* Ultra-minimal DeepSeek-inspired top bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 bg-canvas/90 px-3 backdrop-blur-md md:h-13 md:px-4">
        <div className="flex min-w-0 items-center gap-1.5">
          {/* Mobile sidebar drawer trigger */}
          {onOpenMobileDrawer ? (
            <button
              type="button"
              aria-label="打开侧边栏"
              onClick={onOpenMobileDrawer}
              className="icon-btn relative h-9 w-9 md:hidden"
            >
              <PanelLeft className="h-[18px] w-[18px]" strokeWidth={1.75} />
              {expiringCount > 0 ? (
                <span
                  aria-label={`${expiringCount} 项临期食材`}
                  className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-warn"
                />
              ) : null}
            </button>
          ) : null}

          {/* Desktop expand sidebar button (visible when collapsed) */}
          {sidebarCollapsed && onExpandSidebar ? (
            <button
              type="button"
              aria-label="展开侧栏"
              title="展开侧栏"
              onClick={onExpandSidebar}
              className="icon-btn relative hidden md:inline-flex"
            >
              <PanelLeftOpen className="h-[18px] w-[18px]" strokeWidth={1.75} />
              {expiringCount > 0 ? (
                <span
                  aria-label={`${expiringCount} 项临期食材`}
                  className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-warn"
                />
              ) : null}
            </button>
          ) : null}

          {/* Clean subtle title only when inside an active conversation */}
          {!isCenteredEmptyState && activeConversation ? (
            <span className="truncate px-1 text-[14.5px] font-medium tracking-[-0.015em] text-ink">
              {activeConversation.title}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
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

          {/* Top-right New Chat shortcut icon (always accessible) */}
          <button
            type="button"
            aria-label="新对话"
            title="开启新对话 (Ctrl+Shift+O)"
            onClick={() => void handleNewConversation()}
            className="icon-btn h-9 w-9"
          >
            <CirclePlus className="h-[19px] w-[19px]" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      {/* Single-row WorkingContext chips */}
      <WorkingContextBar
        workingContext={workingContext}
        busy={patchingContext || streaming}
        onPatch={(patch) => void handlePatchWorkingContext(patch)}
      />

      {/* Main message / welcome area */}
      <div
        ref={scrollAreaRef}
        onScroll={handleScrollArea}
        className="flex-1 overflow-y-auto px-4 py-3 md:px-6 md:py-5"
      >
        <div className="mx-auto flex min-h-full max-w-[48rem] flex-col">
          {/* In-place confirmation toast */}
          {actionToast ? (
            <div className="notice notice-ok mb-4 items-center justify-between py-2.5 text-xs font-medium animate-fade-in">
              <span className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                {actionToast}
              </span>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => setActionToast(null)}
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
                    : "AI 服务暂不可用，请联系管理员；冰箱库存与饮食画像仍可正常使用。"}
                </span>
              </div>
              {isAdmin && onOpenAdmin ? (
                <button
                  type="button"
                  onClick={onOpenAdmin}
                  className="btn btn-secondary btn-sm"
                >
                  去检查
                </button>
              ) : null}
            </div>
          ) : null}

          {isLoading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-sm text-ink-3">
              <Loader2 className="h-5 w-5 animate-spin text-ink-3" />
              <span>正在加载对话…</span>
            </div>
          ) : showOnboarding &&
            userProfile &&
            onCompleteOnboarding &&
            onSkipOnboarding ? (
            <OnboardingGuide
              profile={userProfile}
              username={username}
              isAdmin={isAdmin}
              apiKeyConfigured={apiKeyConfigured}
              onComplete={onCompleteOnboarding}
              onSkip={onSkipOnboarding}
            />
          ) : isCenteredEmptyState ? (
            /* DeepSeek-style minimal centered welcome + composer */
            <div className="my-auto flex flex-col items-center py-8 md:py-16">
              <div className="mb-6 flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-ink text-on-ink">
                  <ChefHat className="h-5 w-5" strokeWidth={1.85} />
                </div>
                <h2 className="text-2xl font-semibold tracking-[-0.025em] text-ink md:text-[28px]">
                  今天想吃点什么？
                </h2>
              </div>

              {expiringSpotlight ? (
                <button
                  type="button"
                  onClick={onOpenInventory}
                  className={`mb-5 inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-opacity hover:opacity-85 ${
                    expiringSpotlight.hasExpired
                      ? "bg-danger-soft text-danger-strong"
                      : "bg-warn-soft text-warn"
                  }`}
                >
                  <Flame className="h-3.5 w-3.5 shrink-0" />
                  冰箱有 {expiringSpotlight.count} 样需尽快消耗：
                  {expiringSpotlight.names}
                </button>
              ) : null}

              {renderComposer()}

              {errorBanner ? (
                <div className="notice notice-danger mt-4 w-full text-xs">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{errorBanner}</span>
                </div>
              ) : null}
            </div>
          ) : (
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
                        <ChefHat className="h-3.5 w-3.5" strokeWidth={1.85} />
                      </span>
                      <span className="text-xs font-medium text-ink">
                        AgentMeal
                      </span>
                      <span className="text-[11px] text-ink-3 tabular-nums">
                        {formatTimeShort(msg.createdAt)}
                      </span>
                    </div>
                    <div className="mt-0.5 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface text-ink md:flex">
                      <ChefHat className="h-4 w-4" strokeWidth={1.85} />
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
                      <ChefHat className="h-3.5 w-3.5" strokeWidth={1.85} />
                    </span>
                    <span className="text-xs font-medium text-ink">
                      AgentMeal
                    </span>
                  </div>
                  <div className="mt-0.5 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface text-ink md:flex">
                    <ChefHat className="h-4 w-4" strokeWidth={1.85} />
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
                      onOverrideChange={handlePendingOverrideChange}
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
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Floating jump-to-bottom button */}
      {showJumpBottom && !isCenteredEmptyState ? (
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

      {/* Bottom docked Composer (shown whenever not in centered empty state, keeping onboarding non-blocking) */}
      {!isCenteredEmptyState ? (
        <div className="shrink-0 bg-canvas px-3 pt-1 pb-[calc(0.625rem+env(safe-area-inset-bottom))] md:px-6 md:pb-4">
          {renderComposer()}
          <p className="mt-2 hidden text-center text-[11.5px] text-ink-3 md:block">
            结合你的冰箱库存与过敏原红线生成，关键变动会先经你确认。
          </p>
        </div>
      ) : null}

      {/* In-place Receipt Intake Modal */}
      {receiptModalOpen ? (
        <ReceiptIntakeModal
          onClose={() => setReceiptModalOpen(false)}
          onSwitchToManual={() => {
            setReceiptModalOpen(false);
            setManualModalOpen(true);
          }}
          onConfirmed={(createdCount, reconciledShoppingCount = 0) => {
            setReceiptModalOpen(false);
            onDataMutated?.();
            const reconciledSuffix =
              reconciledShoppingCount > 0
                ? `，并划掉 ${reconciledShoppingCount} 项待买`
                : "";
            showToast(
              `已入库 ${createdCount} 项食材${reconciledSuffix}，可以直接问今晚吃什么了`,
            );
          }}
        />
      ) : null}

      {/* In-place Manual Inventory Modal (switched directly from Receipt modal) */}
      {manualModalOpen ? (
        <ManualInventoryModal
          onClose={() => setManualModalOpen(false)}
          onCreate={handleManualCreate}
          onUpdate={handleManualUpdate}
        />
      ) : null}
    </div>
  );
}
