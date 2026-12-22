import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ActiveConversationRunView,
  AgentSseEvent,
  Conversation,
  Message,
  PatchWorkingContextInput,
  PendingAction,
  WorkingContext,
} from "@agent-meal/protocol";
import type { ToolActivityTrace } from "../components/ToolActivityBar";
import { api, ApiClientError } from "./api";

export interface ConversationDetailCache {
  messages: Message[];
  workingContext: WorkingContext | null;
  pendingActions: PendingAction[];
  tracesByMessageId: Record<string, ToolActivityTrace[]>;
}

export interface LiveConversationRun {
  conversationId: string;
  status: "streaming" | "stopping";
  lastSeq: number;
  streamingText: string;
  toolTraces: ToolActivityTrace[];
  bufferedPendingActions: PendingAction[];
  workingContext: WorkingContext | null;
  optimisticUserMessage: Message | null;
}

interface ChatRunStoreValue {
  conversations: Conversation[];
  activeId: string | null;
  activeStreamingIds: string[];
  anyStreaming: boolean;
  loadingList: boolean;
  loadingDetail: boolean;
  detailsById: Record<string, ConversationDetailCache>;
  runsById: Record<string, LiveConversationRun>;
  draftById: Record<string, string>;
  errorById: Record<string, string | null>;
  globalError: string | null;
  initIfNeeded: () => Promise<void>;
  selectConversation: (id: string) => Promise<void>;
  createConversation: () => Promise<string | null>;
  renameConversation: (id: string, title: string) => Promise<void>;
  toggleArchiveConversation: (conv: Conversation) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  patchWorkingContext: (
    conversationId: string,
    patch: PatchWorkingContextInput,
  ) => Promise<void>;
  decidePendingAction: (
    conversationId: string,
    actionId: string,
    decision: "approve" | "reject",
    overridePayload?: Record<string, unknown>,
  ) => Promise<void>;
  approveAllPendingActions: (conversationId: string) => Promise<void>;
  setDraft: (conversationId: string, value: string) => void;
  sendMessage: (
    conversationId: string | null,
    text: string,
  ) => Promise<void>;
  stopRun: (conversationId: string) => Promise<void>;
  clearError: (conversationId?: string | null) => void;
}

const ChatRunStoreContext = createContext<ChatRunStoreValue | null>(null);

const REATTACH_BACKOFF_MS = [350, 900, 1800];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function mergePendingActions(
  prev: PendingAction[],
  incoming: PendingAction[],
): PendingAction[] {
  if (incoming.length === 0) return prev;
  const map = new Map(prev.map((p) => [p.id, p]));
  for (const pa of incoming) {
    map.set(pa.id, pa);
  }
  return [...map.values()];
}

