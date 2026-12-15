import { describe, expect, it } from "vitest";
import type {
  ExpiringInventoryItem,
  MealLog,
  Message,
  UserProfile,
  WorkingContext,
} from "@agent-meal/protocol";
import {
  ContextAssembler,
  formatTailInventorySnapshot,
} from "../src/context/context-assembler.js";

function makeProfile(): UserProfile {
  return {
    id: "default",
    allergens: ["花生", "海鲜"],
    dislikes: ["香菜"],
    tastes: ["清淡"],
    defaultServings: 2,
    appliances: ["炒锅", "空气炸锅"],
    pantryStaples: Array.from({ length: 20 }, (_, i) => ({
      name: `基础调料${i + 1}`,
      available: true,
    })),
    defaultMaxPrepMinutes: 25,
    onboardingCompletedAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  };
}

function makeExpiring(count: number): ExpiringInventoryItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `inv_${i + 1}`,
    name: `临期蔬菜${i + 1}`,
    category: "vegetable",
    quantity: 1,
    unit: "份",
    location: "fridge",
    purchasedAt: "2026-12-04T00:00:00.000Z",
    expiresAt: "2026-12-07T00:00:00.000Z",
    sourceDraftId: null,
    status: "active",
    notes: null,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
    daysRemaining: 1,
    isExpired: false,
  }));
}

function makeMeals(count: number): MealLog[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `meal_${i + 1}`,
    mealDate: `2026-12-0${Math.min(6, i + 1)}T18:00:00.000Z`,
    mealSlot: "dinner",
    title: `历史家常菜${i + 1}`,
    usedItems: [],
    notes: null,
    createdAt: "2026-12-05T18:00:00.000Z",
  }));
}

