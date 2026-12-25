import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentSseEvent, AuditEvent } from "@agent-meal/protocol";
import {
  AppError,
  type AuditRepository,
  type Clock,
  type IdGenerator,
} from "@agent-meal/core";
import {
  AGENT_TOOL_JSON_SCHEMAS,
  PiAgentRuntime,
  createDefaultVirtualModel,
  extractJsonObject,
} from "../src/index.js";
import { createFakePiStreamFn } from "./helpers/fake-stream.js";

function createTestAudit(): {
  audit: AuditRepository;
  events: AuditEvent[];
} {
  const events: AuditEvent[] = [];
  const audit: AuditRepository = {
    append: async (event) => {
      events.push(event);
      return event;
    },
    listRecent: async (limit = 50) => events.slice(-limit).reverse(),
  };
  return { audit, events };
}

function createTestClock(): Clock {
  return { now: () => new Date("2026-12-06T08:00:00.000Z") };
}

function createTestIds(): IdGenerator {
  let seq = 0;
  return { nextId: (prefix = "id") => `${prefix}_${++seq}` };
}

describe("PiAgentRuntime (real pi-agent-core loop)", () => {
  it("generates valid JSON Schemas for all 13 tools and builds gateway virtual chat/vision models without vendor keys", () => {
    expect(Object.keys(AGENT_TOOL_JSON_SCHEMAS)).toHaveLength(13);
    expect(AGENT_TOOL_JSON_SCHEMAS.inventory_search.type).toBe("object");

    const chat = createDefaultVirtualModel("chat");
    const vision = createDefaultVirtualModel("vision");
    expect(chat.provider).toBe("llm-gateway");
    expect(chat.id).toBe("gateway-chat");
    expect(chat.input).toEqual(["text"]);
    expect(vision.id).toBe("gateway-vision");
    expect(vision.input).toEqual(["text", "image"]);
  });

  it("enforces maxToolRounds cap and terminates runaway tool loops", async () => {
    const { audit } = createTestAudit();
    const { streamFn } = createFakePiStreamFn((_, idx) => ({
      toolCalls: [
        {
          id: `tc_${idx}`,
          name: "inventory_search",
          arguments: { query: "鸡蛋" },
        },
      ],
    }));

    const runtime = new PiAgentRuntime({
      streamFn,
      audit,
      clock: createTestClock(),
      ids: createTestIds(),
    });

    let executedCount = 0;
    const events: AgentSseEvent[] = [];
    const result = await runtime.runTurn({
      conversationId: "conv_1",
      systemPrompt: "测试系统提示",
      historyMessages: [],
      userMessage: {
        id: "msg_1",
        conversationId: "conv_1",
        role: "user",
        content: "查一下鸡蛋",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-06T08:00:00.000Z",
      },
      tools: [
        {
          name: "inventory_search",
          description: "搜索库存",
          permissionLevel: "read",
          execute() {
            executedCount += 1;
            return { content: { items: [], total: 0, truncated: false } };
          },
        },
      ],
      maxToolRounds: 2,
      allergens: [],
      onEvent: (e) => {
        events.push(e);
      },
    });

    expect(executedCount).toBe(2);
    expect(result.assistantText.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === "tool_start")).toBe(true);
  });

  it("allows 1-time self-repair when Zod validation fails, then succeeds on retry", async () => {
    const { streamFn } = createFakePiStreamFn([
      {
        toolCalls: [
          {
            id: "tc_bad",
            name: "inventory_list_expiring",
            arguments: { withinDays: -5 },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "tc_good",
            name: "inventory_list_expiring",
            arguments: { withinDays: 3 },
          },
        ],
      },
      {
        textChunks: ["已查到临期食材：", "西红柿。"],
      },
    ]);

    const runtime = new PiAgentRuntime({ streamFn });

    let executedCount = 0;
    const deltas: string[] = [];
    const result = await runtime.runTurn({
      conversationId: "conv_1",
      systemPrompt: "测试",
      historyMessages: [],
      userMessage: {
        id: "msg_1",
        conversationId: "conv_1",
        role: "user",
        content: "有哪些快过期了？",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-06T08:00:00.000Z",
      },
      tools: [
        {
          name: "inventory_list_expiring",
          description: "查临期",
          permissionLevel: "read",
          execute() {
            executedCount += 1;
            return { content: { items: [{ name: "西红柿" }] } };
          },
        },
      ],
      maxToolRounds: 6,
      allergens: [],
      onEvent: (e) => {
        if (e.type === "text_delta") deltas.push(e.delta);
      },
    });

    expect(executedCount).toBe(1);
    expect(result.assistantText).toBe("已查到临期食材：西红柿。");
    expect(deltas).toEqual(["已查到临期食材：", "西红柿。"]);
  });

  it("blocks allergen proposals in beforeToolCall before tool execute ever runs", async () => {
    const { audit, events } = createTestAudit();
    const { streamFn } = createFakePiStreamFn([
      {
        toolCalls: [
          {
            id: "tc_allergen",
            name: "meal_log_propose_record",
            arguments: {
              mealDate: "2026-12-06",
              mealSlot: "dinner",
              title: "宫保鸡丁",
              usedItems: [
                { itemId: null, name: "花生米", quantity: 30, unit: "g" },
              ],
            },
          },
        ],
      },
      {
        text: "抱歉，我改推荐清炒西红柿鸡蛋。",
      },
    ]);

    const runtime = new PiAgentRuntime({
      streamFn,
      audit,
      clock: createTestClock(),
      ids: createTestIds(),
    });

    let toolExecuted = false;
    const result = await runtime.runTurn({
      conversationId: "conv_1",
      systemPrompt: "测试",
      historyMessages: [],
      userMessage: {
        id: "msg_1",
        conversationId: "conv_1",
        role: "user",
        content: "做宫保鸡丁",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-06T08:00:00.000Z",
      },
      tools: [
        {
          name: "meal_log_propose_record",
          description: "记录餐食提案",
          permissionLevel: "mutate_proposal",
          execute() {
            toolExecuted = true;
            return { content: {} };
          },
        },
      ],
      maxToolRounds: 6,
      allergens: ["花生"],
    });

    expect(toolExecuted).toBe(false);
    expect(result.createdPendingActions).toHaveLength(0);
    expect(result.allergenBlockedReasons).toHaveLength(1);
    expect(events.some((e) => e.eventType === "allergen.blocked")).toBe(true);
  });

  it("extracts JSON safely from fenced, prose-wrapped, missing-comma, or trailing-comma vision responses", () => {
    expect(
      extractJsonObject(
        '结果如下：\n```json\n{"purchasedAt":null,"items":[{"name":"鸡蛋"}{"name":"西红柿",},]}\n```',
      ),
    ).toEqual({
      purchasedAt: null,
      items: [{ name: "鸡蛋" }, { name: "西红柿" }],
    });
  });

  it("enforces server-side chatTimeoutMs and throws 504 MODEL_TIMEOUT when upstream stream hangs", async () => {
    const hangingStreamFn = () => createAssistantMessageEventStream();

    const runtime = new PiAgentRuntime({
      streamFn: hangingStreamFn,
      chatTimeoutMs: 40,
    });

    let caught: unknown;
    try {
      await runtime.runTurn({
        conversationId: "conv_timeout",
        systemPrompt: "测试超时",
        historyMessages: [],
        userMessage: {
          id: "msg_timeout",
          conversationId: "conv_timeout",
          role: "user",
          content: "今晚吃什么？",
          toolName: null,
          toolCallId: null,
          metadata: null,
          createdAt: "2026-12-07T00:00:00.000Z",
        },
        tools: [],
        maxToolRounds: 2,
        allergens: [],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("MODEL_TIMEOUT");
    expect((caught as AppError).statusCode).toBe(504);
    expect((caught as AppError).retryable).toBe(true);
  });
});
