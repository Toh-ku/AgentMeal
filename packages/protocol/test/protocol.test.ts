import { describe, expect, it } from "vitest";
import {
  AGENT_TOOL_NAMES,
  AgentSseEventSchema,
  ApiErrorSchema,
  AuthLoginInputSchema,
  AuthStatusViewSchema,
  ConfirmIntakeDraftInputSchema,
  ContextCompactionResultSchema,
  DecidePendingActionInputSchema,
  InventoryItemSchema,
  ProviderSettingsViewSchema,
  UpdateProviderSettingsInputSchema,
  VlmReceiptExtractionSchema,
} from "../src/index.js";

describe("@agent-meal/protocol schemas", () => {
  it("validates a valid InventoryItem batch record", () => {
    const parsed = InventoryItemSchema.parse({
      id: "inv_1",
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 12,
      unit: "个",
      location: "fridge",
      purchasedAt: "2026-12-06T00:00:00.000Z",
      expiresAt: "2026-12-20T00:00:00.000Z",
      sourceDraftId: "draft_1",
      status: "active",
      notes: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    });
    expect(parsed.quantity).toBe(12);
    expect(parsed.sourceDraftId).toBe("draft_1");
  });

  it("rejects negative inventory quantities", () => {
    const result = InventoryItemSchema.safeParse({
      id: "inv_1",
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: -1,
      unit: "个",
      location: "fridge",
      purchasedAt: "2026-12-06T00:00:00.000Z",
      expiresAt: null,
      sourceDraftId: null,
      status: "active",
      notes: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });

  it("validates DeepSeek independent chatModel and visionModel settings", () => {
    const input = UpdateProviderSettingsInputSchema.parse({
      provider: "deepseek",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: "sk-test-1234567890",
    });
    expect(input.provider).toBe("deepseek");
    expect(input.chatModel).toBe("deepseek-chat");
    expect(input.visionModel).toBe("deepseek-flash");

    const view = ProviderSettingsViewSchema.parse({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKeyConfigured: true,
      apiKeyMasked: "sk-***7890",
      visionProvider: null,
      visionBaseUrl: null,
      visionApiKeyConfigured: false,
      visionApiKeyMasked: null,
      updatedAt: "2026-12-06T00:00:00.000Z",
    });
    expect("apiKey" in view).toBe(false);
  });

  it("validates VLM extraction payload and draft confirmation payload", () => {
    const extracted = VlmReceiptExtractionSchema.parse({
      purchasedAt: "2026-12-06",
      items: [
        {
          rawText: "有机土鸡蛋 12枚装",
          name: "鸡蛋",
          category: "egg_dairy",
          quantity: 12,
          unit: "个",
          location: "fridge",
          estimatedShelfLifeDays: 14,
          confidence: 0.94,
          isFood: true,
        },
      ],
    });
    expect(extracted.items).toHaveLength(1);

    const confirm = ConfirmIntakeDraftInputSchema.parse({
      items: [
        {
          id: "item_1",
          name: "鸡蛋",
          category: "egg_dairy",
          quantity: 12,
          unit: "个",
          location: "fridge",
          expiresAt: "2026-12-20T00:00:00.000Z",
          selected: true,
        },
      ],
    });
    expect(confirm.items[0]?.selected).toBe(true);
  });

  it("exposes all 8 canonical agent tool names matching ^[a-zA-Z0-9_-]+$ and unified error schema", () => {
    expect(AGENT_TOOL_NAMES).toHaveLength(8);
    for (const name of AGENT_TOOL_NAMES) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
    }
    const err = ApiErrorSchema.parse({
      error: {
        code: "VLM_EXTRACTION_FAILED",
        message: "解析失败",
        retryable: true,
      },
    });
    expect(err.error.retryable).toBe(true);
  });

  it("validates AgentSseEvent, PendingAction decision, and ContextCompaction schemas", () => {
    const sse = AgentSseEventSchema.parse({
      type: "tool_start",
      toolCallId: "tc_1",
      toolName: "inventory_search",
    });
    expect(sse.type).toBe("tool_start");

    const decision = DecidePendingActionInputSchema.parse({
      decision: "approve",
    });
    expect(decision.decision).toBe("approve");

    const compaction = ContextCompactionResultSchema.parse({
      confirmedDecisions: ["晚餐准备做番茄滑蛋"],
      rejectedOptions: ["宫保鸡丁（含花生）"],
      mentionedFacts: ["家里只有空气炸锅和炒锅"],
      openQuestions: [],
    });
    expect(compaction.confirmedDecisions).toHaveLength(1);
  });

  it("validates AuthStatusView and AuthLoginInput schemas", () => {
    const status = AuthStatusViewSchema.parse({
      lanMode: true,
      authRequired: true,
      authenticated: false,
    });
    expect(status.authRequired).toBe(true);

    const login = AuthLoginInputSchema.parse({
      passphrase: "  kitchen-pass-2026  ",
    });
    expect(login.passphrase).toBe("kitchen-pass-2026");

    expect(AuthLoginInputSchema.safeParse({ passphrase: "   " }).success).toBe(
      false,
    );
  });
});