export function ChatRunProvider({
  userId,
  onDataMutated,
  children,
}: {
  userId: string;
  onDataMutated: () => void;
  children: ReactNode;
}) {
  const storageKey = `agentmeal_active_conv_${userId}`;
  const rememberActiveId = useCallback(
    (id: string | null) => {
      setActiveId(id);
      try {
        if (id) {
          window.sessionStorage.setItem(storageKey, id);
        } else {
          window.sessionStorage.removeItem(storageKey);
        }
      } catch {
        // ignore storage quota/privacy errors
      }
    },
    [storageKey],
  );
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [serverActiveIds, setServerActiveIds] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<
    Record<string, ConversationDetailCache>
  >({});
  const [runsById, setRunsById] = useState<Record<string, LiveConversationRun>>(
    {},
  );
  const [draftById, setDraftById] = useState<Record<string, string>>({});
  const [errorById, setErrorById] = useState<Record<string, string | null>>({});
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetailIds, setLoadingDetailIds] = useState<
    Record<string, boolean>
  >({});

  const initializedRef = useRef(false);
  const initializingPromiseRef = useRef<Promise<void> | null>(null);
  const unmountedRef = useRef(false);
  const activeIdRef = useRef<string | null>(null);
  const conversationsRef = useRef<Conversation[]>([]);
  const runsRef = useRef<Record<string, LiveConversationRun>>({});
  const attachedStreamsRef = useRef<Map<string, AbortController>>(new Map());

  activeIdRef.current = activeId;
  conversationsRef.current = conversations;
  runsRef.current = runsById;

  const setConversationError = useCallback(
    (conversationId: string | null, message: string | null) => {
      if (!conversationId) {
        setGlobalError(message);
        return;
      }
      setErrorById((prev) => ({ ...prev, [conversationId]: message }));
    },
    [],
  );

  const refreshConversationList = useCallback(async () => {
    try {
      const res = await api.listConversationsWithActive({
        includeArchived: true,
      });
      if (unmountedRef.current) return;
      setConversations(res.conversations);
      setServerActiveIds(res.activeConversationIds);
    } catch {
      // ignore silent list refresh errors
    }
  }, []);

  const loadDetailRef = useRef<
    (
      conversationId: string,
      opts?: { silent?: boolean; attachIfActive?: boolean },
    ) => Promise<Message[] | null>
  >(async () => null);

  const startStreamSession = useCallback(
    async (params: {
      conversationId: string;
      mode: "send" | "reattach";
      content?: string;
      initialSeq: number;
      initialText: string;
      initialTraces: ToolActivityTrace[];
      initialPendingActions: PendingAction[];
      initialWorkingContext: WorkingContext | null;
      optimisticUserMessage: Message | null;
    }) => {
      const { conversationId } = params;
      if (attachedStreamsRef.current.has(conversationId)) {
        return;
      }

      const controller = new AbortController();
      attachedStreamsRef.current.set(conversationId, controller);

      let currentSeq = params.initialSeq;
      let streamingText = params.initialText;
      const turnTraces: ToolActivityTrace[] = params.initialTraces.map((t) => ({
        ...t,
      }));
      const bufferedPendingActions: PendingAction[] = [
        ...params.initialPendingActions,
      ];
      let currentWorkingContext = params.initialWorkingContext;
      let terminalKind: "done" | "cancelled" | "error" | null = null;
      let terminalAssistantMessageId: string | null = null;

      const syncRunState = () => {
        if (unmountedRef.current) return;
        setRunsById((prev) => {
          const prevRun = prev[conversationId];
          return {
            ...prev,
            [conversationId]: {
              conversationId,
              status: prevRun?.status === "stopping" ? "stopping" : "streaming",
              lastSeq: currentSeq,
              streamingText,
              toolTraces: turnTraces.map((t) => ({ ...t })),
              bufferedPendingActions: [...bufferedPendingActions],
              workingContext: currentWorkingContext,
              optimisticUserMessage: params.optimisticUserMessage,
            },
          };
        });
      };

      setConversationError(conversationId, null);
      syncRunState();

      const bufferPendingAction = (pa: PendingAction) => {
        const idx = bufferedPendingActions.findIndex((p) => p.id === pa.id);
        if (idx >= 0) {
          bufferedPendingActions[idx] = pa;
        } else {
          bufferedPendingActions.push(pa);
        }
      };

      const handleEvent = (ev: AgentSseEvent, seq: number | null) => {
        if (seq !== null && seq > currentSeq) {
          currentSeq = seq;
        }
        switch (ev.type) {
          case "text_delta":
            streamingText += ev.delta;
            syncRunState();
            break;
          case "tool_start":
            turnTraces.push({
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              status: "running",
            });
            syncRunState();
            break;
          case "tool_end":
            for (let idx = 0; idx < turnTraces.length; idx += 1) {
              if (turnTraces[idx]?.toolCallId === ev.toolCallId) {
                turnTraces[idx] = {
                  ...turnTraces[idx]!,
                  status: ev.isError ? "error" : "done",
                };
              }
            }
            syncRunState();
            break;
          case "working_context_updated":
            currentWorkingContext = ev.workingContext;
            setDetailsById((prev) => {
              const cur = prev[conversationId];
              if (!cur) return prev;
              return {
                ...prev,
                [conversationId]: {
                  ...cur,
                  workingContext: ev.workingContext,
                },
              };
            });
            syncRunState();
            break;
          case "pending_action_created":
            bufferPendingAction(ev.pendingAction);
            syncRunState();
            break;
          case "done":
          case "cancelled":
            terminalKind = ev.type;
            terminalAssistantMessageId = ev.assistantMessageId;
            currentWorkingContext = ev.workingContext;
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
            terminalKind = "error";
            setConversationError(
              conversationId,
              ev.code === "MODEL_TIMEOUT"
                ? "模型响应超时，请稍后重试（本次未扣减共享配额）。"
                : ev.message,
            );
            break;
        }
      };

      let initialSendFailed = false;
      try {
        if (params.mode === "send") {
          try {
            await api.streamConversationMessage(
              conversationId,
              params.content ?? "",
              handleEvent,
              controller.signal,
            );
          } catch (err) {
            // Immediate HTTP error (409 CONVERSATION_BUSY, 429 RATE_LIMITED, 400, etc.)
            if (err instanceof ApiClientError && err.status !== 0) {
              initialSendFailed = true;
              if (err.code === "CONVERSATION_BUSY") {
                setConversationError(
                  conversationId,
                  "当前会话仍在生成回复，请稍候完成后再发送。",
                );
              } else if (err.code === "MODEL_TIMEOUT") {
                setConversationError(
                  conversationId,
                  "模型响应超时，请稍后重试。",
                );
              } else {
                setConversationError(conversationId, err.message);
              }
            } else if (
              !(err instanceof DOMException && err.name === "AbortError")
            ) {
              // Network drop mid-stream: fall through to reattach loop below
            }
          }
        } else {
          try {
            const out = await api.reattachConversationStream(
              conversationId,
              currentSeq,
              handleEvent,
              controller.signal,
            );
            if (!out.attached) {
              terminalKind = "done";
            }
          } catch {
            // Retry via bounded reattach loop below
          }
        }

        // If connection closed unexpectedly before terminal event, reattach with bounded backoff
        if (
          !initialSendFailed &&
          !terminalKind &&
          !controller.signal.aborted &&
          !unmountedRef.current
        ) {
          for (const waitMs of REATTACH_BACKOFF_MS) {
            if (
              terminalKind ||
              controller.signal.aborted ||
              unmountedRef.current
            ) {
              break;
            }
            await sleep(waitMs);
            if (
              terminalKind ||
              controller.signal.aborted ||
              unmountedRef.current
            ) {
              break;
            }
            try {
              const out = await api.reattachConversationStream(
                conversationId,
                currentSeq,
                handleEvent,
                controller.signal,
              );
              if (!out.attached) {
                terminalKind = "done";
                break;
              }
            } catch {
              // continue to next retry attempt
            }
          }
        }

        if (!initialSendFailed && !unmountedRef.current) {
          const refreshedMessages = await loadDetailRef.current(
            conversationId,
            { silent: true, attachIfActive: false },
          );
          if (bufferedPendingActions.length > 0) {
            const toMerge = [...bufferedPendingActions];
            setDetailsById((prev) => {
              const cur = prev[conversationId];
              if (!cur) return prev;
              return {
                ...prev,
                [conversationId]: {
                  ...cur,
                  pendingActions: mergePendingActions(
                    cur.pendingActions,
                    toMerge,
                  ),
                },
              };
            });
          }
          if (turnTraces.length > 0) {
            const targetMsgId =
              terminalAssistantMessageId ??
              (refreshedMessages
                ? [...refreshedMessages]
                    .reverse()
                    .find((m) => m.role === "assistant")?.id ?? null
                : null);
            if (targetMsgId) {
              const savedTraces = turnTraces.map((t) => ({ ...t }));
              setDetailsById((prev) => {
                const cur = prev[conversationId];
                if (!cur) return prev;
                return {
                  ...prev,
                  [conversationId]: {
                    ...cur,
                    tracesByMessageId: {
                      ...cur.tracesByMessageId,
                      [targetMsgId]: savedTraces,
                    },
                  },
                };
              });
            }
          }
          await refreshConversationList();
        }
      } finally {
        attachedStreamsRef.current.delete(conversationId);
        if (!unmountedRef.current) {
          setRunsById((prev) => {
            if (!prev[conversationId]) return prev;
            const next = { ...prev };
            delete next[conversationId];
            return next;
          });
          setServerActiveIds((prev) =>
            prev.filter((id) => id !== conversationId),
          );
        }
      }
    },
    [refreshConversationList, setConversationError],
  );

  const attachToActiveRun = useCallback(
    (conversationId: string, activeRun: ActiveConversationRunView) => {
      if (attachedStreamsRef.current.has(conversationId)) return;
      void startStreamSession({
        conversationId,
        mode: "reattach",
        initialSeq: activeRun.seq,
        initialText: activeRun.text,
        initialTraces: activeRun.toolTraces,
        initialPendingActions: activeRun.pendingActions,
        initialWorkingContext: activeRun.workingContext,
        optimisticUserMessage: null,
      });
    },
    [startStreamSession],
  );

  const loadDetail = useCallback(
    async (
      conversationId: string,
      opts: { silent?: boolean; attachIfActive?: boolean } = {},
    ): Promise<Message[] | null> => {
      const { silent = false, attachIfActive = true } = opts;
      if (!silent) {
        setLoadingDetailIds((prev) => ({ ...prev, [conversationId]: true }));
        setConversationError(conversationId, null);
      }
      try {
        const detail = await api.getConversationDetail(conversationId);
        if (unmountedRef.current) return null;
        setDetailsById((prev) => ({
          ...prev,
          [conversationId]: {
            messages: detail.messages,
            workingContext: detail.workingContext,
            pendingActions: detail.pendingActions,
            tracesByMessageId: prev[conversationId]?.tracesByMessageId ?? {},
          },
        }));
        if (
          attachIfActive &&
          detail.activeRun &&
          detail.activeRun.status === "running"
        ) {
          attachToActiveRun(conversationId, detail.activeRun);
        }
        return detail.messages;
      } catch (err) {
        if (!silent && !unmountedRef.current) {
          setConversationError(
            conversationId,
            err instanceof Error ? err.message : "加载对话详情失败。",
          );
        }
        return null;
      } finally {
        if (!silent && !unmountedRef.current) {
          setLoadingDetailIds((prev) => {
            if (!prev[conversationId]) return prev;
            const next = { ...prev };
            delete next[conversationId];
            return next;
          });
        }
      }
    },
    [attachToActiveRun, setConversationError],
  );

  loadDetailRef.current = loadDetail;

  const initIfNeeded = useCallback(async () => {
    if (initializedRef.current) {
      return;
    }
    if (initializingPromiseRef.current) {
      await initializingPromiseRef.current;
      return;
    }
    const task = (async () => {
      setLoadingList(true);
      setGlobalError(null);
      try {
        const { conversations: list, activeConversationIds } =
          await api.listConversationsWithActive({ includeArchived: true });
        if (unmountedRef.current) return;
        const activeList = list.filter((c) => !c.archivedAt);
        setServerActiveIds(activeConversationIds);
        if (activeList.length > 0 && activeList[0]) {
          setConversations(list);
          let rememberedId: string | null = null;
          try {
            rememberedId = window.sessionStorage.getItem(storageKey);
          } catch {
            rememberedId = null;
          }
          // Prefer remembered conversation (if still exists), then a currently running active conversation, otherwise latest
          const preferredId =
            (rememberedId && list.some((c) => c.id === rememberedId)
              ? rememberedId
              : null) ??
            activeConversationIds.find((id) =>
              activeList.some((c) => c.id === id),
            ) ??
            activeList[0].id;
          rememberActiveId(preferredId);
          initializedRef.current = true;
          await loadDetail(preferredId);
        } else {
          const created = await api.createConversation();
          if (unmountedRef.current) return;
          setConversations([created.conversation, ...list]);
          rememberActiveId(created.conversation.id);
          setDetailsById((prev) => ({
            ...prev,
            [created.conversation.id]: {
              messages: [],
              workingContext: created.workingContext,
              pendingActions: [],
              tracesByMessageId: {},
            },
          }));
          initializedRef.current = true;
        }
      } catch (err) {
        if (!unmountedRef.current) {
          setGlobalError(
            err instanceof Error ? err.message : "无法加载对话列表。",
          );
        }
      } finally {
        if (!unmountedRef.current) {
          setLoadingList(false);
        }
        initializingPromiseRef.current = null;
      }
    })();

    initializingPromiseRef.current = task;
    await task;
  }, [loadDetail, rememberActiveId, storageKey]);

  // Re-sync and reattach active runs when browser tab / PWA returns to foreground
  useEffect(() => {
    function handleVisibilityChange() {
      if (document.visibilityState !== "visible" || unmountedRef.current) {
        return;
      }
      if (!initializedRef.current) return;
      void refreshConversationList();
      const currentActiveId = activeIdRef.current;
      if (
        currentActiveId &&
        !attachedStreamsRef.current.has(currentActiveId)
      ) {
        void loadDetail(currentActiveId, {
          silent: true,
          attachIfActive: true,
        });
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [loadDetail, refreshConversationList]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const controller of attachedStreamsRef.current.values()) {
        controller.abort();
      }
      attachedStreamsRef.current.clear();
    };
  }, []);

  const selectConversation = useCallback(
    async (id: string) => {
      if (id === activeIdRef.current) return;
      rememberActiveId(id);
      if (attachedStreamsRef.current.has(id)) {
        return;
      }
      await loadDetail(id, {
        silent: false,
        attachIfActive: true,
      });
    },
    [loadDetail, rememberActiveId],
  );

  const createConversation = useCallback(async (): Promise<string | null> => {
    setGlobalError(null);
    try {
      const created = await api.createConversation();
      if (unmountedRef.current) return null;
      setConversations((prev) => [created.conversation, ...prev]);
      rememberActiveId(created.conversation.id);
      setDetailsById((prev) => ({
        ...prev,
        [created.conversation.id]: {
          messages: [],
          workingContext: created.workingContext,
          pendingActions: [],
          tracesByMessageId: {},
        },
      }));
      return created.conversation.id;
    } catch (err) {
      setGlobalError(
        err instanceof Error ? err.message : "创建新会话失败。",
      );
      return null;
    }
  }, [rememberActiveId]);

  const renameConversation = useCallback(
    async (id: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      setConversationError(activeIdRef.current, null);
      const updated = await api.updateConversation(id, { title: trimmed });
      setConversations((prev) =>
        prev.map((c) => (c.id === id ? updated : c)),
      );
    },
    [setConversationError],
  );

  const toggleArchiveConversation = useCallback(
    async (conv: Conversation) => {
      if (runsRef.current[conv.id]) return;
      const nextArchived = !conv.archivedAt;
      setConversationError(conv.id, null);
      const updated = await api.updateConversation(conv.id, {
        archived: nextArchived,
      });
      const nextList = conversationsRef.current.map((c) =>
        c.id === conv.id ? updated : c,
      );
      setConversations(nextList);

      if (nextArchived && conv.id === activeIdRef.current) {
        const fallback = nextList.find(
          (c) => !c.archivedAt && c.id !== conv.id,
        );
        if (fallback) {
          rememberActiveId(fallback.id);
          await loadDetail(fallback.id);
        } else {
          await createConversation();
        }
      }
    },
    [createConversation, loadDetail, rememberActiveId, setConversationError],
  );

  const deleteConversation = useCallback(
    async (id: string) => {
      if (runsRef.current[id]) {
        setConversationError(
          activeIdRef.current,
          "该会话正在生成回复，请先停止生成后再删除。",
        );
        return;
      }
      setConversationError(activeIdRef.current, null);
      await api.deleteConversation(id);
      const remaining = conversationsRef.current.filter((c) => c.id !== id);
      setDetailsById((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setDraftById((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });

      if (id === activeIdRef.current) {
        const nextActive = remaining.find((c) => !c.archivedAt);
        if (nextActive) {
          setConversations(remaining);
          rememberActiveId(nextActive.id);
          await loadDetail(nextActive.id);
        } else {
          setConversations(remaining);
          await createConversation();
        }
      } else {
        setConversations(remaining);
      }
    },
    [createConversation, loadDetail, rememberActiveId, setConversationError],
  );

  const patchWorkingContext = useCallback(
    async (conversationId: string, patch: PatchWorkingContextInput) => {
      setConversationError(conversationId, null);
      const updated = await api.patchWorkingContext(conversationId, patch);
      setDetailsById((prev) => {
        const cur = prev[conversationId] ?? {
          messages: [],
          workingContext: null,
          pendingActions: [],
          tracesByMessageId: {},
        };
        return {
          ...prev,
          [conversationId]: {
            ...cur,
            workingContext: updated,
          },
        };
      });
    },
    [setConversationError],
  );

  const decidePendingAction = useCallback(
    async (
      conversationId: string,
      actionId: string,
      decision: "approve" | "reject",
      overridePayload?: Record<string, unknown>,
    ) => {
      const out = await api.decidePendingAction(actionId, {
        decision,
        ...(overridePayload ? { overridePayload } : {}),
      });
      setDetailsById((prev) => {
        const cur = prev[conversationId];
        if (!cur) return prev;
        return {
          ...prev,
          [conversationId]: {
            ...cur,
            pendingActions: cur.pendingActions.map((item) =>
              item.id === actionId ? out.pendingAction : item,
            ),
          },
        };
      });
      if (decision === "approve") {
        onDataMutated();
      }
    },
    [onDataMutated],
  );

  const approveAllPendingActions = useCallback(
    async (conversationId: string) => {
      const currentPending =
        detailsById[conversationId]?.pendingActions.filter(
          (p) => p.status === "pending",
        ) ?? [];
      if (currentPending.length === 0) return;
      setConversationError(conversationId, null);
      let anyApproved = false;
      try {
        for (const pa of currentPending) {
          const out = await api.decidePendingAction(pa.id, {
            decision: "approve",
          });
          anyApproved = true;
          setDetailsById((prev) => {
            const cur = prev[conversationId];
            if (!cur) return prev;
            return {
              ...prev,
              [conversationId]: {
                ...cur,
                pendingActions: cur.pendingActions.map((item) =>
                  item.id === pa.id ? out.pendingAction : item,
                ),
              },
            };
          });
        }
      } catch (err) {
        setConversationError(
          conversationId,
          err instanceof Error
            ? err.message
            : "批量确认过程中出现错误，请检查剩余卡片。",
        );
      } finally {
        if (anyApproved) {
          onDataMutated();
        }
      }
    },
    [detailsById, onDataMutated, setConversationError],
  );

  const setDraft = useCallback((conversationId: string, value: string) => {
    setDraftById((prev) => ({ ...prev, [conversationId]: value }));
  }, []);

  const sendMessage = useCallback(
    async (conversationId: string | null, rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      let targetId = conversationId;
      if (!targetId) {
        targetId = await createConversation();
        if (!targetId) return;
      }

      if (runsRef.current[targetId] || attachedStreamsRef.current.has(targetId)) {
        return;
      }

      setDraftById((prev) => ({ ...prev, [targetId]: "" }));
      const optimisticUserMessage: Message = {
        id: `local_user_${Date.now()}`,
        conversationId: targetId,
        role: "user",
        content: text,
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: new Date().toISOString(),
      };

      void startStreamSession({
        conversationId: targetId,
        mode: "send",
        content: text,
        initialSeq: 0,
        initialText: "",
        initialTraces: [],
        initialPendingActions: [],
        initialWorkingContext:
          detailsById[targetId]?.workingContext ?? null,
        optimisticUserMessage,
      });
    },
    [createConversation, detailsById, startStreamSession],
  );

  const stopRun = useCallback(
    async (conversationId: string) => {
      setRunsById((prev) => {
        const cur = prev[conversationId];
        if (!cur) return prev;
        return {
          ...prev,
          [conversationId]: { ...cur, status: "stopping" },
        };
      });

      try {
        const out = await api.cancelConversationRun(conversationId);
        if (!out.cancelled) {
          attachedStreamsRef.current.get(conversationId)?.abort();
          setRunsById((prev) => {
            if (!prev[conversationId]) return prev;
            const next = { ...prev };
            delete next[conversationId];
            return next;
          });
          await loadDetail(conversationId, {
            silent: true,
            attachIfActive: false,
          });
        }
      } catch (err) {
        setConversationError(
          conversationId,
          err instanceof Error ? err.message : "停止生成失败，请稍后重试。",
        );
      }
    },
    [loadDetail, setConversationError],
  );

  const clearError = useCallback(
    (conversationId?: string | null) => {
      if (conversationId) {
        setConversationError(conversationId, null);
      } else {
        setGlobalError(null);
      }
    },
    [setConversationError],
  );

  const activeStreamingIds = useMemo(() => {
    const merged = new Set<string>([
      ...Object.keys(runsById),
      ...serverActiveIds,
    ]);
    return [...merged];
  }, [runsById, serverActiveIds]);

  const loadingDetail = activeId ? Boolean(loadingDetailIds[activeId]) : false;

  const value = useMemo<ChatRunStoreValue>(
    () => ({
      conversations,
      activeId,
      activeStreamingIds,
      anyStreaming: activeStreamingIds.length > 0,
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
      clearError,
    }),
    [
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
      clearError,
    ],
  );

  return (
    <ChatRunStoreContext.Provider value={value}>
      {children}
    </ChatRunStoreContext.Provider>
  );
}

export function useChatRunStore(): ChatRunStoreValue {
  const ctx = useContext(ChatRunStoreContext);
  if (!ctx) {
    throw new Error("useChatRunStore must be used inside ChatRunProvider");
  }
  return ctx;
}
