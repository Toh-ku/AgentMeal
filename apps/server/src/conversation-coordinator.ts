import {
  SequencedConversationEventSchema,
  type ActiveConversationRunView,
  type ActiveRunToolTrace,
  type ConversationCancelSignal,
  type PendingAction,
  type SequencedConversationEvent,
  type WorkingContext,
} from "@agent-meal/protocol";
import { AppError, type Clock, type IdGenerator, type PubSub } from "@agent-meal/core";
import type { createRedisClient } from "@agent-meal/adapters";

type RedisClient = ReturnType<typeof createRedisClient>;

export const DEFAULT_MAX_CONCURRENT_RUNS_PER_USER = 3;
export const ACTIVE_CONV_TTL_SECONDS = 120;
export const USER_ACTIVE_RUNS_TTL_SECONDS = 600;
export const RUN_META_TTL_SECONDS = 600;
export const RUN_CANCEL_TTL_SECONDS = 300;

export interface RunEventPubSub extends PubSub {
  readRunEvents(
    runId: string,
    start?: number,
    stop?: number,
  ): Promise<string[]>;
}

export interface ConversationRunRedisStore {
  setActiveConversationNx(
    userId: string,
    conversationId: string,
    value: string,
    ttlSeconds: number,
  ): Promise<boolean>;
  replaceActiveConversationIfMatch?(
    userId: string,
    conversationId: string,
    expectedValue: string,
    newValue: string,
    ttlSeconds: number,
  ): Promise<boolean>;
  getActiveConversation(
    userId: string,
    conversationId: string,
  ): Promise<string | null>;
  deleteActiveConversation(
    userId: string,
    conversationId: string,
  ): Promise<void>;
  listActiveConversationKeys(
    userId: string,
  ): Promise<Array<{ conversationId: string; rawValue: string }>>;
  addUserActiveRun(
    userId: string,
    runId: string,
    ttlSeconds: number,
  ): Promise<void>;
  listUserActiveRuns(userId: string): Promise<string[]>;
  removeUserActiveRun(userId: string, runId: string): Promise<void>;
  setRunMeta(runId: string, json: string, ttlSeconds: number): Promise<void>;
  getRunMeta(runId: string): Promise<string | null>;
  deleteRunMeta(runId: string): Promise<void>;
  setRunCancelled(runId: string, ttlSeconds: number): Promise<void>;
}

interface RunMetaRecord {
  runId: string;
  userId: string;
  conversationId: string;
  status: "running" | "done" | "cancelled" | "error";
  startedAt: string;
}

export function activeConvRedisKey(
  userId: string,
  conversationId: string,
): string {
  return `conv:active:${userId}:${conversationId}`;
}

export function userActiveRunsRedisKey(userId: string): string {
  return `user:active_runs:${userId}`;
}

export function runMetaRedisKey(runId: string): string {
  return `run:meta:${runId}`;
}

export function runCancelRedisKey(runId: string): string {
  return `run:cancel:${runId}`;
}

export function convEventsChannel(runId: string): string {
  return `conv:events:${runId}`;
}

export function convCancelChannel(conversationId: string): string {
  return `conv:cancel:${conversationId}`;
}

