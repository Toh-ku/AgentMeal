import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Camera,
  Check,
  ChefHat,
  ChevronDown,
  Clock,
  Loader2,
  Pencil,
  Plus,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import type {
  Conversation,
  PatchWorkingContextInput,
  UpdateUserProfileInput,
  UserProfile,
} from "@agent-meal/protocol";
import { useChatRunStore } from "../lib/chat-run-store";
import { formatTimeShort } from "../lib/format";
import { MarkdownMessage } from "../components/MarkdownMessage";
import { ToolActivityBar } from "../components/ToolActivityBar";
import {
  OnboardingGuide,
  type OnboardingFinishAction,
} from "../components/OnboardingGuide";
import { WorkingContextBar } from "../components/WorkingContextBar";
import { PendingActionCard } from "../components/PendingActionCard";

interface ChatViewProps {
  apiKeyConfigured: boolean;
  userProfile?: UserProfile | null;
  username?: string;
  isAdmin?: boolean;
  forceShowOnboarding?: boolean;
  onCompleteOnboarding?: (
    patch: UpdateUserProfileInput,
    action: OnboardingFinishAction,
  ) => Promise<void>;
  onSkipOnboarding?: () => Promise<void>;
  onGoToSettings: () => void;
  onGoToInventory?: () => void;
}

const STARTER_PROMPTS = [
  "今晚 2 人吃什么？20 分钟内搞定，优先消耗临期食材。",
  "帮我看看冰箱里有哪些食材快过期了，推荐两道清淡快手菜。",
  "刚才做了番茄炒蛋，用了 2 个番茄和 3 个鸡蛋，帮我记录并扣减库存。",
];

const NEW_DRAFT_KEY = "__new__";