describe("ContextAssembler", () => {
  it("never drops allergens or dislikes even under tight L2 token budget", () => {
    const assembler = new ContextAssembler();
    const wc: WorkingContext = {
      conversationId: "conv_1",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: 15,
      cravings: ["快手"],
      exclusions: ["辣"],
      prioritizeIngredients: ["西红柿"],
      candidates: [],
      updatedAt: "2026-12-06T08:00:00.000Z",
    };

    const result = assembler.assemble({
      profile: makeProfile(),
      expiringItems: makeExpiring(15),
      recentMeals: makeMeals(10),
      workingContext: wc,
      latestSummary: null,
      messages: [],
      budget: { l2MaxTokens: 160, l3MaxTokens: 200, l4MaxTokens: 600 },
    });

    expect(result.systemPrompt).toContain("过敏原（绝对禁止）：花生、海鲜");
    expect(result.systemPrompt).toContain("忌口：香菜");
    expect(result.systemPrompt).toContain("maxPrepMinutes");
    expect(result.systemPrompt).toContain("辣");
    expect(result.systemPrompt).toContain("沟通风格与对话节奏");
    expect(result.systemPrompt).toContain("后台安全与工具规则");
    expect(result.systemPrompt).toContain("严禁在回复中暴露内部系统机制");
  });

  it("slices history after latestSummary.coveredUntilMessageId and keeps newest messages", () => {
    const assembler = new ContextAssembler();
    const messages: Message[] = Array.from({ length: 10 }, (_, i) => ({
      id: `msg_${i + 1}`,
      conversationId: "conv_1",
      role: i % 2 === 0 ? "user" : "assistant",
      content: `第${i + 1}条对话消息内容`,
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: `2026-12-06T08:0${i}:00.000Z`,
    }));

    const result = assembler.assemble({
      profile: makeProfile(),
      expiringItems: [],
      recentMeals: [],
      workingContext: {
        conversationId: "conv_1",
        mealSlot: "dinner",
        servings: null,
        maxPrepMinutes: null,
        cravings: [],
        exclusions: [],
        prioritizeIngredients: [],
        candidates: [],
        updatedAt: "2026-12-06T08:00:00.000Z",
      },
      latestSummary: {
        id: "sum_1",
        conversationId: "conv_1",
        confirmedDecisions: ["已排除宫保鸡丁"],
        rejectedOptions: ["宫保鸡丁"],
        mentionedFacts: ["只有 15 分钟"],
        openQuestions: [],
        coveredUntilMessageId: "msg_6",
        createdAt: "2026-12-06T08:06:00.000Z",
      },
      messages,
    });

    expect(result.systemPrompt).toContain("已排除宫保鸡丁");
    expect(result.historyMessages.map((m) => m.id)).toEqual([
      "msg_7",
      "msg_8",
      "msg_9",
      "msg_10",
    ]);
  });

  it("builds a deterministically sorted tail inventory snapshot without mutating L1-L3 systemPrompt (ADR 0030)", () => {
    const assembler = new ContextAssembler();
    const now = new Date("2026-12-15T12:00:00.000Z");
    const items = [
      {
        id: "inv_b",
        name: "鸡蛋",
        category: "egg_dairy" as const,
        quantity: 10,
        unit: "个",
        location: "fridge" as const,
        purchasedAt: "2026-12-15T00:00:00.000Z",
        expiresAt: "2026-12-30T00:00:00.000Z",
        sourceDraftId: null,
        status: "active" as const,
        notes: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "inv_a",
        name: "番茄",
        category: "vegetable" as const,
        quantity: 3,
        unit: "个",
        location: "fridge" as const,
        purchasedAt: "2026-12-15T00:00:00.000Z",
        expiresAt: "2026-12-16T00:00:00.000Z",
        sourceDraftId: null,
        status: "low" as const,
        notes: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      {
        id: "inv_done",
        name: "已吃完的豆腐",
        category: "egg_dairy" as const,
        quantity: 0,
        unit: "盒",
        location: "fridge" as const,
        purchasedAt: "2026-12-10T00:00:00.000Z",
        expiresAt: "2026-12-14T00:00:00.000Z",
        sourceDraftId: null,
        status: "consumed" as const,
        notes: null,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      },
    ];

    const result = assembler.assemble({
      profile: makeProfile(),
      expiringItems: [],
      activeInventoryItems: items,
      now,
      recentMeals: [],
      workingContext: {
        conversationId: "conv_1",
        mealSlot: "dinner",
        servings: 2,
        maxPrepMinutes: 20,
        cravings: [],
        exclusions: [],
        prioritizeIngredients: [],
        candidates: [],
        updatedAt: "2026-12-15T08:00:00.000Z",
      },
      latestSummary: null,
      messages: [],
    });

    // L3 stays in systemPrompt; tail inventory snapshot is separated from systemPrompt
    expect(result.systemPrompt).toContain("## L3 当餐工作记忆（WorkingContext）");
    expect(result.systemPrompt).toContain("优先在同一轮并行发出");
    expect(result.systemPrompt).not.toContain("id=inv_a");
    expect(result.tailInventorySnapshot).not.toBeNull();
    expect(result.tailInventorySnapshot).toContain("完整未截断");
    expect(result.tailInventorySnapshot).toContain("番茄 | id=inv_a | 3个 | 冷藏 | 剩1天 | 偏少");
    expect(result.tailInventorySnapshot).toContain("鸡蛋 | id=inv_b | 10个 | 冷藏 | 剩15天");
    expect(result.tailInventorySnapshot).not.toContain("inv_done");
    // Deterministic expiry-first ordering: 番茄 (1d) precedes 鸡蛋 (15d)
    expect(
      result.tailInventorySnapshot!.indexOf("id=inv_a"),
    ).toBeLessThan(result.tailInventorySnapshot!.indexOf("id=inv_b"));

    // Truncated snapshot explicitly instructs on-demand inventory_search
    const truncated = formatTailInventorySnapshot(items, now, 1);
    expect(truncated).toContain("已截断");
    expect(truncated).toContain("inventory_search");
  });
});