export function createRedisConversationRunStore(
  redis: RedisClient,
): ConversationRunRedisStore {
  return {
    async setActiveConversationNx(
      userId,
      conversationId,
      value,
      ttlSeconds,
    ): Promise<boolean> {
      const res = await redis.set(
        activeConvRedisKey(userId, conversationId),
        value,
        "EX",
        Math.max(1, Math.floor(ttlSeconds)),
        "NX",
      );
      return res === "OK";
    },

    async replaceActiveConversationIfMatch(
      userId,
      conversationId,
      expectedValue,
      newValue,
      ttlSeconds,
    ): Promise<boolean> {
      const script = `
        if redis.call("GET", KEYS[1]) == ARGV[1] then
          redis.call("SET", KEYS[1], ARGV[2], "EX", tonumber(ARGV[3]))
          return 1
        end
        return 0
      `;
      const res = await redis.eval(
        script,
        1,
        activeConvRedisKey(userId, conversationId),
        expectedValue,
        newValue,
        String(Math.max(1, Math.floor(ttlSeconds))),
      );
      return Number(res) === 1;
    },

    async getActiveConversation(userId, conversationId): Promise<string | null> {
      return redis.get(activeConvRedisKey(userId, conversationId));
    },

    async deleteActiveConversation(userId, conversationId): Promise<void> {
      await redis.del(activeConvRedisKey(userId, conversationId));
    },

    async listActiveConversationKeys(
      userId,
    ): Promise<Array<{ conversationId: string; rawValue: string }>> {
      const prefix = `conv:active:${userId}:`;
      const keys: string[] = [];
      let cursor = "0";
      do {
        const [nextCursor, batch] = await redis.scan(
          cursor,
          "MATCH",
          `${prefix}*`,
          "COUNT",
          100,
        );
        cursor = nextCursor;
        keys.push(...batch);
      } while (cursor !== "0");

      if (keys.length === 0) return [];
      const values = await redis.mget(...keys);
      const result: Array<{ conversationId: string; rawValue: string }> = [];
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        const rawValue = values[i];
        if (!rawValue) continue;
        result.push({
          conversationId: key.slice(prefix.length),
          rawValue,
        });
      }
      return result;
    },

    async addUserActiveRun(userId, runId, ttlSeconds): Promise<void> {
      const key = userActiveRunsRedisKey(userId);
      const pipeline = redis.multi();
      pipeline.sadd(key, runId);
      pipeline.expire(key, Math.max(1, Math.floor(ttlSeconds)));
      await pipeline.exec();
    },

    async listUserActiveRuns(userId): Promise<string[]> {
      return redis.smembers(userActiveRunsRedisKey(userId));
    },

    async removeUserActiveRun(userId, runId): Promise<void> {
      await redis.srem(userActiveRunsRedisKey(userId), runId);
    },

    async setRunMeta(runId, json, ttlSeconds): Promise<void> {
      await redis.set(
        runMetaRedisKey(runId),
        json,
        "EX",
        Math.max(1, Math.floor(ttlSeconds)),
      );
    },

    async getRunMeta(runId): Promise<string | null> {
      return redis.get(runMetaRedisKey(runId));
    },

    async deleteRunMeta(runId): Promise<void> {
      await redis.del(runMetaRedisKey(runId));
    },

    async setRunCancelled(runId, ttlSeconds): Promise<void> {
      await redis.set(
        runCancelRedisKey(runId),
        "1",
        "EX",
        Math.max(1, Math.floor(ttlSeconds)),
      );
    },
  };
}

export function parseActiveConvValue(raw: string): {
  runId: string;
  status?: "running" | "done" | "cancelled" | "error";
  startedAt?: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        runId?: unknown;
        status?: unknown;
        startedAt?: unknown;
      };
      if (typeof parsed.runId === "string" && parsed.runId.length > 0) {
        let status: "running" | "done" | "cancelled" | "error" | undefined;
        if (
          parsed.status === "running" ||
          parsed.status === "done" ||
          parsed.status === "cancelled" ||
          parsed.status === "error"
        ) {
          status = parsed.status;
        } else if (parsed.status === "completed") {
          status = "done";
        } else if (parsed.status === "failed") {
          status = "error";
        }
        return {
          runId: parsed.runId,
          status,
          startedAt:
            typeof parsed.startedAt === "string" ? parsed.startedAt : undefined,
        };
      }
    } catch {
      return null;
    }
  }
  return { runId: trimmed };
}

