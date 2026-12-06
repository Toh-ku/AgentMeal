import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.js";
import { ConversationService } from "../src/conversation/conversation-service.js";
import { InventoryService } from "../src/inventory/inventory-service.js";
import { MealLogService } from "../src/meal-log/meal-log-service.js";
import { PendingActionService } from "../src/pending-action/pending-action-service.js";
import { ProfileService } from "../src/profile/profile-service.js";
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

function setup() {
  const db = new InMemoryDatabase();
  const clock = new FakeClock("2026-12-06T08:00:00.000Z");
  const ids = new SequentialIdGenerator();
  const invRepo = new InMemoryInventoryRepository(db);
  const mealRepo = new InMemoryMealLogRepository(db);
  const profRepo = new InMemoryProfileRepository(db);
  const convRepo = new InMemoryConversationRepository(db);
  const paRepo = new InMemoryPendingActionRepository(db);
  const auditRepo = new InMemoryAuditRepository(db);

  const inventory = new InventoryService(invRepo, auditRepo, clock, ids);
  const mealLogs = new MealLogService(mealRepo, auditRepo, clock, ids);
  const profile = new ProfileService(profRepo, auditRepo, clock, ids);
  const conversations = new ConversationService(
    convRepo,
    paRepo,
    db,
    clock,
    ids,
  );
  const pendingActions = new PendingActionService(
    paRepo,
    invRepo,
    inventory,
    mealLogs,
    profile,
    conversations,
    auditRepo,
    db,
    clock,
    ids,
  );

  const { conversation } = conversations.createConversation({ title: "晚餐" });
  return {
    clock,
    inventory,
    mealLogs,
    profile,
    conversations,
    pendingActions,
    auditRepo,
    conversationId: conversation.id,
  };
}

describe("PendingActionService", () => {
  it("applies inventory_consume atomically on approve and stays idempotent on repeat approve", () => {
    const fx = setup();
    const eggs = fx.inventory.create({
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 4,
      unit: "个",
      location: "fridge",
    });

    const pa = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "inventory_consume",
      title: "扣减库存：番茄炒蛋",
      payload: {
        mealTitle: "番茄炒蛋",
        items: [{ itemId: eggs.id, deltaQty: 2, reason: "做番茄炒蛋用掉2个" }],
      },
    });

    expect(fx.inventory.getById(eggs.id).quantity).toBe(4);

    const first = fx.pendingActions.decide(pa.id, { decision: "approve" });
    expect(first.alreadyDecided).toBe(false);
    expect(first.pendingAction.status).toBe("approved");
    expect(fx.inventory.getById(eggs.id).quantity).toBe(2);

    const second = fx.pendingActions.decide(pa.id, { decision: "approve" });
    expect(second.alreadyDecided).toBe(true);
    expect(fx.inventory.getById(eggs.id).quantity).toBe(2);
  });

  it("blocks proposing food actions matching known allergens and records audit event", () => {
    const fx = setup();
    fx.profile.update({ allergens: ["花生"] });

    expect(() =>
      fx.pendingActions.propose({
        conversationId: fx.conversationId,
        actionType: "meal_log_record",
        title: "记录餐食：宫保鸡丁",
        payload: {
          mealDate: "2026-12-06T18:00:00.000Z",
          mealSlot: "dinner",
          title: "宫保鸡丁",
          usedItems: [{ itemId: null, name: "花生米", quantity: 30, unit: "g" }],
        },
      }),
    ).toThrow(AppError);

    expect(
      fx.auditRepo.listRecent(5).some((e) => e.eventType === "allergen.blocked"),
    ).toBe(true);
  });

  it("records rejected dish in WorkingContext and rejects expired pending actions", () => {
    const fx = setup();
    const pa1 = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "meal_log_record",
      title: "记录餐食：酸辣土豆丝",
      payload: {
        mealDate: "2026-12-06T18:00:00.000Z",
        mealSlot: "dinner",
        title: "酸辣土豆丝",
        usedItems: [],
      },
    });

    const rejected = fx.pendingActions.decide(pa1.id, { decision: "reject" });
    expect(rejected.pendingAction.status).toBe("rejected");
    expect(
      fx.conversations.getWorkingContext(fx.conversationId).exclusions,
    ).toContain("酸辣土豆丝");

    const pa2 = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "meal_log_record",
      title: "记录餐食：清炒西兰花",
      payload: {
        mealDate: "2026-12-06T18:00:00.000Z",
        mealSlot: "dinner",
        title: "清炒西兰花",
        usedItems: [],
      },
    });

    fx.clock.advanceMinutes(25 * 60);
    expect(() =>
      fx.pendingActions.decide(pa2.id, { decision: "approve" }),
    ).toThrowError(/过期/);
  });
});
