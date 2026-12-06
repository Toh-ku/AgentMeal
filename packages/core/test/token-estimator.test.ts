import { describe, expect, it } from "vitest";
import type { Message } from "@agent-meal/protocol";
import {
  estimateMessagesTokens,
  estimateMessageTokens,
  estimateTokens,
} from "../src/context/token-estimator.js";
import { DEFAULT_COMPACTION_CONFIG } from "../src/context/context-compactor.js";

describe("token-estimator (Q03 calibration)", () => {
  it("returns 0 for empty string and grows monotonically", () => {
    expect(estimateTokens("")).toBe(0);
    const short = estimateTokens("今晚吃番茄炒蛋");
    const long = estimateTokens("今晚吃番茄炒蛋，外加一碗紫菜蛋花汤");
    expect(short).toBeGreaterThan(0);
    expect(long).toBeGreaterThan(short);
  });

  it("estimates Chinese inventory lists, English prose, mixed chat, and JSON tool payloads conservatively", () => {
    const zhInventory =
      "西红柿 2 个（冷藏，剩 1 天）、鸡蛋 6 个（冷藏，剩 5 天）、嫩豆腐 1 盒（冷藏，今天到期）、鸡胸肉 300g（冷冻）、菠菜 1 把（冷藏，剩 2 天）。过敏原：花生、虾。常备调料：盐、生抽、蚝油、食用油。";
    const enProse =
      "Recommend two quick weeknight dinner options using expiring tomatoes and eggs within 20 minutes, avoiding peanuts and spicy chili oil.";
    const mixedChat =
      "今晚 2 人想吃清淡带汤的，最好 <= 20 分钟搞定。WorkingContext: mealSlot=dinner, servings=2, maxPrepMinutes=20, exclusions=[辣, 香菜]。";
    const jsonTool = JSON.stringify({
      items: [
        {
          id: "item_001",
          name: "西红柿",
          category: "vegetable",
          quantity: 2,
          unit: "个",
          location: "fridge",
          expiresAt: "2026-12-08T23:59:59.000Z",
          status: "active",
        },
        {
          id: "item_002",
          name: "鸡蛋",
          category: "egg_dairy",
          quantity: 6,
          unit: "个",
          location: "fridge",
          expiresAt: "2026-12-12T23:59:59.000Z",
          status: "active",
        },
      ],
      total: 2,
      truncated: false,
    });

    const zhTokens = estimateTokens(zhInventory);
    const enTokens = estimateTokens(enProse);
    const mixedTokens = estimateTokens(mixedChat);
    const jsonTokens = estimateTokens(jsonTool);

    expect(zhTokens).toBeGreaterThanOrEqual(90);
    expect(zhTokens).toBeLessThanOrEqual(130);

    expect(enTokens).toBeGreaterThanOrEqual(30);
    expect(enTokens).toBeLessThanOrEqual(50);

    expect(mixedTokens).toBeGreaterThanOrEqual(45);
    expect(mixedTokens).toBeLessThanOrEqual(75);

    // Structured JSON with digits/punctuation must be estimated denser than plain ASCII prose of same length
    const equalLenAscii = "a".repeat(jsonTool.length);
    expect(jsonTokens).toBeGreaterThan(estimateTokens(equalLenAscii));
    expect(jsonTokens).toBeGreaterThanOrEqual(125);
    expect(jsonTokens).toBeLessThanOrEqual(170);
  });

  it("includes per-message and tool metadata overhead and aligns with default compaction threshold", () => {
    const toolMsg: Message = {
      id: "msg_tool_1",
      conversationId: "conv_1",
      role: "tool",
      content: JSON.stringify({ items: [{ name: "西红柿", quantity: 2 }] }),
      toolName: "inventory_search",
      toolCallId: "tc_1",
      metadata: null,
      createdAt: "2026-12-06T10:00:00.000Z",
    };
    const plainMsg: Message = {
      ...toolMsg,
      id: "msg_plain_1",
      role: "assistant",
      toolName: null,
      toolCallId: null,
    };

    expect(estimateMessageTokens(toolMsg)).toBeGreaterThan(
      estimateMessageTokens(plainMsg),
    );

    // 16 typical short Chinese messages stay safely below 4500 tokens while triggering by count;
    // verbose tool-heavy turns exceed 4500 tokens before exhausting the 5400-token L4 budget.
    const verboseMessages: Message[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `m_${idx}`,
      conversationId: "conv_1",
      role: idx % 2 === 0 ? "tool" : "assistant",
      content: JSON.stringify({
        items: Array.from({ length: 8 }, (__, j) => ({
          id: `item_${idx}_${j}`,
          name: "有机西红柿",
          quantity: 2,
          unit: "个",
          location: "fridge",
          expiresAt: "2026-12-08T23:59:59.000Z",
        })),
      }),
      toolName: idx % 2 === 0 ? "inventory_search" : null,
      toolCallId: idx % 2 === 0 ? `tc_${idx}` : null,
      metadata: null,
      createdAt: "2026-12-06T10:00:00.000Z",
    }));

    expect(estimateMessagesTokens(verboseMessages)).toBeGreaterThan(
      DEFAULT_COMPACTION_CONFIG.triggerTokenThreshold,
    );
  });
});
