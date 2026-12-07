import { describe, expect, it } from "vitest";
import type { WorkingContext } from "@agent-meal/protocol";
import {
  ContextCompactor,
  DeterministicFallbackSummarizer,
  FallbackContextSummarizer,
} from "../src/context/context-compactor.js";
import {
  FakeClock,
  InMemoryAuditRepository,
  InMemoryConversationRepository,
  InMemoryDatabase,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("ContextCompactor", () => {
  function seedMessages(count: number) {
    const db = new InMemoryDatabase();
    const convs = new InMemoryConversationRepository(db);
    const audit = new InMemoryAuditRepository(db);
    const clock = new FakeClock("2026-12-06T08:00:00.000Z");
    const ids = new SequentialIdGenerator();

    convs.createConversation({
      id: "conv_1",
      title: "今晚吃什么",
      archivedAt: null,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z",
    });

    for (let i = 0; i < count; i += 1) {
      convs.appendMessage({
        id: `msg_${i + 1}`,
        conversationId: "conv_1",
        role: i % 2 === 0 ? "user" : "assistant",
        content: `消息内容 ${i + 1}`,
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: `2026-12-06T08:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    const wc: WorkingContext = {
      conversationId: "conv_1",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: 15,
      cravings: [],
      exclusions: ["辣"],
      prioritizeIngredients: [],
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
      updatedAt: "2026-12-06T08:16:00.000Z",
    };
    return { convs, audit, clock, ids, wc };
  }

  it("compacts older messages once 16 messages are reached and keeps newest 8", async () => {
    const { convs, audit, clock, ids, wc } = seedMessages(16);
    const compactor = new ContextCompactor(
      convs,
      audit,
      new DeterministicFallbackSummarizer(),
      clock,
      ids,
    );

    const outcome = await compactor.maybeCompact({
      conversationId: "conv_1",
      workingContext: wc,
    });

    expect(outcome.compacted).toBe(true);
    expect(outcome.summary?.coveredUntilMessageId).toBe("msg_8");
    expect(outcome.summary?.rejectedOptions).toContain("麻婆豆腐");
  });

  it("preserves previous summary safely if summarizer fails or returns invalid schema", async () => {
    const { convs, audit, clock, ids, wc } = seedMessages(18);
    const prev = convs.saveContextSummary({
      id: "sum_prev",
      conversationId: "conv_1",
      confirmedDecisions: ["保留旧结论"],
      rejectedOptions: [],
      mentionedFacts: [],
      openQuestions: [],
      coveredUntilMessageId: "msg_2",
      createdAt: "2026-12-06T08:02:00.000Z",
    });

    const failingCompactor = new ContextCompactor(
      convs,
      audit,
      {
        async summarize() {
          throw new Error("summarizer timeout");
        },
      },
      clock,
      ids,
    );

    const outcome = await failingCompactor.maybeCompact({
      conversationId: "conv_1",
      workingContext: wc,
    });
    expect(outcome.compacted).toBe(false);
    expect(outcome.summary?.id).toBe(prev.id);
    expect(convs.getLatestContextSummary("conv_1")?.id).toBe(prev.id);
    expect(
      audit.listRecent(5).some((e) => e.eventType === "context_compaction.failed"),
    ).toBe(true);
  });

  it("records source=llm when primary succeeds and degrades to deterministic_fallback on primary failure", async () => {
    const { convs, audit, clock, ids, wc } = seedMessages(16);

    const primaryOk = new FallbackContextSummarizer(
      {
        async summarize() {
          return {
            confirmedDecisions: ["确认清炒时蔬"],
            rejectedOptions: ["麻婆豆腐"],
            mentionedFacts: ["限15分钟"],
            openQuestions: [],
          };
        },
      },
      new DeterministicFallbackSummarizer(),
    );
    const compactorOk = new ContextCompactor(convs, audit, primaryOk, clock, ids);
    const resOk = await compactorOk.maybeCompact({
      conversationId: "conv_1",
      workingContext: wc,
    });
    expect(resOk.compacted).toBe(true);
    expect(resOk.summary?.confirmedDecisions).toEqual(["确认清炒时蔬"]);
    expect(audit.listRecent(1)[0]?.payload).toMatchObject({ source: "llm" });

    // Primary throws -> fallback wrapper degrades cleanly instead of failing compaction
    const seed2 = seedMessages(16);
    const primaryFail = new FallbackContextSummarizer(
      {
        async summarize() {
          throw new Error("upstream 503");
        },
      },
      new DeterministicFallbackSummarizer(),
    );
    const compactorDegraded = new ContextCompactor(
      seed2.convs,
      seed2.audit,
      primaryFail,
      seed2.clock,
      seed2.ids,
    );
    const resDegraded = await compactorDegraded.maybeCompact({
      conversationId: "conv_1",
      workingContext: seed2.wc,
    });
    expect(resDegraded.compacted).toBe(true);
    expect(resDegraded.summary?.rejectedOptions).toContain("麻婆豆腐");
    expect(seed2.audit.listRecent(1)[0]?.payload).toMatchObject({
      source: "deterministic_fallback",
    });
  });
});
