import { useCallback, useEffect, useRef, useState } from "react";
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
  AgentSseEvent,
  Conversation,
  Message,
  PatchWorkingContextInput,
  PendingAction,
  UpdateUserProfileInput,
  UserProfile,
  WorkingContext,
} from "@agent-meal/protocol";
import { api, ApiClientError } from "../lib/api";
import { formatTimeShort } from "../lib/format";
import { MarkdownMessage } from "../components/MarkdownMessage";
import {
  ToolActivityBar,
  type ToolActivityTrace,
} from "../components/ToolActivityBar";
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
  onDataMutated: () => void;
}

const STARTER_PROMPTS = [
  "今晚 2 人吃什么？20 分钟内搞定，优先消耗临期食材。",
  "帮我看看冰箱里有哪些食材快过期了，推荐两道清淡快手菜。",
  "刚才做了番茄炒蛋，用了 2 个番茄和 3 个鸡蛋，帮我记录并扣减库存。",
];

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
  onDataMutated,
}: ChatViewProps) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [workingContext, setWorkingContext] = useState<WorkingContext | null>(
    null,
  );
  const [pendingActions, setPendingActions] = useState<PendingAction[]>([]);

  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [patchingContext, setPatchingContext] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [sessionFilter, setSessionFilter] = useState<"active" | "archived">(
    "active",
  );
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [mutatingConvId, setMutatingConvId] = useState<string | null>(null);

  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [toolTraces, setToolTraces] = useState<ToolActivityTrace[]>([]);
  const [tracesByMessageId, setTracesByMessageId] = useState<
    Record<string, ToolActivityTrace[]>
  >({});
  const [approvingAll, setApprovingAll] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);

  const loadDetail = useCallback(async (conversationId: string) => {
    setLoadingDetail(true);
    setErrorBanner(null);
    try {
      const detail = await api.getConversationDetail(conversationId);
      setMessages(detail.messages);
      setWorkingContext(detail.workingContext);
      setPendingActions(detail.pendingActions);
      return detail.messages;
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "加载对话详情失败。",
      );
      return null;
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  const initConversations = useCallback(async () => {
    setLoadingList(true);
    try {
      const list = await api.listConversations({ includeArchived: true });
      const activeList = list.filter((c) => !c.archivedAt);
      if (activeList.length > 0 && activeList[0]) {
        setConversations(list);
        setActiveId(activeList[0].id);
        await loadDetail(activeList[0].id);
      } else {
        const created = await api.createConversation();
        setConversations([created.conversation, ...list]);
        setActiveId(created.conversation.id);
        setMessages([]);
        setWorkingContext(created.workingContext);
        setPendingActions([]);
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "无法加载对话列表。",
      );
    } finally {
      setLoadingList(false);
    }
  }, [loadDetail]);

  useEffect(() => {
    void initConversations();
    return () => {
      abortRef.current?.abort();
    };
  }, [initConversations]);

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
    if (streaming) return;
    setSessionMenuOpen(false);
    setSessionFilter("active");
    setErrorBanner(null);
    try {
      const created = await api.createConversation();
      setConversations((prev) => [created.conversation, ...prev]);
      setActiveId(created.conversation.id);
      setMessages([]);
      setWorkingContext(created.workingContext);
      setPendingActions([]);
      setToolTraces([]);
      setTracesByMessageId({});
      setStreamingText("");
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "创建新会话失败。",
      );
    }
  }

  async function handleSelectConversation(id: string) {
    setSessionMenuOpen(false);
    if (streaming || id === activeId) return;
    setActiveId(id);
    setToolTraces([]);
    setTracesByMessageId({});
    setStreamingText("");
    await loadDetail(id);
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
    setErrorBanner(null);
    try {
      const updated = await api.updateConversation(id, { title: trimmed });
      setConversations((prev) =>
        prev.map((c) => (c.id === id ? updated : c)),
      );
      setRenamingId(null);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "重命名对话失败。",
      );
    } finally {
      setMutatingConvId(null);
    }
  }

  async function handleToggleArchive(conv: Conversation) {
    if (streaming) return;
    const nextArchived = !conv.archivedAt;
    setMutatingConvId(conv.id);
    setConfirmDeleteId(null);
    setRenamingId(null);
    setErrorBanner(null);
    try {
      const updated = await api.updateConversation(conv.id, {
        archived: nextArchived,
      });
      const nextList = conversations.map((c) =>
        c.id === conv.id ? updated : c,
      );
      setConversations(nextList);

      if (nextArchived && conv.id === activeId) {
        const fallback = nextList.find(
          (c) => !c.archivedAt && c.id !== conv.id,
        );
        if (fallback) {
          setActiveId(fallback.id);
          await loadDetail(fallback.id);
        } else {
          const created = await api.createConversation();
          setConversations([created.conversation, ...nextList]);
          setActiveId(created.conversation.id);
          setMessages([]);
          setWorkingContext(created.workingContext);
          setPendingActions([]);
          setToolTraces([]);
          setStreamingText("");
        }
      }
    } catch (err) {
      setErrorBanner(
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
    if (streaming) return;
    setMutatingConvId(id);
    setErrorBanner(null);
    try {
      await api.deleteConversation(id);
      const remaining = conversations.filter((c) => c.id !== id);
      setConfirmDeleteId(null);
      setRenamingId(null);

      if (id === activeId) {
        const nextActive = remaining.find((c) => !c.archivedAt);
        if (nextActive) {
          setConversations(remaining);
          setActiveId(nextActive.id);
          setToolTraces([]);
          setStreamingText("");
          await loadDetail(nextActive.id);
        } else {
          const created = await api.createConversation();
          setConversations([created.conversation, ...remaining]);
          setActiveId(created.conversation.id);
          setMessages([]);
          setWorkingContext(created.workingContext);
          setPendingActions([]);
          setToolTraces([]);
          setStreamingText("");
        }
      } else {
        setConversations(remaining);
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "删除对话失败。",
      );
    } finally {
      setMutatingConvId(null);
    }
  }

  async function handlePatchWorkingContext(patch: PatchWorkingContextInput) {
    if (!activeId) return;
    setPatchingContext(true);
    setErrorBanner(null);
    try {
      const updated = await api.patchWorkingContext(activeId, patch);
      setWorkingContext(updated);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "更新当餐约束失败。",
      );
    } finally {
      setPatchingContext(false);
    }
  }

  async function handleDecidePendingAction(
    id: string,
    decision: "approve" | "reject",
    overridePayload?: Record<string, unknown>,
  ) {
    const out = await api.decidePendingAction(id, {
      decision,
      ...(overridePayload ? { overridePayload } : {}),
    });
    setPendingActions((prev) =>
      prev.map((item) => (item.id === id ? out.pendingAction : item)),
    );
    if (decision === "approve") {
      onDataMutated();
    }
  }

  async function handleApproveAllPending() {
    const openPending = pendingActions.filter((p) => p.status === "pending");
    if (openPending.length === 0 || approvingAll) return;
    setApprovingAll(true);
    setErrorBanner(null);
    let anyApproved = false;
    try {
      for (const pa of openPending) {
        const out = await api.decidePendingAction(pa.id, {
          decision: "approve",
        });
        anyApproved = true;
        setPendingActions((prev) =>
          prev.map((item) => (item.id === pa.id ? out.pendingAction : item)),
        );
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : "批量确认过程中出现错误，请检查剩余卡片。",
      );
    } finally {
      if (anyApproved) {
        onDataMutated();
      }
      setApprovingAll(false);
    }
  }

  async function handleSend(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || streaming) return;

    let targetId = activeId;
    if (!targetId) {
      try {
        const created = await api.createConversation();
        setConversations((prev) => [created.conversation, ...prev]);
        targetId = created.conversation.id;
        setActiveId(targetId);
        setWorkingContext(created.workingContext);
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "创建会话失败。",
        );
        return;
      }
    }

    setErrorBanner(null);
    setInput("");
    setStreaming(true);
    setStreamingText("");
    setToolTraces([]);

    const optimisticUserMsg: Message = {
      id: `local_user_${Date.now()}`,
      conversationId: targetId,
      role: "user",
      content: text,
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    const controller = new AbortController();
    abortRef.current = controller;

    let receivedDone = false;
    const turnTraces: ToolActivityTrace[] = [];
    const bufferedPendingActions: PendingAction[] = [];

    const bufferPendingAction = (pa: PendingAction) => {
      const idx = bufferedPendingActions.findIndex((p) => p.id === pa.id);
      if (idx >= 0) {
        bufferedPendingActions[idx] = pa;
      } else {
        bufferedPendingActions.push(pa);
      }
    };

    const flushBufferedPendingActions = () => {
      if (bufferedPendingActions.length === 0) return;
      const toMerge = [...bufferedPendingActions];
      bufferedPendingActions.length = 0;
      setPendingActions((prev) => {
        const map = new Map(prev.map((p) => [p.id, p]));
        for (const pa of toMerge) {
          map.set(pa.id, pa);
        }
        return [...map.values()];
      });
    };

    const handleEvent = (ev: AgentSseEvent) => {
      switch (ev.type) {
        case "text_delta":
          setStreamingText((prev) => prev + ev.delta);
          break;
        case "tool_start": {
          const item: ToolActivityTrace = {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            status: "running",
          };
          turnTraces.push(item);
          setToolTraces([...turnTraces]);
          break;
        }
        case "tool_end": {
          for (let idx = 0; idx < turnTraces.length; idx += 1) {
            if (turnTraces[idx]?.toolCallId === ev.toolCallId) {
              turnTraces[idx] = {
                ...turnTraces[idx]!,
                status: ev.isError ? "error" : "done",
              };
            }
          }
          setToolTraces([...turnTraces]);
          break;
        }
        case "working_context_updated":
          setWorkingContext(ev.workingContext);
          break;
        case "pending_action_created":
          // Defer rendering newly created write-confirmation cards until the
          // assistant finishes streaming its text response, preventing cards
          // from jumping ahead of the explanation.
          bufferPendingAction(ev.pendingAction);
          break;
        case "done":
          receivedDone = true;
          setWorkingContext(ev.workingContext);
          if (ev.conversationTitle) {
            const nextTitle = ev.conversationTitle;
            setConversations((prev) =>
              prev.map((c) =>
                c.id === ev.conversationId
                  ? { ...c, title: nextTitle, archivedAt: null }
                  : c,
              ),
            );
          }
          for (const pa of ev.pendingActions) {
            bufferPendingAction(pa);
          }
          break;
        case "error":
          setErrorBanner(
            ev.code === "MODEL_TIMEOUT"
              ? "模型响应超时，请稍后重试（本次未扣减共享配额）。"
              : ev.message,
          );
          break;
      }
    };

    try {
      await api.streamConversationMessage(
        targetId,
        text,
        handleEvent,
        controller.signal,
      );
      if (receivedDone || !controller.signal.aborted) {
        const refreshedMessages = await loadDetail(targetId);
        if (refreshedMessages && turnTraces.length > 0) {
          const lastAssistant = [...refreshedMessages]
            .reverse()
            .find((m) => m.role === "assistant");
          if (lastAssistant) {
            setTracesByMessageId((prev) => ({
              ...prev,
              [lastAssistant.id]: [...turnTraces],
            }));
          }
        }
        const list = await api.listConversations({ includeArchived: true });
        setConversations(list);
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.code === "CONVERSATION_BUSY") {
          setErrorBanner("当前会话仍在生成回复，请稍候完成后再发送。");
        } else if (err.code === "MODEL_TIMEOUT") {
          setErrorBanner("模型响应超时，请稍后重试。");
        } else {
          setErrorBanner(err.message);
        }
      } else if (err instanceof Error) {
        setErrorBanner(err.message);
      } else {
        setErrorBanner("发送消息失败，请稍后重试。");
      }
    } finally {
      flushBufferedPendingActions();
      abortRef.current = null;
      setStreaming(false);
      setStreamingText("");
    }
  }

  function handleStop() {
    abortRef.current?.abort();
    setStreaming(false);
  }

  const activeConversation = conversations.find((c) => c.id === activeId);
  const activeConversations = conversations.filter((c) => !c.archivedAt);
  const archivedConversations = conversations.filter((c) =>
    Boolean(c.archivedAt),
  );
  const displayedConversations =
    sessionFilter === "active" ? activeConversations : archivedConversations;
  const quickPrepActive = workingContext?.maxPrepMinutes === 20;

  const visibleMessages = messages.filter(
    (m) =>
      m.role === "user" || m.role === "assistant" || m.role === "system_note",
  );

  return (
    <div className="flex h-full flex-col bg-canvas">
      {/* Top bar (ChatGPT-style custom popover trigger — no native select) */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 bg-canvas px-3.5 md:h-14 md:px-5">
        <div ref={sessionMenuRef} className="relative min-w-0">
          <button
            type="button"
            disabled={loadingList || streaming}
            aria-label="选择对话会话"
            aria-expanded={sessionMenuOpen}
            aria-haspopup="listbox"
            onClick={() => setSessionMenuOpen((open) => !open)}
            className="inline-flex h-9 max-w-[220px] cursor-pointer items-center gap-1.5 rounded-xl px-2.5 text-[15px] font-semibold tracking-[-0.015em] text-ink transition-colors hover:bg-muted disabled:opacity-50 md:max-w-[300px]"
          >
            <span className="truncate">
              {activeConversation?.title ?? "今天吃什么"}
            </span>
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
                              disabled={isBusy}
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
                            disabled={isBusy}
                            aria-label={
                              conv.archivedAt ? "取消归档" : "归档对话"
                            }
                            title={conv.archivedAt ? "取消归档" : "归档"}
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
                            disabled={isBusy}
                            aria-label="删除对话"
                            title="删除"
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
          disabled={streaming}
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

          {loadingList || loadingDetail ? (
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
                      <span>正在想这顿吃什么好…</span>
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
            onChange={(e) => setInput(e.target.value)}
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
                onClick={handleStop}
                aria-label="停止"
                title="停止"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-white transition-transform active:scale-95 hover:bg-ink/85"
              >
                <Square className="h-3 w-3 fill-current" />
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