export function parseSequencedEventRaw(
  raw: string,
): SequencedConversationEvent | null {
  try {
    const json = JSON.parse(raw) as unknown;
    const parsed = SequencedConversationEventSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function isTerminalAgentEventType(
  type: SequencedConversationEvent["event"]["type"],
): boolean {
  return type === "done" || type === "cancelled" || type === "error";
}

export function reduceActiveRunView(params: {
  runId: string;
  conversationId: string;
  startedAtFallback: string;
  initialStatus?: "running" | "done" | "cancelled" | "error";
  rawEvents: string[];
}): ActiveConversationRunView {
  let seq = 0;
  let status: "running" | "done" | "cancelled" | "error" =
    params.initialStatus ?? "running";
  let text = "";
  const toolTraces: ActiveRunToolTrace[] = [];
  const pendingActions: PendingAction[] = [];
  let workingContext: WorkingContext | null = null;
  let startedAt = params.startedAtFallback;

  const upsertPendingAction = (pa: PendingAction) => {
    const idx = pendingActions.findIndex((item) => item.id === pa.id);
    if (idx >= 0) {
      pendingActions[idx] = pa;
    } else {
      pendingActions.push(pa);
    }
  };

  const parsedEvents: SequencedConversationEvent[] = [];
  const seenSeqs = new Set<number>();
  for (const raw of params.rawEvents) {
    const ev = parseSequencedEventRaw(raw);
    if (!ev) continue;
    if (seenSeqs.has(ev.seq)) continue;
    seenSeqs.add(ev.seq);
    parsedEvents.push(ev);
  }
  parsedEvents.sort((a, b) => a.seq - b.seq);

  if (parsedEvents[0]?.timestamp && !startedAt) {
    startedAt = parsedEvents[0].timestamp;
  }

  for (const entry of parsedEvents) {
    if (entry.seq > seq) {
      seq = entry.seq;
    }
    const ev = entry.event;
    switch (ev.type) {
      case "text_delta":
        text += ev.delta;
        break;
      case "tool_start":
        toolTraces.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          status: "running",
        });
        break;
      case "tool_end":
        for (let i = 0; i < toolTraces.length; i += 1) {
          if (toolTraces[i]?.toolCallId === ev.toolCallId) {
            toolTraces[i] = {
              ...toolTraces[i]!,
              status: ev.isError ? "error" : "done",
            };
          }
        }
        break;
      case "working_context_updated":
        workingContext = ev.workingContext;
        break;
      case "pending_action_created":
        upsertPendingAction(ev.pendingAction);
        break;
      case "done":
        status = "done";
        workingContext = ev.workingContext;
        for (const pa of ev.pendingActions) {
          upsertPendingAction(pa);
        }
        break;
      case "cancelled":
        status = "cancelled";
        workingContext = ev.workingContext;
        for (const pa of ev.pendingActions) {
          upsertPendingAction(pa);
        }
        break;
      case "error":
        status = "error";
        break;
    }
  }

  return {
    runId: params.runId,
    conversationId: params.conversationId,
    status,
    seq,
    text,
    toolTraces,
    pendingActions,
    workingContext,
    startedAt,
  };
}

export class ConversationCoordinator {
  private readonly maxConcurrentRunsPerUser: number;

  constructor(
    private readonly store: ConversationRunRedisStore,
    private readonly pubSub: RunEventPubSub,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    options?: { maxConcurrentRunsPerUser?: number },
  ) {
    this.maxConcurrentRunsPerUser = Math.max(
      1,
      options?.maxConcurrentRunsPerUser ?? DEFAULT_MAX_CONCURRENT_RUNS_PER_USER,
    );
  }

