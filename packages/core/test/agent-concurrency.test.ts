import { describe, expect, it } from "vitest";
import {
  AgentService,
  AppError,
  ContextCompactor,
  ConversationService,
  DeterministicFallbackSummarizer,
  InventoryService,
  MealLogService,
  PendingActionService,
  ProfileService,
  type AgentRuntime,
  type AgentTurnOutput,
} from "../src/index.js";
import {
  FakeClock,
  SequentialIdGenerator,
  createInMemoryRepositories,
} from "@agent-meal/fakes";

describe("AgentService per-conversation concurrency lock", () => {
  it("rejects overlapping sends to the same conversation with 409 CONVERSATION_BUSY and releases lock afterward", async () => {
    const {
      db,
      auditRepo: audit,
      inventoryRepo,
      profileRepo,
      mealLogRepo,
      conversationRepo,
      pendingActionRepo,
    } = createInMemoryRepositories();
    const clock = new FakeClock("2026-12-07T00:00:00.000Z");
    const ids = new SequentialIdGenerator();

    const inventoryService = new InventoryService(inventoryRepo, audit, clock, ids);
    const profileService = new ProfileService(profileRepo, audit, clock, ids);
    const mealLogService = new MealLogService(mealLogRepo, audit, clock, ids);
    const conversationService = new ConversationService(
      conversationRepo,
      pendingActionRepo,
      db,
      clock,
      ids,
    );
    const pendingActionService = new PendingActionService(
      pendingActionRepo,
      inventoryRepo,
      inventoryService,
      mealLogService,
      profileService,
      conversationService,
      audit,
      db,
      clock,
      ids,
    );
    const compactor = new ContextCompactor(
      conversationRepo,
      audit,
      new DeterministicFallbackSummarizer(),
      clock,
      ids,
    );

    let releaseTurn: ((value: AgentTurnOutput) => void) | null = null;
    const controlledRuntime: AgentRuntime = {
      runTurn: () =>
        new Promise<AgentTurnOutput>((resolve) => {
          releaseTurn = resolve;
        }),
    };

    const agentService = new AgentService(
      controlledRuntime,
      conversationRepo,
      conversationService,
      inventoryService,
      mealLogService,
      profileService,
      pendingActionService,
      compactor,
      audit,
      clock,
      ids,
    );

    const { conversation } = conversationService.createConversation();
    const firstPromise = agentService.sendMessage(conversation.id, "今晚吃什么？");

    expect(agentService.isConversationBusy(conversation.id)).toBe(true);

    let secondError: unknown;
    try {
      await agentService.sendMessage(conversation.id, "重复连点消息");
    } catch (err) {
      secondError = err;
    }

    expect(secondError).toBeInstanceOf(AppError);
    expect((secondError as AppError).code).toBe("CONVERSATION_BUSY");
    expect((secondError as AppError).statusCode).toBe(409);

    // Ensure duplicate message was never persisted
    expect(conversationRepo.listMessages(conversation.id)).toHaveLength(1);

    releaseTurn!({
      assistantText: "推荐番茄炒蛋。",
      toolMessages: [],
      createdPendingActions: [],
      allergenBlockedReasons: [],
    });

    const firstResult = await firstPromise;
    expect(firstResult.cancelled).toBe(false);
    expect(firstResult.assistantMessage?.content).toBe("推荐番茄炒蛋。");
    expect(agentService.isConversationBusy(conversation.id)).toBe(false);
  });

  it("handles aborted turn: persists partial text when produced, skips assistant message when empty", async () => {
    const {
      db,
      auditRepo: audit,
      inventoryRepo,
      profileRepo,
      mealLogRepo,
      conversationRepo,
      pendingActionRepo,
    } = createInMemoryRepositories();
    const clock = new FakeClock("2026-12-22T00:00:00.000Z");
    const ids = new SequentialIdGenerator();

    const inventoryService = new InventoryService(inventoryRepo, audit, clock, ids);
    const profileService = new ProfileService(profileRepo, audit, clock, ids);
    const mealLogService = new MealLogService(mealLogRepo, audit, clock, ids);
    const conversationService = new ConversationService(
      conversationRepo,
      pendingActionRepo,
      db,
      clock,
      ids,
    );
    const pendingActionService = new PendingActionService(
      pendingActionRepo,
      inventoryRepo,
      inventoryService,
      mealLogService,
      profileService,
      conversationService,
      audit,
      db,
      clock,
      ids,
    );
    const compactor = new ContextCompactor(
      conversationRepo,
      audit,
      new DeterministicFallbackSummarizer(),
      clock,
      ids,
    );

    let mode: "empty_abort" | "partial_abort" = "empty_abort";
    const runtime: AgentRuntime = {
      runTurn: async () => ({
        assistantText: mode === "empty_abort" ? "" : "先推荐番茄炒蛋，做法如下：",
        toolMessages: [],
        createdPendingActions: [],
        allergenBlockedReasons: [],
        aborted: true,
      }),
    };

    const agentService = new AgentService(
      runtime,
      conversationRepo,
      conversationService,
      inventoryService,
      mealLogService,
      profileService,
      pendingActionService,
      compactor,
      audit,
      clock,
      ids,
    );

    const { conversation } = conversationService.createConversation();
    const emptyEvents: string[] = [];
    const emptyRes = await agentService.sendMessage(conversation.id, "第一问", {
      onEvent: (ev) => emptyEvents.push(ev.type),
    });
    expect(emptyRes.cancelled).toBe(true);
    expect(emptyRes.assistantMessage).toBeNull();
    expect(emptyEvents).toContain("cancelled");
    expect(
      conversationRepo
        .listMessages(conversation.id)
        .filter((m) => m.role === "assistant"),
    ).toHaveLength(0);

    mode = "partial_abort";
    const partialEvents: string[] = [];
    const partialRes = await agentService.sendMessage(conversation.id, "第二问", {
      onEvent: (ev) => partialEvents.push(ev.type),
    });
    expect(partialRes.cancelled).toBe(true);
    expect(partialRes.assistantMessage?.content).toBe("先推荐番茄炒蛋，做法如下：");
    expect(partialEvents).toContain("cancelled");
    expect(
      conversationRepo
        .listMessages(conversation.id)
        .filter((m) => m.role === "assistant"),
    ).toHaveLength(1);
  });
});
