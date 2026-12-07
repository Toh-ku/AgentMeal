import { describe, expect, it } from "vitest";
import type { WorkingContext } from "@agent-meal/protocol";
import {
  DEFAULT_CONVERSATION_TITLE,
  deriveConversationTitle,
} from "../src/conversation/title-generator.js";

describe("deriveConversationTitle", () => {
  it("derives a concise title from the user message when still using default title", () => {
    expect(
      deriveConversationTitle({
        currentTitle: DEFAULT_CONVERSATION_TITLE,
        userMessage: "今晚 2 人吃什么？20 分钟内搞定，优先消耗临期食材。",
      }),
    ).toBe("今晚 2 人吃什么？20 分钟内搞定");

    expect(
      deriveConversationTitle({
        currentTitle: DEFAULT_CONVERSATION_TITLE,
        userMessage: "帮我看看冰箱里有哪些食材快过期了，推荐两道清淡快手菜。",
      }),
    ).toBe("冰箱里有哪些食材快过期了，推荐两道清淡快手菜");
  });

  it("enriches generic prompts using WorkingContext candidates when available", () => {
    const workingContext: WorkingContext = {
      conversationId: "conv_1",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: 15,
      cravings: ["清淡"],
      exclusions: [],
      prioritizeIngredients: ["西红柿"],
      candidates: [
        {
          id: "c1",
          title: "番茄滑蛋",
          usedItemIds: [],
          missingItems: [],
          estMinutes: 12,
          status: "proposed",
        },
      ],
      updatedAt: "2026-12-07T09:00:00.000Z",
    };

    expect(
      deriveConversationTitle({
        currentTitle: DEFAULT_CONVERSATION_TITLE,
        userMessage: "今天吃什么？",
        workingContext,
      }),
    ).toBe("今天吃什么 · 番茄滑蛋");
  });

  it("preserves custom or manually renamed titles", () => {
    expect(
      deriveConversationTitle({
        currentTitle: "周末减脂菜单",
        userMessage: "今晚想吃红烧肉",
      }),
    ).toBe("周末减脂菜单");
  });

  it("redacts sensitive values before writing back the title", () => {
    const title = deriveConversationTitle({
      currentTitle: DEFAULT_CONVERSATION_TITLE,
      userMessage: "我的手机号 13812345678 帮我记录番茄炒蛋",
    });
    expect(title).not.toContain("13812345678");
  });
});