  private async readMeta(runId: string): Promise<RunMetaRecord | null> {
    const raw = await this.store.getRunMeta(runId);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RunMetaRecord;
    } catch {
      return null;
    }
  }

  async getActiveConversationIds(userId: string): Promise<string[]> {
    const activeConvIds = new Set<string>();
    const validRunIds = new Set<string>();

    const [activeKeys, memberRunIds] = await Promise.all([
      this.store.listActiveConversationKeys(userId),
      this.store.listUserActiveRuns(userId),
    ]);

    for (const { conversationId, rawValue } of activeKeys) {
      const parsed = parseActiveConvValue(rawValue);
      if (!parsed) continue;
      if (parsed.status && parsed.status !== "running") {
        continue;
      }
      const rawEvents = await this.pubSub.readRunEvents(parsed.runId, 0, -1);
      const view = reduceActiveRunView({
        runId: parsed.runId,
        conversationId,
        startedAtFallback: parsed.startedAt ?? this.clock.now().toISOString(),
        initialStatus: parsed.status,
        rawEvents,
      });
      if (view.status === "running") {
        activeConvIds.add(conversationId);
        validRunIds.add(parsed.runId);
      }
    }

    // Prune stale runIds from user:active_runs:<userId>
    for (const runId of memberRunIds) {
      if (validRunIds.has(runId)) continue;
      const meta = await this.readMeta(runId);
      if (!meta) {
        await this.store.removeUserActiveRun(userId, runId);
        continue;
      }
      const activeRaw = await this.store.getActiveConversation(
        userId,
        meta.conversationId,
      );
      const parsed = activeRaw ? parseActiveConvValue(activeRaw) : null;
      if (!parsed || parsed.runId !== runId) {
        await this.store.removeUserActiveRun(userId, runId);
        continue;
      }
      const rawEvents = await this.pubSub.readRunEvents(runId, 0, -1);
      const view = reduceActiveRunView({
        runId,
        conversationId: meta.conversationId,
        startedAtFallback: meta.startedAt,
        initialStatus: parsed.status,
        rawEvents,
      });
      if (view.status === "running") {
        activeConvIds.add(meta.conversationId);
        validRunIds.add(runId);
      } else {
        await this.store.removeUserActiveRun(userId, runId);
      }
    }

    return [...activeConvIds];
  }

  async getActiveRunView(
    userId: string,
    conversationId: string,
    options?: { includeTerminal?: boolean },
  ): Promise<ActiveConversationRunView | null> {
    const raw = await this.store.getActiveConversation(userId, conversationId);
    if (!raw) return null;
    const parsed = parseActiveConvValue(raw);
    if (!parsed) return null;

    const [meta, rawEvents] = await Promise.all([
      this.readMeta(parsed.runId),
      this.pubSub.readRunEvents(parsed.runId, 0, -1),
    ]);

    const view = reduceActiveRunView({
      runId: parsed.runId,
      conversationId,
      startedAtFallback:
        parsed.startedAt ?? meta?.startedAt ?? this.clock.now().toISOString(),
      initialStatus: parsed.status,
      rawEvents,
    });

    if (!options?.includeTerminal && view.status !== "running") {
      return null;
    }
    return view;
  }

  async isConversationRunning(
    userId: string,
    conversationId: string,
  ): Promise<boolean> {
    const view = await this.getActiveRunView(userId, conversationId);
    return view !== null && view.status === "running";
  }

  async acquireRun(params: {
    userId: string;
    conversationId: string;
  }): Promise<{ runId: string; startedAt: string }> {
    const activeConvIds = await this.getActiveConversationIds(params.userId);
    if (activeConvIds.includes(params.conversationId)) {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请等待本轮完成后再发送。",
        statusCode: 409,
        retryable: true,
      });
    }
    if (activeConvIds.length >= this.maxConcurrentRunsPerUser) {
      throw new AppError({
        code: "RATE_LIMITED",
        message: `同时进行的对话数量已达上限（最多 ${this.maxConcurrentRunsPerUser} 个），请等待其中一个完成后再发送。`,
        statusCode: 429,
        retryable: true,
      });
    }

    const runId = this.ids.nextId("run");
    const startedAt = this.clock.now().toISOString();

    let acquired = await this.store.setActiveConversationNx(
      params.userId,
      params.conversationId,
      runId,
      ACTIVE_CONV_TTL_SECONDS,
    );
    // 若上一轮刚刚进入终态但 worker 正在将 activeKey 从 running 更新为 done/cancelled/error，
    // CAS 可能因旧值变化失败一次；重读后若确认仍为终态则有限重试（最多 3 次），若遇到新 running 会话则立即 409。
    for (let casAttempt = 0; !acquired && casAttempt < 3; casAttempt += 1) {
      const existingRaw = await this.store.getActiveConversation(
        params.userId,
        params.conversationId,
      );
      if (!existingRaw) {
        acquired = await this.store.setActiveConversationNx(
          params.userId,
          params.conversationId,
          runId,
          ACTIVE_CONV_TTL_SECONDS,
        );
        continue;
      }

      const parsedExisting = parseActiveConvValue(existingRaw);
      let canReplace = false;
      if (parsedExisting) {
        if (parsedExisting.status && parsedExisting.status !== "running") {
          canReplace = true;
        } else {
          const rawEvents = await this.pubSub.readRunEvents(
            parsedExisting.runId,
            0,
            -1,
          );
          const view = reduceActiveRunView({
            runId: parsedExisting.runId,
            conversationId: params.conversationId,
            startedAtFallback:
              parsedExisting.startedAt ?? this.clock.now().toISOString(),
            initialStatus: parsedExisting.status,
            rawEvents,
          });
          if (view.status !== "running") {
            canReplace = true;
          }
        }
      }

      if (!canReplace) {
        break;
      }

      if (this.store.replaceActiveConversationIfMatch) {
        acquired = await this.store.replaceActiveConversationIfMatch(
          params.userId,
          params.conversationId,
          existingRaw,
          runId,
          ACTIVE_CONV_TTL_SECONDS,
        );
      } else {
        await this.store.deleteActiveConversation(
          params.userId,
          params.conversationId,
        );
        acquired = await this.store.setActiveConversationNx(
          params.userId,
          params.conversationId,
          runId,
          ACTIVE_CONV_TTL_SECONDS,
        );
      }
    }
    if (!acquired) {
      throw new AppError({
        code: "CONVERSATION_BUSY",
        message: "当前会话正在生成回复，请等待本轮完成后再发送。",
        statusCode: 409,
        retryable: true,
      });
    }

    const meta: RunMetaRecord = {
      runId,
      userId: params.userId,
      conversationId: params.conversationId,
      status: "running",
      startedAt,
    };

    try {
      await Promise.all([
        this.store.addUserActiveRun(
          params.userId,
          runId,
          USER_ACTIVE_RUNS_TTL_SECONDS,
        ),
        this.store.setRunMeta(
          runId,
          JSON.stringify(meta),
          RUN_META_TTL_SECONDS,
        ),
      ]);
    } catch (err) {
      await this.releaseRun(params.userId, params.conversationId, runId).catch(
        () => {},
      );
      throw err;
    }

    return { runId, startedAt };
  }

  async releaseRun(
    userId: string,
    conversationId: string,
    runId: string,
  ): Promise<void> {
    const current = await this.store.getActiveConversation(
      userId,
      conversationId,
    );
    const parsed = current ? parseActiveConvValue(current) : null;
    if (parsed && parsed.runId === runId) {
      await this.store.deleteActiveConversation(userId, conversationId);
    }
    await Promise.all([
      this.store.removeUserActiveRun(userId, runId),
      this.store.deleteRunMeta(runId),
    ]);
  }

  async cancelRun(userId: string, conversationId: string): Promise<boolean> {
    const view = await this.getActiveRunView(userId, conversationId);
    if (!view || view.status !== "running") {
      return false;
    }
    await this.dispatchCancel(userId, conversationId, view.runId);
    return true;
  }

  async cancelAllForUser(userId: string): Promise<number> {
    const activeRunTargets = new Map<string, string>(); // runId -> conversationId
    const [activeKeys, memberRunIds] = await Promise.all([
      this.store.listActiveConversationKeys(userId),
      this.store.listUserActiveRuns(userId),
    ]);

    for (const { conversationId, rawValue } of activeKeys) {
      const parsed = parseActiveConvValue(rawValue);
      if (parsed && (!parsed.status || parsed.status === "running")) {
        activeRunTargets.set(parsed.runId, conversationId);
      }
    }

    for (const runId of memberRunIds) {
      if (activeRunTargets.has(runId)) continue;
      const meta = await this.readMeta(runId);
      if (meta && meta.userId === userId) {
        activeRunTargets.set(runId, meta.conversationId);
      }
    }

    let count = 0;
    for (const [runId, conversationId] of activeRunTargets) {
      await this.dispatchCancel(userId, conversationId, runId);
      count += 1;
    }
    return count;
  }

  private async dispatchCancel(
    userId: string,
    conversationId: string,
    runId: string,
  ): Promise<void> {
    const signal: ConversationCancelSignal = {
      runId,
      userId,
      conversationId,
      requestedAt: this.clock.now().toISOString(),
    };
    await this.store.setRunCancelled(runId, RUN_CANCEL_TTL_SECONDS);
    await this.pubSub.publish(
      convCancelChannel(conversationId),
      JSON.stringify(signal),
    );
  }
}
