import { describe, expect, it } from "vitest";
import { AppError } from "@agent-meal/core";
import {
  ConversationCoordinator,
  type ConversationRunRedisStore,
  type RunEventPubSub,
} from "../src/conversation-coordinator.js";

function createTestHarness(initialActiveRaw: string | null) {
  let activeValue = initialActiveRaw;
  const userRuns = new Set<string>();
  const runMetas = new Map<string, string>();
  const runEvents = new Map<string, string[]>();
  let replaceAttempts = 0;
  let onFirstReplaceMismatch: (() => void) | null = null;

  const store: ConversationRunRedisStore = {
    async setActiveConversationNx(_u, _c, value) {
      if (activeValue !== null) return false;
      activeValue = value;
      return true;
    },
    async replaceActiveConversationIfMatch(_u, _c, expectedValue, newValue) {
      replaceAttempts += 1;
      if (replaceAttempts === 1 && onFirstReplaceMismatch) {
        // Simulate worker-agent concurrently updating activeKey mid-CAS
        onFirstReplaceMismatch();
        onFirstReplaceMismatch = null;
      }
      if (activeValue !== expectedValue) {
        return false;
      }
      activeValue = newValue;
      return true;
    },
    async getActiveConversation() {
      return activeValue;
    },
    async deleteActiveConversation() {
      activeValue = null;
    },
    async listActiveConversationKeys() {
      return activeValue
        ? [{ conversationId: "conv-1", rawValue: activeValue }]
        : [];
    },
    async addUserActiveRun(_u, runId) {
      userRuns.add(runId);
    },
    async listUserActiveRuns() {
      return [...userRuns];
    },
    async removeUserActiveRun(_u, runId) {
      userRuns.delete(runId);
    },
    async setRunMeta(runId, json) {
      runMetas.set(runId, json);
    },
    async getRunMeta(runId) {
      return runMetas.get(runId) ?? null;
    },
    async deleteRunMeta(runId) {
      runMetas.delete(runId);
    },
    async setRunCancelled() {},
  };

  const pubSub: RunEventPubSub = {
    async publish() {},
    async subscribe() {
      return async () => {};
    },
    async readRunEvents(runId) {
      return runEvents.get(runId) ?? [];
    },
  };

  let seq = 0;
  const coordinator = new ConversationCoordinator(
    store,
    pubSub,
    { now: () => new Date("2026-12-28T03:00:00.000Z") },
    { nextId: (prefix) => `${prefix}_${++seq}` },
  );

  return {
    coordinator,
    runEvents,
    setActiveValue: (v: string | null) => {
      activeValue = v;
    },
    getActiveValue: () => activeValue,
    getReplaceAttempts: () => replaceAttempts,
    setOnFirstReplaceMismatch: (fn: () => void) => {
      onFirstReplaceMismatch = fn;
    },
  };
}

describe("ConversationCoordinator acquireRun CAS recovery", () => {
  it("retries CAS when worker updates the finished run from running to done mid-flight", async () => {
    const runningRaw = JSON.stringify({
      runId: "run_prev",
      userId: "user-1",
      conversationId: "conv-1",
      status: "running",
      lastSeq: 2,
      startedAt: "2026-12-28T02:59:50.000Z",
      updatedAt: "2026-12-28T02:59:55.000Z",
    });
    const doneRaw = JSON.stringify({
      runId: "run_prev",
      userId: "user-1",
      conversationId: "conv-1",
      status: "done",
      lastSeq: 3,
      startedAt: "2026-12-28T02:59:50.000Z",
      updatedAt: "2026-12-28T02:59:56.000Z",
    });

    const h = createTestHarness(runningRaw);
    h.runEvents.set("run_prev", [
      JSON.stringify({
        runId: "run_prev",
        traceId: "trc_1",
        userId: "user-1",
        conversationId: "conv-1",
        seq: 3,
        timestamp: "2026-12-28T02:59:56.000Z",
        event: {
          type: "done",
          conversationId: "conv-1",
          assistantMessageId: "msg_1",
          content: "ok",
          pendingActions: [],
          workingContext: {
            conversationId: "conv-1",
            mealSlot: "dinner",
            servings: null,
            maxPrepMinutes: null,
            cravings: [],
            exclusions: [],
            prioritizeIngredients: [],
            candidates: [],
            updatedAt: "2026-12-28T02:59:56.000Z",
          },
        },
      }),
    ]);

    // Simulate worker transitioning activeKey from running -> done right before first CAS
    h.setOnFirstReplaceMismatch(() => h.setActiveValue(doneRaw));

    const acquired = await h.coordinator.acquireRun({
      userId: "user-1",
      conversationId: "conv-1",
    });

    expect(acquired.runId).toBe("run_1");
    expect(h.getReplaceAttempts()).toBe(2);
    expect(h.getActiveValue()).toBe("run_1");
  });

  it("still rejects with 409 CONVERSATION_BUSY if a concurrent request acquired a new running lock", async () => {
    const doneRaw = JSON.stringify({
      runId: "run_prev",
      userId: "user-1",
      conversationId: "conv-1",
      status: "done",
      lastSeq: 3,
      startedAt: "2026-12-28T02:59:50.000Z",
      updatedAt: "2026-12-28T02:59:56.000Z",
    });

    const h = createTestHarness(doneRaw);
    // Simulate another concurrent request winning the slot with a fresh running runId
    h.setOnFirstReplaceMismatch(() => h.setActiveValue("run_other_concurrent"));

    await expect(
      h.coordinator.acquireRun({
        userId: "user-1",
        conversationId: "conv-1",
      }),
    ).rejects.toMatchObject({
      code: "CONVERSATION_BUSY",
      statusCode: 409,
    } satisfies Partial<AppError>);
  });
});
