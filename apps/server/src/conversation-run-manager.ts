import type {
  ActiveConversationRunView,
  ActiveRunToolTrace,
  AgentSseEvent,
  PendingAction,
  UserAccount,
  WorkingContext,
} from "@agent-meal/protocol";
import {
  AppError,
  type Clock,
  type IdGenerator,
  type QuotaReservation,
  type QuotaService,
} from "@agent-meal/core";
import type { LogSink } from "./rotating-log-sink.js";
import type { TenantScopeManager } from "./tenant-scope.js";

export const DEFAULT_MAX_CONCURRENT_RUNS_PER_USER = 3;
export const DEFAULT_COMPLETED_RUN_RETENTION_MS = 30_000;

export interface SequencedSseEvent {
  seq: number;
  event: AgentSseEvent;
}

export interface RunSubscriber {
  onEvent: (entry: SequencedSseEvent) => void;
  onEnd: () => void;
}

export interface ManagedConversationRun {
  readonly runId: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly startedAt: string;
  status: "running" | "done" | "cancelled" | "error";
  seq: number;
  text: string;
  toolTraces: ActiveRunToolTrace[];
  pendingActions: PendingAction[];
  workingContext: WorkingContext | null;
  readonly events: SequencedSseEvent[];
  readonly controller: AbortController;
  readonly subscribers: Set<RunSubscriber>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

export interface ConversationRunManagerOptions {
  tenantScope: TenantScopeManager;
  quotaService: QuotaService;
  clock: Clock;
  ids: IdGenerator;
  logSink: LogSink;
  hasCustomPiStreamFn: boolean;
  maxConcurrentRunsPerUser?: number;
  completedRunRetentionMs?: number;
}

export class ConversationRunManager {
  private readonly runs = new Map<string, ManagedConversationRun>();
  private readonly maxConcurrentRunsPerUser: number;
  private readonly completedRunRetentionMs: number;
  private disposed = false;

  constructor(private readonly options: ConversationRunManagerOptions) {
    this.maxConcurrentRunsPerUser = Math.max(
      1,
      options.maxConcurrentRunsPerUser ?? DEFAULT_MAX_CONCURRENT_RUNS_PER_USER,
    );
    this.completedRunRetentionMs = Math.max(
      0,
      options.completedRunRetentionMs ?? DEFAULT_COMPLETED_RUN_RETENTION_MS,
    );
  }

  private runKey(userId: string, conversationId: string): string {
    return `${userId}:${conversationId}`;
  }

  private countActiveRunsForUser(userId: string): number {
    let count = 0;
    for (const run of this.runs.values()) {
      if (run.userId === userId && run.status === "running") {
        count += 1;
      }
    }
    return count;
  }

  isConversationRunning(userId: string, conversationId: string): boolean {
    const run = this.runs.get(this.runKey(userId, conversationId));
    return run?.status === "running";
  }

  getActiveConversationIds(userId: string): string[] {
    const active: string[] = [];
    for (const run of this.runs.values()) {
      if (run.userId === userId && run.status === "running") {
        active.push(run.conversationId);
      }
    }
    return active;
  }

  getRun(
    userId: string,
    conversationId: string,
  ): ManagedConversationRun | null {
    return this.runs.get(this.runKey(userId, conversationId)) ?? null;
  }

  getActiveRunView(
    userId: string,
    conversationId: string,
  ): ActiveConversationRunView | null {
    const run = this.runs.get(this.runKey(userId, conversationId));
    if (!run || run.status !== "running") {
      return null;
    }
    return {
      runId: run.runId,
      conversationId: run.conversationId,
      status: run.status,
      seq: run.seq,
      text: run.text,
      toolTraces: run.toolTraces.map((trace) => ({ ...trace })),
      pendingActions: [...run.pendingActions],
      workingContext: run.workingContext,
      startedAt: run.startedAt,
    };
  }