export function ChatView({
  apiKeyConfigured,
  userProfile,
  username,
  isAdmin = false,
  forceShowOnboarding = false,
  onCompleteOnboarding,
  onSkipOnboarding,
  onGoToSettings,
  onGoToInventory,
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
  const [mutatingConvId, setMutatingConvId] = useState<string | null>(null);
  const [approvingAll, setApprovingAll] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);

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

  useEffect(() => {
    setLocalError(null);
  }, [activeId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, streamingText, toolTraces.length, pendingActions.length]);

  useEffect(() => {
    if (!sessionMenuOpen) {
      setRenamingId(null);
      setConfirmDeleteId(null);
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
    await sendMessage(activeId, text);
  }

  function handleStop() {
    if (!activeId || stopping) return;
    void stopRun(activeId);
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
  const visibleMessages = shouldAppendOptimistic && optimistic
    ? [...baseVisibleMessages, optimistic]
    : baseVisibleMessages;

  const otherBackgroundRunningCount = activeStreamingIds.filter(
    (id) => id !== activeId,
  ).length;

  return (
    <div className="flex h-full flex-col bg-canvas">
      {/* Top bar (ChatGPT-style custom popover trigger — no native select) */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 bg-canvas px-3.5 md:h-14 md:px-5">
        <div ref={sessionMenuRef} className="relative min-w-0">
          <button
            type="button"
            disabled={loadingList}
            aria-label="选择对话会话"
            aria-expanded={sessionMenuOpen}
            aria-haspopup="listbox"
            onClick={() => setSessionMenuOpen((open) => !open)}
            className="inline-flex h-9 max-w-[220px] cursor-pointer items-center gap-1.5 rounded-xl px-2.5 text-[15px] font-semibold tracking-[-0.015em] text-ink transition-colors hover:bg-muted disabled:opacity-50 md:max-w-[300px]"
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
              className={`h-4 w-4 shrink-0 text-ink-3 transition-transform ${
                sessionMenuOpen ? "rotate-180" : ""
              }`}
              strokeWidth={2}
            />
          </button>

          {sessionMenuOpen ? (
            <div
              role="dialog"
              aria-label="管理历史对话"
              className="absolute top-full left-0 z-40 mt-1.5 w-72 overflow-hidden rounded-2xl border border-line bg-canvas p-1.5 shadow-[0_12px_36px_rgba(0,0,0,0.09)] sm:w-80"
            >
              {/* Active / Archived filter tabs */}
              <div className="mb-1.5 grid grid-cols-2 gap-1 rounded-xl bg-subtle p-1">
                <button
                  type="button"
                  onClick={() => {
                    setSessionFilter("active");
                    setRenamingId(null);
                    setConfirmDeleteId(null);
                  }}
                  className={`cursor-pointer rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
                    sessionFilter === "active"
                      ? "bg-canvas text-ink shadow-xs"
                      : "text-ink-3 hover:text-ink"
                  }`}
                >
                  全部对话 ({activeConversations.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSessionFilter("archived");
                    setRenamingId(null);
                    setConfirmDeleteId(null);
                  }}
                  className={`cursor-pointer rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
                    sessionFilter === "archived"
                      ? "bg-canvas text-ink shadow-xs"
                      : "text-ink-3 hover:text-ink"
                  }`}
                >
                  已归档 ({archivedConversations.length})
                </button>
              </div>

              <div
                role="listbox"
                aria-label="历史对话列表"
                className="max-h-72 space-y-0.5 overflow-y-auto"
              >
                {displayedConversations.length === 0 ? (
                  <div className="px-3 py-6 text-center text-[12.5px] text-ink-3">
                    {sessionFilter === "archived"
                      ? "暂无已归档对话"
                      : "暂无对话记录"}
                  </div>
                ) : (
                  displayedConversations.map((conv) => {
                    const selected = conv.id === activeId;
                    const isRenaming = renamingId === conv.id;
                    const isConfirmingDelete = confirmDeleteId === conv.id;
                    const isBusy = mutatingConvId === conv.id;
                    const isConvStreaming = activeStreamingIds.includes(conv.id);

                    if (isRenaming) {
                      return (
                        <form
                          key={conv.id}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleCommitRename(conv.id);
                          }}
                          className="flex items-center gap-1 rounded-xl bg-muted px-2 py-1.5"
                        >
                          <input
                            type="text"
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            maxLength={160}
                            aria-label="输入新对话标题"
                            className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 py-1 text-[13px] text-ink outline-none focus:border-ink"
                          />
                          <button
                            type="submit"
                            disabled={isBusy}
                            aria-label="保存标题"
                            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink hover:bg-canvas disabled:opacity-40"
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-label="取消重命名"
                            onClick={() => setRenamingId(null)}
                            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-3 hover:bg-canvas hover:text-ink"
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
                          className="flex items-center justify-between gap-2 rounded-xl border border-danger/25 bg-danger/5 px-2.5 py-1.5 text-[12.5px]"
                        >
                          <span className="truncate font-medium text-danger">
                            确认删除？
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={isBusy || isConvStreaming}
                              onClick={() =>
                                void handleDeleteConversation(conv.id)
                              }
                              className="cursor-pointer rounded-lg bg-danger px-2 py-1 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-40"
                            >
                              删除
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="cursor-pointer rounded-lg px-2 py-1 text-[12px] text-ink-2 hover:bg-canvas"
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
                        className={`group flex w-full items-center justify-between gap-1 rounded-xl px-2 py-1.5 text-[13.5px] transition-colors ${
                          selected
                            ? "bg-muted font-medium text-ink"
                            : "text-ink-2 hover:bg-subtle hover:text-ink"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void handleSelectConversation(conv.id)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-1 py-0.5 text-left"
                        >
                          {isConvStreaming ? (
                            <Loader2
                              aria-label="生成中"
                              className="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                            />
                          ) : null}
                          <span className="truncate">{conv.title}</span>
                          {selected ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-ink" />
                          ) : null}
                        </button>

                        <div
                          className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                            selected
                              ? "opacity-100"
                              : "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
                          }`}
                        >
                          <button
                            type="button"
                            disabled={isBusy}
                            aria-label="重命名对话"
                            title="重命名"
                            onClick={(e) => {
                              e.stopPropagation();
                              startRenaming(conv);
                            }}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-canvas hover:text-ink disabled:opacity-40"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || isConvStreaming}
                            aria-label={
                              conv.archivedAt ? "取消归档" : "归档对话"
                            }
                            title={
                              isConvStreaming
                                ? "生成中暂不可归档"
                                : conv.archivedAt
                                  ? "取消归档"
                                  : "归档"
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleArchive(conv);
                            }}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-canvas hover:text-ink disabled:opacity-40"
                          >
                            {conv.archivedAt ? (
                              <ArchiveRestore className="h-3.5 w-3.5" />
                            ) : (
                              <Archive className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || isConvStreaming}
                            aria-label="删除对话"
                            title={isConvStreaming ? "生成中暂不可删除" : "删除"}
                            onClick={(e) => {
                              e.stopPropagation();
                              setRenamingId(null);
                              setConfirmDeleteId(conv.id);
                            }}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="mt-1 border-t border-line pt-1">
                <button
                  type="button"
                  onClick={() => void handleNewConversation()}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-left text-[13.5px] font-medium text-ink transition-colors hover:bg-muted"
                >
                  <Plus className="h-4 w-4 text-ink-2" />
                  新建对话
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => void handleNewConversation()}
          className="btn btn-ghost h-9 px-3 text-[13.5px]"
        >
          <SquarePen className="h-4 w-4" strokeWidth={1.75} />
          新对话
        </button>
      </div>

      {/* WorkingContext chip bar (renders only when active constraints exist) */}
      <WorkingContextBar
        workingContext={workingContext}
        busy={patchingContext || streaming}
        onPatch={(patch) => void handlePatchWorkingContext(patch)}
      />

      {/* Archived conversation banner */}
      {activeConversation?.archivedAt ? (
        <div className="border-b border-line bg-subtle px-4 py-2 text-[12.5px] text-ink-2 md:px-6">
          <div className="mx-auto flex max-w-[48rem] flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <Archive className="h-3.5 w-3.5 text-ink-3" />
              该对话已归档（继续发送消息会自动恢复）
            </span>
            <div className="flex items-center gap-2">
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
                className="cursor-pointer font-medium text-danger underline-offset-2 hover:underline disabled:opacity-40"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Message stream (ChatGPT 48rem centered editorial flow) */}
      <div className="flex-1 overflow-y-auto px-4 py-3 md:px-6 md:py-5">
        <div className="mx-auto flex min-h-full max-w-[48rem] flex-col">
          {/* Inline subtle model key notice (aligned with content column, no full-width harsh banner) */}
          {!apiKeyConfigured ? (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-subtle px-4 py-2.5 text-[13px] text-ink-2">
              <div className="flex items-center gap-2.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
                <span>
                  {isAdmin
                    ? "尚未配置共享模型服务，请前往「管理后台」完成模型配置后开始对话。"
                    : "管理员尚未配置 AI 模型服务，请联系管理员在管理后台完成配置；本地库存与画像功能可正常使用。"}
                </span>
              </div>
              {isAdmin ? (
                <button
                  type="button"
                  onClick={onGoToSettings}
                  className="btn btn-secondary btn-sm"
                >
                  去管理后台
                </button>
              ) : null}
            </div>
          ) : null}

          {loadingList || (loadingDetail && !activeDetail) ? (
            <div className="flex flex-1 items-center justify-center py-16 text-sm text-ink-3">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              正在加载会话...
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
            <div className="my-auto py-6 md:py-12">
              <div className="mb-4 flex justify-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-full border border-line bg-canvas text-ink">
                  <ChefHat className="h-5 w-5" strokeWidth={1.75} />
                </div>
              </div>
              <h2 className="text-center text-2xl font-semibold tracking-[-0.025em] text-ink md:text-[28px]">
                今天想吃点什么？
              </h2>
              <p className="mx-auto mt-2 max-w-md text-center text-sm leading-relaxed text-ink-2">
                结合你的现有库存、临期食材、近 5 天餐史与过敏原红线，给出具体可做的方案。
              </p>
              <div className="mt-7 grid gap-2.5 sm:grid-cols-3">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void handleSend(prompt)}
                    className="group flex cursor-pointer flex-col justify-between gap-3 rounded-2xl border border-line bg-canvas p-4 text-left text-[13.5px] leading-snug text-ink-2 transition-colors active:bg-muted hover:border-line-strong hover:bg-subtle hover:text-ink"
                  >
                    <span>{prompt}</span>
                    <ArrowUpRight className="h-4 w-4 self-end text-ink-3 transition-colors group-hover:text-ink" />
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="space-y-6">
            {visibleMessages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[82%] rounded-3xl bg-muted px-4 py-2.5 text-[15px] leading-[1.6] text-ink md:max-w-[68%]">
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

              return (
                <div key={msg.id} className="md:flex md:items-start md:gap-4">
                  <div className="mb-1.5 flex items-center gap-2 md:hidden">
                    <span className="flex h-6 w-6 items-center justify-center rounded-full border border-line bg-canvas text-ink">
                      <Bot className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </span>
                    <span className="text-xs font-medium text-ink">
                      AgentMeal
                    </span>
                    <span className="text-[11px] text-ink-3 tabular-nums">
                      {formatTimeShort(msg.createdAt)}
                    </span>
                  </div>
                  <div className="mt-1 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line bg-canvas text-ink md:flex">
                    <Bot className="h-4 w-4" strokeWidth={1.75} />
                  </div>
                  <div className="min-w-0 flex-1">
                    {tracesByMessageId[msg.id]?.length ? (
                      <ToolActivityBar traces={tracesByMessageId[msg.id]!} />
                    ) : null}
                    <MarkdownMessage content={msg.content} />
                    <p className="mt-2 hidden text-[11px] text-ink-3 tabular-nums md:block">
                      {formatTimeShort(msg.createdAt)}
                    </p>
                  </div>
                </div>
              );
            })}

            {/* Live tool trace + streaming assistant bubble */}
            {streaming ? (
              <div className="md:flex md:items-start md:gap-4">
                <div className="mb-1.5 flex items-center gap-2 md:hidden">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full border border-line bg-canvas text-ink">
                    <Bot className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </span>
                  <span className="text-xs font-medium text-ink">
                    AgentMeal
                  </span>
                </div>
                <div className="mt-1 hidden h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line bg-canvas text-ink md:flex">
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

            {/* PendingAction cards */}
            {pendingActions.length > 0 ? (
              <div className="space-y-2.5 pt-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-ink-3">
                    待确认写操作（需你确认后才会修改本地数据）
                  </p>
                  {pendingActions.filter((p) => p.status === "pending").length >=
                  2 ? (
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
                      全部确认（
                      {pendingActions.filter((p) => p.status === "pending").length}
                      ）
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

      {/* Composer (ChatGPT two-row floating workbench) */}
      <div className="shrink-0 bg-canvas px-3 pt-1.5 pb-3 md:px-6 md:pb-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
          className="mx-auto max-w-[48rem] rounded-[26px] border border-black/10 bg-canvas px-4 pt-3 pb-2.5 shadow-[0_2px_16px_rgba(0,0,0,0.06)] transition-shadow focus-within:border-black/18 focus-within:shadow-[0_4px_24px_rgba(0,0,0,0.09)]"
        >
          <textarea
            rows={1}
            value={input}
            disabled={streaming}
            onChange={(e) => setDraft(draftKey, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="今晚吃什么？说说人数、耗时或口味"
            className="max-h-36 min-h-[28px] w-full resize-none overflow-y-auto bg-transparent text-base leading-6 text-ink outline-none placeholder:truncate placeholder:text-ink-3 disabled:opacity-50 md:text-[15px]"
          />

          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {onGoToInventory ? (
                <button
                  type="button"
                  onClick={onGoToInventory}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-line bg-canvas px-3 text-xs font-medium text-ink-2 transition-colors hover:bg-muted hover:text-ink"
                >
                  <Camera className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>录小票</span>
                </button>
              ) : null}
              <button
                type="button"
                disabled={patchingContext || streaming || !activeId}
                onClick={() =>
                  void handlePatchWorkingContext({
                    maxPrepMinutes: quickPrepActive ? null : 20,
                  })
                }
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors disabled:opacity-40 ${
                  quickPrepActive
                    ? "border-accent/30 bg-accent-soft text-accent"
                    : "border-line bg-canvas text-ink-2 hover:bg-muted hover:text-ink"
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
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-white transition-transform active:scale-95 hover:bg-ink/85 disabled:opacity-50"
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
                title="发送"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-white transition-all active:scale-95 hover:bg-ink/85 disabled:cursor-not-allowed disabled:bg-line-strong disabled:text-white"
              >
                <ArrowUp className="h-[17px] w-[17px]" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </form>
        <p className="mt-2 hidden text-center text-[11.5px] text-ink-3 md:block">
          AgentMeal 结合本地库存与过敏原红线生成建议，写操作需经你确认。
        </p>
      </div>
    </div>
  );
}
