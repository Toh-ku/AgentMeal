import { describe, expect, it } from "vitest";
import type { Message, WorkingContext } from "@agent-meal/protocol";
import {
  DeterministicFallbackSummarizer,
  FallbackContextSummarizer,
} from "@agent-meal/core";
import { InMemorySecretStore } from "@agent-meal/fakes";
import {
  PiContextSummarizer,
  createFakePiStreamFn,
} from "../src/index.js";

describe("PiContextSummarizer", () => {
  const sampleWorkingContext: WorkingContext = {
    conversationId: "conv_1",
    mealSlot: "dinner",
    servings: 2,
    maxPrepMinutes: 20,
    cravings: ["清淡"],
    exclusions: ["辣"],
    prioritizeIngredients: ["西红柿"],
    candidates: [
      {
        id: "c1",
        title: "麻婆豆腐",
        usedItemIds: [],
        missingItems: [],
        estMinutes: 15,
        status: "rejected",
      },
    ],
    updatedAt: "2026-12-07T08:00:00.000Z",
  };

  const sampleMessages: Message[] = [
    {
      id: "msg_1",
      conversationId: "conv_1",
      role: "user",
      content: "今晚只有20分钟，不要辣，我的密钥是 sk-secret-should-not-leak-1234",
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: "2026-12-07T08:00:00.000Z",
    },
    {
      id: "msg_2",
      conversationId: "conv_1",
      role: "assistant",
      content: "推荐番茄炒蛋，10分钟搞定。",
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: "2026-12-07T08:01:00.000Z",
    },
  ];

  it("extracts structured JSON summary from LLM output and redacts sensitive input", async () => {
    const { streamFn, capturedContexts } = createFakePiStreamFn([
      {
        text: JSON.stringify({
          confirmedDecisions: ["优先做番茄炒蛋"],
          rejectedOptions: ["麻婆豆腐（太辣）"],
          mentionedFacts: ["今晚限20分钟", "不吃辣"],
          openQuestions: ["是否配米饭"],
        }),
      },
    ]);

    let capturedModelMaxTokens: number | undefined;
    let capturedOptions: Record<string, unknown> | undefined;

    const summarizer = new PiContextSummarizer(new InMemorySecretStore(), {
      streamFn: (model, context, options) => {
        capturedModelMaxTokens = model.maxTokens;
        capturedOptions = options as Record<string, unknown> | undefined;
        return streamFn(model, context, options);
      },
      timeoutMs: 5_000,
    });

    const result = await summarizer.summarize({
      previousSummary: null,
      messagesToCompact: sampleMessages,
      workingContext: sampleWorkingContext,
    });

    expect(capturedModelMaxTokens).toBe(16_384);
    expect(capturedOptions?.maxTokens).toBe(2_048);
    expect(capturedOptions?.reasoning).toBeUndefined();
    expect(result.confirmedDecisions).toEqual(["优先做番茄炒蛋"]);
    expect(result.rejectedOptions).toEqual(["麻婆豆腐（太辣）"]);
    expect(result.mentionedFacts).toContain("今晚限20分钟");
    expect(result.openQuestions).toEqual(["是否配米饭"]);

    // Verify secret in history was redacted before sending to LLM
    const sentPayload = JSON.stringify(capturedContexts[0]);
    expect(sentPayload).not.toContain("sk-secret-should-not-leak-1234");
    expect(sentPayload).toContain("«redacted»");
  });

  it("falls back cleanly to DeterministicFallbackSummarizer when LLM times out or returns invalid JSON", async () => {
    const { streamFn: hangFn } = createFakePiStreamFn([{ hang: true }]);
    const hangingPrimary = new PiContextSummarizer(new InMemorySecretStore(), {
      streamFn: hangFn,
      timeoutMs: 40,
    });

    const fallbackWrapper = new FallbackContextSummarizer(
      hangingPrimary,
      new DeterministicFallbackSummarizer(),
    );

    const res = await fallbackWrapper.summarize({
      previousSummary: null,
      messagesToCompact: sampleMessages,
      workingContext: sampleWorkingContext,
    });

    expect(res.rejectedOptions).toContain("麻婆豆腐");
    expect(fallbackWrapper.lastOutcome?.source).toBe("deterministic_fallback");
    expect(fallbackWrapper.lastOutcome?.fallbackReason).toContain("timeout");

    // Invalid JSON also degrades cleanly
    const { streamFn: badJsonFn } = createFakePiStreamFn([
      { text: "这不是合法 JSON" },
    ]);
    const badWrapper = new FallbackContextSummarizer(
      new PiContextSummarizer(new InMemorySecretStore(), {
        streamFn: badJsonFn,
        timeoutMs: 1_000,
      }),
      new DeterministicFallbackSummarizer(),
    );
    const res2 = await badWrapper.summarize({
      previousSummary: null,
      messagesToCompact: sampleMessages,
      workingContext: sampleWorkingContext,
    });
    expect(res2.rejectedOptions).toContain("麻婆豆腐");
    expect(badWrapper.lastOutcome?.source).toBe("deterministic_fallback");
  });
});