  startRun(params: {
    user: UserAccount;
    conversationId: string;
    content: string;
    requestPath: string;
  }): ManagedConversationRun {
    const { user, conversationId, content, requestPath } = params;
    const key = this.runKey(user.id, conversationId);
    const existing = this.runs.get(key);
    if (existing?.status === "running") {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请等待本轮完成后再发送。",
        statusCode: 409,
        retryable: true,
      });
    }

    if (this.countActiveRunsForUser(user.id) >= this.maxConcurrentRunsPerUser) {
      throw new AppError({
        code: "RATE_LIMITED",
        message: `同时进行的对话数量已达上限（最多 ${this.maxConcurrentRunsPerUser} 个），请等待其中一个完成后再发送。`,
        statusCode: 429,
        retryable: true,
      });
    }

    const lease = this.options.tenantScope.acquire(user.id);
    const { tenant } = lease;
    let reservation: QuotaReservation | null = null;
    try {
      tenant.conversationService.getConversationDetail(conversationId);
      if (tenant.agentService.isConversationBusy(conversationId)) {
        throw new AppError({
          code: "CONVERSATION_BUSY",
          message: "当前会话正在生成回复，请等待本轮完成后再发送。",
          statusCode: 409,
          retryable: true,
        });
      }

      if (!this.options.hasCustomPiStreamFn && !tenant.hasSharedApiKey()) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "管理员尚未配置模型服务，请联系管理员在管理后台完成配置。",
          statusCode: 400,
        });
      }

      reservation = this.options.quotaService.reserveSharedQuota(user, "chat");
    } catch (err) {
      lease.release();
      throw err;
    }

    if (existing?.cleanupTimer) {
      clearTimeout(existing.cleanupTimer);
    }

    const run: ManagedConversationRun = {
      runId: this.options.ids.nextId("run"),
      userId: user.id,
      conversationId,
      startedAt: this.options.clock.now().toISOString(),
      status: "running",
      seq: 0,
      text: "",
      toolTraces: [],
      pendingActions: [],
      workingContext: null,
      events: [],
      controller: new AbortController(),
      subscribers: new Set<RunSubscriber>(),
    };
    this.runs.set(key, run);

    let hasProducedOutput = false;
    let quotaRefunded = false;

    const refundQuotaOnce = (reasonMessage: string) => {
      if (!reservation || quotaRefunded || this.disposed) return;
      quotaRefunded = true;
      try {
        this.options.quotaService.refundSharedQuota(reservation);
        this.options.logSink.write({
          level: "info",
          timestamp: this.options.clock.now().toISOString(),
          path: requestPath,
          code: "QUOTA_REFUNDED",
          message: reasonMessage,
          details: { userId: user.id, kind: "chat" },
        });
      } catch {
        // Database may already be closed during forced test teardown
      }
    };

    const upsertPendingAction = (pa: PendingAction) => {
      const idx = run.pendingActions.findIndex((item) => item.id === pa.id);
      if (idx >= 0) {
        run.pendingActions[idx] = pa;
      } else {
        run.pendingActions.push(pa);
      }
    };

    const publish = (event: AgentSseEvent) => {
      run.seq += 1;
      const entry: SequencedSseEvent = { seq: run.seq, event };
      run.events.push(entry);

      switch (event.type) {
        case "text_delta":
          run.text += event.delta;
          break;
        case "tool_start":
          run.toolTraces.push({
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: "running",
          });
          break;
        case "tool_end":
          for (let i = 0; i < run.toolTraces.length; i += 1) {
            if (run.toolTraces[i]?.toolCallId === event.toolCallId) {
              run.toolTraces[i] = {
                ...run.toolTraces[i]!,
                status: event.isError ? "error" : "done",
              };
            }
          }
          break;
        case "working_context_updated":
          run.workingContext = event.workingContext;
          break;
        case "pending_action_created":
          upsertPendingAction(event.pendingAction);
          break;
        case "done":
        case "cancelled":
          run.workingContext = event.workingContext;
          for (const pa of event.pendingActions) {
            upsertPendingAction(pa);
          }
          break;
        case "error":
          break;
      }

      for (const subscriber of [...run.subscribers]) {
        try {
          subscriber.onEvent(entry);
        } catch {
          run.subscribers.delete(subscriber);
        }
      }
    };

    void (async () => {
      try {
        const result = await tenant.agentService.sendMessage(
          conversationId,
          content,
          {
            onEvent: (ev) => {
              if (
                (ev.type === "text_delta" && ev.delta.length > 0) ||
                ev.type === "tool_end" ||
                ev.type === "done"
              ) {
                hasProducedOutput = true;
              }
              if (ev.type === "cancelled" && ev.assistantMessageId === null) {
                refundQuotaOnce(
                  "对话在产出正文前被主动停止，已回滚本次共享对话配额。",
                );
              }
              publish(ev);
            },
            signal: run.controller.signal,
          },
        );
        if (result.cancelled) {
          run.status = "cancelled";
          if (result.assistantMessage === null) {
            refundQuotaOnce(
              "对话在产出正文前被主动停止，已回滚本次共享对话配额。",
            );
          }
        } else {
          run.status = "done";
        }
      } catch (err) {
        run.status = "error";
        if (!hasProducedOutput) {
          refundQuotaOnce(
            "对话上游失败且未产出有效回复，已回滚本次共享对话配额。",
          );
        }
        const appErr =
          err instanceof AppError
            ? err
            : new AppError({
                code: "INTERNAL_ERROR",
                message:
                  err instanceof Error ? err.message : "对话处理失败，请重试。",
                statusCode: 500,
                retryable: true,
              });
        if (!this.disposed) {
          this.options.logSink.write({
            level: "error",
            timestamp: this.options.clock.now().toISOString(),
            path: requestPath,
            code: appErr.code,
            message: appErr.message,
          });
        }
        publish({
          type: "error",
          code: appErr.code,
          message: appErr.message,
          retryable: appErr.retryable,
        });
      } finally {
        for (const subscriber of [...run.subscribers]) {
          try {
            subscriber.onEnd();
          } catch {
            // ignore subscriber cleanup errors
          }
        }
        run.subscribers.clear();
        lease.release();

        if (!this.disposed) {
          if (this.completedRunRetentionMs === 0) {
            if (this.runs.get(key) === run) {
              this.runs.delete(key);
            }
          } else {
            run.cleanupTimer = setTimeout(() => {
              if (this.runs.get(key) === run) {
                this.runs.delete(key);
              }
            }, this.completedRunRetentionMs);
            run.cleanupTimer.unref?.();
          }
        }
      }
    })();

    return run;
  }

  subscribeRun(
    run: ManagedConversationRun,
    afterSeq: number,
    subscriber: RunSubscriber,
  ): () => void {
    const startSeq = Number.isFinite(afterSeq) && afterSeq > 0 ? afterSeq : 0;
    for (const entry of run.events) {
      if (entry.seq > startSeq) {
        subscriber.onEvent(entry);
      }
    }

    if (run.status !== "running") {
      subscriber.onEnd();
      return () => {};
    }

    run.subscribers.add(subscriber);
    return () => {
      run.subscribers.delete(subscriber);
    };
  }

  cancelRun(userId: string, conversationId: string): boolean {
    const run = this.runs.get(this.runKey(userId, conversationId));
    if (!run || run.status !== "running") {
      return false;
    }
    run.controller.abort();
    return true;
  }

  cancelAllForUser(userId: string): number {
    let count = 0;
    for (const run of this.runs.values()) {
      if (run.userId === userId && run.status === "running") {
        run.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  abortAll(): void {
    for (const run of this.runs.values()) {
      if (run.cleanupTimer) {
        clearTimeout(run.cleanupTimer);
        run.cleanupTimer = undefined;
      }
      if (run.status === "running") {
        run.controller.abort();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.abortAll();
    this.runs.clear();
  }
}
