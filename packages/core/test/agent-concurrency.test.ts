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
  InMemoryAuditRepository,
  InMemoryConversationRepository,
  InMemoryDatabase,
  InMemoryInventoryRepository,
  InMemoryMealLogRepository,
  InMemoryPendingActionRepository,
  InMemoryProfileRepository,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

describe("AgentService per-conversation concurrency lock", () => {
  it("rejects overlapping sends to the same conversation with 409 CONVERSATION_BUSY and releases lock afterward", async () => {
    const db = new InMemoryDatabase();
    const clock = new FakeClock("2026-12-07T00:00:00.000Z");
    const ids = new SequentialIdGenerator();
    const audit = new InMemoryAuditRepository(db);
    const inventoryRepo = new InMemoryInventoryRepository(db);
    const profileRepo = new InMemoryProfileRepository(db);
    const mealLogRepo = new InMemoryMealLogRepository(db);
    const conversationRepo = new InMemoryConversationRepository(db);
    const pendingActionRepo = new InMemoryPendingActionRepository(db);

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
    expect(firstResult.assistantMessage.content).toBe("推荐番茄炒蛋。");
    expect(agentService.isConversationBusy(conversation.id)).toBe(false);
  });
});
