import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Loader2,
  MessageSquarePlus,
  Send,
  Sparkles,
  Square,
  Wrench,
} from "lucide-react";
import type {
  AgentSseEvent,
  Conversation,
  Message,
  PatchWorkingContextInput,
  PendingAction,
  WorkingContext,
} from "@agent-meal/protocol";
import { api, ApiClientError } from "../lib/api";
import { formatTimeShort, getToolLabel } from "../lib/format";
import { MarkdownMessage } from "../components/MarkdownMessage";
import { WorkingContextBar } from "../components/WorkingContextBar";
import { PendingActionCard } from "../components/PendingActionCard";

interface ToolTraceItem {
  toolCallId: string;
  toolName: string;
  status: "running" | "done" | "error";
}

interface ChatViewProps {
  apiKeyConfigured: boolean;
  onGoToSettings: () => void;
  onDataMutated: () => void;
}

const STARTER_PROMPTS = [
  "今晚 2 人吃什么？20 分钟内搞定，优先消耗临期食材。",
  "帮我看看冰箱里有哪些食材快过期了，推荐两道清淡快手菜。",
  "刚才做了番茄炒蛋，用了 2 个番茄和 3 个鸡蛋，帮我记录并扣减库存。",
];

export function ChatView({
  apiKeyConfigured,
  onGoToSettings,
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

  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [toolTraces, setToolTraces] = useState<ToolTraceItem[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const loadDetail = useCallback(async (conversationId: string) => {
    setLoadingDetail(true);
    setErrorBanner(null);
    try {
      const detail = await api.getConversationDetail(conversationId);
      setMessages(detail.messages);
      setWorkingContext(detail.workingContext);
      setPendingActions(detail.pendingActions);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "加载对话详情失败。",
      );
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  const initConversations = useCallback(async () => {
    setLoadingList(true);
    try {
      const list = await api.listConversations();
      if (list.length > 0 && list[0]) {
        setConversations(list);
        setActiveId(list[0].id);
        await loadDetail(list[0].id);
      } else {
        const created = await api.createConversation("今天吃什么");
        setConversations([created.conversation]);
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

  async function handleNewConversation() {
    if (streaming) return;
    setErrorBanner(null);
    try {
      const created = await api.createConversation("今天吃什么");
      setConversations((prev) => [created.conversation, ...prev]);
      setActiveId(created.conversation.id);
      setMessages([]);
      setWorkingContext(created.workingContext);
      setPendingActions([]);
      setToolTraces([]);
      setStreamingText("");
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "创建新会话失败。",
      );
    }
  }

  async function handleSelectConversation(id: string) {
    if (streaming || id === activeId) return;
    setActiveId(id);
    setToolTraces([]);
    setStreamingText("");
    await loadDetail(id);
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
  ) {
    const out = await api.decidePendingAction(id, { decision });
    setPendingActions((prev) =>
      prev.map((item) => (item.id === id ? out.pendingAction : item)),
    );
    if (decision === "approve") {
      onDataMutated();
    }
  }

  async function handleSend(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || streaming) return;

    let targetId = activeId;
    if (!targetId) {
      try {
        const created = await api.createConversation("今天吃什么");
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

    const handleEvent = (ev: AgentSseEvent) => {
      switch (ev.type) {
        case "text_delta":
          setStreamingText((prev) => prev + ev.delta);
          break;
        case "tool_start":
          setToolTraces((prev) => [
            ...prev,
            {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              status: "running",
            },
          ]);
          break;
        case "tool_end":
          setToolTraces((prev) =>
            prev.map((t) =>
              t.toolCallId === ev.toolCallId
                ? { ...t, status: ev.isError ? "error" : "done" }
                : t,
            ),
          );
          break;
        case "working_context_updated":
          setWorkingContext(ev.workingContext);
          break;
        case "pending_action_created":
          setPendingActions((prev) => {
            if (prev.some((p) => p.id === ev.pendingAction.id)) return prev;
            return [...prev, ev.pendingAction];
          });
          break;
        case "done":
          receivedDone = true;
          setWorkingContext(ev.workingContext);
          if (ev.pendingActions.length > 0) {
            setPendingActions((prev) => {
              const map = new Map(prev.map((p) => [p.id, p]));
              for (const pa of ev.pendingActions) {
                map.set(pa.id, pa);
              }
              return [...map.values()];
            });
          }
          break;
        case "error":
          setErrorBanner(ev.message);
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
        await loadDetail(targetId);
        const list = await api.listConversations();
        setConversations(list);
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        setErrorBanner(err.message);
      } else if (err instanceof Error) {
        setErrorBanner(err.message);
      } else {
        setErrorBanner("发送消息失败，请稍后重试。");
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setStreamingText("");
    }
  }

  function handleStop() {
    abortRef.current?.abort();
    setStreaming(false);
  }

  const visibleMessages = messages.filter(
    (m) => m.role === "user" || m.role === "assistant" || m.role === "system_note",
  );

  return (
    <div className="flex h-full flex-col bg-[#FAF8F5]">
      {/* Top session bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-white px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Sparkles className="h-4 w-4 shrink-0 text-amber-600" />
          <select
            aria-label="选择对话会话"
            disabled={loadingList || streaming}
            value={activeId ?? ""}
            onChange={(e) => void handleSelectConversation(e.target.value)}
            className="min-w-0 max-w-[260px] flex-1 truncate rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-sm font-medium text-stone-800 focus:border-amber-500 focus:outline-none"
          >
            {conversations.map((conv) => (
              <option key={conv.id} value={conv.id}>
                {conv.title}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          disabled={streaming}
          onClick={() => void handleNewConversation()}
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 transition hover:bg-stone-50 disabled:opacity-40"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          新对话
        </button>
      </div>

      {/* Model key notice */}
      {!apiKeyConfigured ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <div className="flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <span>尚未配置模型 API Key，请先在「画像与设置」填写 DeepSeek Key 后开始对话。</span>
          </div>
          <button
            type="button"
            onClick={onGoToSettings}
            className="rounded-md bg-amber-600 px-2.5 py-1 font-medium text-white transition hover:bg-amber-700"
          >
            去配置
          </button>
        </div>
      ) : null}

      {/* WorkingContext chip bar */}
      <WorkingContextBar
        workingContext={workingContext}
        busy={patchingContext || streaming}
        onPatch={(patch) => void handlePatchWorkingContext(patch)}
      />

      {/* Message stream */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto max-w-3xl space-y-4">
          {loadingList || loadingDetail ? (
            <div className="flex items-center justify-center py-12 text-sm text-stone-500">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              正在加载会话...
            </div>
          ) : visibleMessages.length === 0 && !streaming ? (
            <div className="rounded-2xl border border-stone-200/80 bg-white p-6 text-center shadow-xs">
              <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-amber-50 text-amber-600">
                <Bot className="h-6 w-6" />
              </div>
              <h2 className="text-base font-semibold text-stone-900">
                今天想吃点什么？
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-stone-500">
                我会优先查看你的现有库存、临期食材、近 5 天餐史和过敏原红线，再给出具体可做的方案。
              </p>
              <div className="mt-4 grid gap-2 text-left sm:grid-cols-1">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void handleSend(prompt)}
                    className="rounded-xl border border-stone-200 bg-stone-50/70 px-3.5 py-2.5 text-xs text-stone-700 transition hover:border-amber-300 hover:bg-amber-50/50 hover:text-stone-900"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {visibleMessages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-amber-600 px-4 py-2.5 text-sm leading-relaxed text-white shadow-xs">
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                    <p className="mt-1 text-right text-[10px] text-amber-100/90">
                      {formatTimeShort(msg.createdAt)}
                    </p>
                  </div>
                </div>
              );
            }

            if (msg.role === "system_note") {
              return (
                <div
                  key={msg.id}
                  className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800"
                >
                  {msg.content}
                </div>
              );
            }

            return (
              <div key={msg.id} className="flex items-start gap-2.5">
                <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700">
                  <Bot className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1 rounded-2xl rounded-tl-sm border border-stone-200/90 bg-white px-4 py-3 shadow-xs">
                  <MarkdownMessage content={msg.content} />
                  <p className="mt-1.5 text-[10px] text-stone-400">
                    {formatTimeShort(msg.createdAt)}
                  </p>
                </div>
              </div>
            );
          })}

          {/* Live tool trace + streaming assistant bubble */}
          {streaming ? (
            <div className="flex items-start gap-2.5">
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700">
                <Bot className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1 space-y-2.5 rounded-2xl rounded-tl-sm border border-amber-200 bg-white px-4 py-3 shadow-xs">
                {toolTraces.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {toolTraces.map((trace) => (
                      <span
                        key={trace.toolCallId}
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs ${
                          trace.status === "running"
                            ? "border-amber-200 bg-amber-50 text-amber-800"
                            : trace.status === "error"
                              ? "border-rose-200 bg-rose-50 text-rose-700"
                              : "border-emerald-200 bg-emerald-50 text-emerald-800"
                        }`}
                      >
                        {trace.status === "running" ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : trace.status === "error" ? (
                          <AlertTriangle className="h-3 w-3" />
                        ) : (
                          <Check className="h-3 w-3" />
                        )}
                        <Wrench className="h-3 w-3 opacity-70" />
                        {getToolLabel(trace.toolName)}
                      </span>
                    ))}
                  </div>
                ) : null}

                {streamingText ? (
                  <MarkdownMessage content={streamingText} />
                ) : (
                  <div className="flex items-center gap-2 text-xs text-stone-500">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
                    <span>正在结合库存与画像思考方案...</span>
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {/* PendingAction cards */}
          {pendingActions.length > 0 ? (
            <div className="space-y-2.5 pt-1">
              <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">
                待确认写操作（需你确认后才会修改本地数据）
              </p>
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
            <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
              <span>{errorBanner}</span>
            </div>
          ) : null}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Composer */}
      <div className="border-t border-stone-200 bg-white px-4 py-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
          className="mx-auto flex max-w-3xl items-end gap-2"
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
            className="max-h-32 min-h-[44px] flex-1 resize-none overflow-y-auto rounded-xl border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-sm leading-5 text-stone-900 placeholder:truncate placeholder:text-stone-400 focus:border-amber-500 focus:bg-white focus:outline-none disabled:opacity-60"
          />
          {streaming ? (
            <button
              type="button"
              onClick={handleStop}
              className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-stone-800 px-4 text-xs font-semibold text-white transition hover:bg-stone-900"
            >
              <Square className="h-3.5 w-3.5" />
              停止
            </button>
          ) : (
            <button
              type="submit"
              disabled={input.trim().length === 0}
              className="inline-flex h-[44px] shrink-0 items-center gap-1.5 rounded-xl bg-amber-600 px-4 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:bg-stone-300"
            >
              <Send className="h-3.5 w-3.5" />
              发送
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
