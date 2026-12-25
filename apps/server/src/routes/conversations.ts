import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
  SendMessageInputSchema,
  type ConversationCommandEvent,
  type SequencedConversationEvent,
} from "@agent-meal/protocol";
import { AppError, getTraceContext } from "@agent-meal/core";
import { KAFKA_TOPICS } from "@agent-meal/adapters";
import {
  convEventsChannel,
  isTerminalAgentEventType,
  parseActiveConvValue,
  parseSequencedEventRaw,
} from "../conversation-coordinator.js";
import type { ServerHonoApp, ServerRouteDeps } from "./types.js";

export function registerConversationRoutes(
  app: ServerHonoApp,
  deps: ServerRouteDeps,
): void {
  const {
    sseKeepaliveMs,
    creditService,
    coordinator,
    conversationRunStore,
    eventBus,
    pubSub,
    ids,
    activeSseControllers,
    buildTenantServices,
  } = deps;

  const streamSequencedRunEventsToSse = (
    c: Context,
    params: {
      afterSeq: number;
      initialHistory: SequencedConversationEvent[];
      bufferedLive: SequencedConversationEvent[];
      attachLiveHandler: (
        handler: (ev: SequencedConversationEvent) => void,
      ) => void;
      unsubscribe: () => Promise<void>;
    },
  ) => {
    const streamAbortController = new AbortController();
    activeSseControllers.add(streamAbortController);

    return streamSSE(c, async (stream) => {
      let streamAborted = false;
      let terminalEnqueued = false;
      let writeChain: Promise<void> = Promise.resolve();
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const deliveredSeqs = new Set<number>();

      const abortLocalStream = () => {
        if (streamAborted) return;
        streamAborted = true;
        resolveDone();
      };

      const finishLocalStream = () => {
        terminalEnqueued = true;
        resolveDone();
      };

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (streamAborted || stream.aborted) return;
            await fn();
          })
          .catch(() => {
            abortLocalStream();
          });
      };

      const emitEntry = (entry: SequencedConversationEvent) => {
        if (terminalEnqueued || streamAborted) {
          return;
        }
        if (entry.seq <= params.afterSeq || deliveredSeqs.has(entry.seq)) {
          return;
        }
        deliveredSeqs.add(entry.seq);
        enqueueWrite(() =>
          stream.writeSSE({
            id: String(entry.seq),
            event: entry.event.type,
            data: JSON.stringify(entry.event),
          }),
        );
        if (isTerminalAgentEventType(entry.event.type)) {
          finishLocalStream();
        }
      };

      const keepaliveTimer = setInterval(() => {
        if (!terminalEnqueued && !streamAborted) {
          enqueueWrite(() => stream.write(": ping\n\n"));
        }
      }, sseKeepaliveMs);
      keepaliveTimer.unref?.();

      if (c.req.raw.signal.aborted || streamAbortController.signal.aborted) {
        abortLocalStream();
      } else {
        c.req.raw.signal.addEventListener("abort", abortLocalStream, {
          once: true,
        });
        streamAbortController.signal.addEventListener(
          "abort",
          abortLocalStream,
          { once: true },
        );
      }
      stream.onAbort(abortLocalStream);

      try {
        const sortedHistory = [...params.initialHistory].sort(
          (a, b) => a.seq - b.seq,
        );
        for (const entry of sortedHistory) {
          if (terminalEnqueued || streamAborted) break;
          emitEntry(entry);
        }

        const sortedBuffered = [...params.bufferedLive].sort(
          (a, b) => a.seq - b.seq,
        );
        for (const entry of sortedBuffered) {
          if (terminalEnqueued || streamAborted) break;
          emitEntry(entry);
        }

        if (!terminalEnqueued && !streamAborted) {
          params.attachLiveHandler(emitEntry);
          await donePromise;
        }
        await writeChain;
      } finally {
        clearInterval(keepaliveTimer);
        streamAborted = true;
        await params.unsubscribe().catch(() => {});
        c.req.raw.signal.removeEventListener("abort", abortLocalStream);
        streamAbortController.signal.removeEventListener(
          "abort",
          abortLocalStream,
        );
        activeSseControllers.delete(streamAbortController);
      }
    });
  };

  app.get("/api/v1/conversations", async (c) => {
    const user = c.get("user");
    const query = c.req.query();
    const tenant = buildTenantServices(user.id);
    const [conversations, activeConversationIds] = await Promise.all([
      tenant.conversationService.listConversations({
        includeArchived: query.includeArchived === "true" ? true : undefined,
        archivedOnly: query.archivedOnly === "true" ? true : undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
      }),
      coordinator.getActiveConversationIds(user.id),
    ]);
    return c.json({ conversations, activeConversationIds });
  });

  app.post("/api/v1/conversations", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const tenant = buildTenantServices(c.get("user").id);
    const created = await tenant.conversationService.createConversation(body);
    return c.json(created, 201);
  });

  app.get("/api/v1/conversations/:id", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const tenant = buildTenantServices(user.id);
    const [detail, activeRun] = await Promise.all([
      tenant.conversationService.getConversationDetail(conversationId),
      coordinator.getActiveRunView(user.id, conversationId),
    ]);
    return c.json({ ...detail, activeRun });
  });

  app.patch("/api/v1/conversations/:id", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const conversation = await tenant.conversationService.updateConversation(
      c.req.param("id"),
      body,
    );
    return c.json({ conversation });
  });

  app.delete("/api/v1/conversations/:id", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    if (await coordinator.isConversationRunning(user.id, conversationId)) {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请先停止生成后再删除。",
        statusCode: 409,
        retryable: true,
      });
    }
    const tenant = buildTenantServices(user.id);
    await tenant.conversationService.deleteConversation(conversationId);
    return c.json({ deleted: true });
  });

  app.patch("/api/v1/conversations/:id/working-context", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const workingContext = await tenant.conversationService.patchWorkingContext(
      c.req.param("id"),
      body,
    );
    return c.json({ workingContext });
  });

  app.post("/api/v1/conversations/:id/messages", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const rawBody = await c.req.json();
    const { content } = SendMessageInputSchema.parse(rawBody);

    const tenant = buildTenantServices(user.id);
    const existingConv =
      await tenant.repos.conversations.findConversationById(conversationId);
    if (!existingConv) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }

    const { runId, startedAt } = await coordinator.acquireRun({
      userId: user.id,
      conversationId,
    });

    let freeze;
    try {
      freeze = await creditService.freezeForChat(user.id, runId);
    } catch (err) {
      await coordinator.releaseRun(user.id, conversationId, runId).catch(
        () => {},
      );
      throw err;
    }

    const bufferedLive: SequencedConversationEvent[] = [];
    let liveHandler: ((entry: SequencedConversationEvent) => void) | null =
      null;
    let unsubscribe: () => Promise<void>;
    try {
      unsubscribe = await pubSub.subscribe(
        convEventsChannel(runId),
        (rawMsg) => {
          const parsed = parseSequencedEventRaw(rawMsg);
          if (!parsed) return;
          if (liveHandler) {
            liveHandler(parsed);
          } else {
            bufferedLive.push(parsed);
          }
        },
      );
    } catch (err) {
      await coordinator.releaseRun(user.id, conversationId, runId).catch(
        () => {},
      );
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "conversation_run",
          referenceId: runId,
          reason: "对话事件通道订阅失败退还额度",
        })
        .catch(() => {});
      throw err;
    }

    const trace = getTraceContext();
    const command: ConversationCommandEvent = {
      commandId: ids.nextId("cmd"),
      runId,
      traceId: trace?.traceId ?? ids.nextId("trc"),
      requestId: trace?.requestId ?? ids.nextId("req"),
      userId: user.id,
      conversationId,
      content,
      creditReservationId: freeze.reservationId,
      createdAt: startedAt,
    };

    try {
      await eventBus.publish(
        KAFKA_TOPICS.CONVERSATION_COMMANDS,
        conversationId,
        command,
        {
          "x-trace-id": command.traceId,
          "x-request-id": command.requestId,
          "x-user-id": user.id,
        },
      );
    } catch (err) {
      await unsubscribe().catch(() => {});
      await coordinator.releaseRun(user.id, conversationId, runId).catch(
        () => {},
      );
      await creditService
        .refundOnFailureOrCacheHit({
          userId: user.id,
          frozenCredits: freeze.frozenCredits,
          referenceType: "conversation_run",
          referenceId: runId,
          reason: "对话指令投递 Kafka 失败退还额度",
        })
        .catch(() => {});

      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "对话指令入队失败，请稍后重试。",
        statusCode: 503,
        retryable: true,
      });
    }

    const rawHistory = await pubSub.readRunEvents(runId, 0, -1);
    const initialHistory = rawHistory
      .map(parseSequencedEventRaw)
      .filter((e): e is SequencedConversationEvent => e !== null);

    return streamSequencedRunEventsToSse(c, {
      afterSeq: 0,
      initialHistory,
      bufferedLive,
      attachLiveHandler: (handler) => {
        liveHandler = handler;
      },
      unsubscribe,
    });
  });

  app.get("/api/v1/conversations/:id/stream", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const tenant = buildTenantServices(user.id);
    const existingConv =
      await tenant.repos.conversations.findConversationById(conversationId);
    if (!existingConv) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }

    const rawActive = await conversationRunStore.getActiveConversation(
      user.id,
      conversationId,
    );
    const parsedActive = rawActive ? parseActiveConvValue(rawActive) : null;
    if (!parsedActive) {
      return c.body(null, 204);
    }

    const rawAfterSeq =
      c.req.query("afterSeq") ?? c.req.header("last-event-id") ?? "0";
    const parsedSeq = Number(rawAfterSeq);
    const afterSeq =
      Number.isFinite(parsedSeq) && parsedSeq >= 0 ? Math.floor(parsedSeq) : 0;

    const bufferedLive: SequencedConversationEvent[] = [];
    let liveHandler: ((entry: SequencedConversationEvent) => void) | null =
      null;
    const unsubscribe = await pubSub.subscribe(
      convEventsChannel(parsedActive.runId),
      (rawMsg) => {
        const parsed = parseSequencedEventRaw(rawMsg);
        if (!parsed) return;
        if (liveHandler) {
          liveHandler(parsed);
        } else {
          bufferedLive.push(parsed);
        }
      },
    );

    let rawHistory: string[];
    try {
      rawHistory = await pubSub.readRunEvents(parsedActive.runId, 0, -1);
    } catch (err) {
      await unsubscribe().catch(() => {});
      throw err;
    }

    const initialHistory = rawHistory
      .map(parseSequencedEventRaw)
      .filter((e): e is SequencedConversationEvent => e !== null);

    let historyMaxSeq = 0;
    let historyTerminal = false;
    for (const entry of initialHistory) {
      if (entry.seq > historyMaxSeq) historyMaxSeq = entry.seq;
      if (isTerminalAgentEventType(entry.event.type)) {
        historyTerminal = true;
      }
    }

    const isRunTerminal =
      historyTerminal ||
      (parsedActive.status !== undefined && parsedActive.status !== "running");

    if (
      isRunTerminal &&
      historyMaxSeq <= afterSeq &&
      bufferedLive.every((e) => e.seq <= afterSeq)
    ) {
      await unsubscribe().catch(() => {});
      return c.body(null, 204);
    }

    return streamSequencedRunEventsToSse(c, {
      afterSeq,
      initialHistory,
      bufferedLive,
      attachLiveHandler: (handler) => {
        liveHandler = handler;
      },
      unsubscribe,
    });
  });

  app.post("/api/v1/conversations/:id/cancel", async (c) => {
    const user = c.get("user");
    const conversationId = c.req.param("id");
    const tenant = buildTenantServices(user.id);
    const existingConv =
      await tenant.repos.conversations.findConversationById(conversationId);
    if (!existingConv) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到对话会话: ${conversationId}`,
        statusCode: 404,
      });
    }
    const cancelled = await coordinator.cancelRun(user.id, conversationId);
    return c.json({ cancelled, conversationId });
  });
}
