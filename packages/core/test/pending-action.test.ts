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

    // ADR 0023: expired transition & audit must survive outside rolled-back tx
    expect(fx.pendingActions.getById(pa2.id).status).toBe("expired");
    expect(
      fx.auditRepo
        .listRecent(10)
        .some(
          (e) =>
            e.eventType === "pending_action.expired" && e.entityId === pa2.id,
        ),
    ).toBe(true);
  });

  it("persists allergen.blocked audit on decide() rejection without mutating inventory or meal logs", () => {
    const fx = setup();
    const pa = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "meal_log_record",
      title: "记录餐食：炒青菜",
      payload: {
        mealDate: "2026-12-06",
        mealSlot: "dinner",
        title: "炒青菜",
        usedItems: [{ itemId: null, name: "小青菜", quantity: 1, unit: "把" }],
      },
    });

    // User later records peanut allergy, then tries to approve with peanut override
    fx.profile.update({ allergens: ["花生"] });

    expect(() =>
      fx.pendingActions.decide(pa.id, {
        decision: "approve",
        overridePayload: {
          title: "花生拌青菜",
          usedItems: [{ itemId: null, name: "花生碎", quantity: 20, unit: "g" }],
        },
      }),
    ).toThrowError(/过敏原/);

    // Audit persisted even though decide() threw ALLERGEN_BLOCKED
    expect(
      fx.auditRepo
        .listRecent(10)
        .some((e) => e.eventType === "allergen.blocked"),
    ).toBe(true);
    // Meal log was not created and action remains pending
    expect(fx.mealLogs.listRecent({ days: 7 })).toHaveLength(0);
    expect(fx.pendingActions.getById(pa.id).status).toBe("pending");
  });

  it("applies inventory_add with shelf-life computation and overridePayload, and applies inventory_adjust safely skipping missing items", () => {
    const fx = setup();

    // 1. Propose adding 2 items via conversation
    const addPa = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "inventory_add",
      title: "入库食材：小青菜、嫩豆腐",
      payload: {
        items: [
          {
            name: "小青菜",
            category: "vegetable",
            quantity: 2,
            unit: "把",
            location: "fridge",
            estimatedShelfLifeDays: 4,
          },
          {
            name: "嫩豆腐",
            category: "egg_dairy",
            quantity: 1,
            unit: "盒",
            location: "fridge",
            estimatedShelfLifeDays: 3,
          },
        ],
        reason: "菜市场刚买",
      },
    });
    expect(fx.inventory.list()).toHaveLength(0);

    // Approve with overridePayload adjusting quantity of 小青菜 to 3
    const addRes = fx.pendingActions.decide(addPa.id, {
      decision: "approve",
      overridePayload: {
        items: [
          {
            name: "小青菜",
            category: "vegetable",
            quantity: 3,
            unit: "把",
            location: "fridge",
            estimatedShelfLifeDays: 4,
          },
          {
            name: "嫩豆腐",
            category: "egg_dairy",
            quantity: 1,
            unit: "盒",
            location: "fridge",
            estimatedShelfLifeDays: 3,
          },
        ],
      },
    });
    expect(addRes.pendingAction.status).toBe("approved");
    const inv = fx.inventory.list();
    expect(inv).toHaveLength(2);
    const greens = inv.find((i) => i.name === "小青菜")!;
    const tofu = inv.find((i) => i.name === "嫩豆腐")!;
    expect(greens.quantity).toBe(3);
    expect(greens.expiresAt).toBe("2026-12-10T08:00:00.000Z");

    // 2. Propose adjusting existing items + 1 missing itemId
    const adjustPa = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "inventory_adjust",
      title: "盘点库存：青菜减量、豆腐扔掉",
      payload: {
        items: [
          {
            itemId: greens.id,
            itemName: "小青菜",
            setQuantity: 1,
            status: "low",
            reason: "盘点只剩1把",
          },
          {
            itemId: tofu.id,
            itemName: "嫩豆腐",
            status: "discarded",
            reason: "变质扔掉",
          },
          {
            itemId: "inv_missing_999",
            itemName: "不存在的批次",
            setQuantity: 0,
            reason: "测试安全跳过",
          },
        ],
      },
    });

    const adjRes = fx.pendingActions.decide(adjustPa.id, {
      decision: "approve",
    });
    expect(adjRes.pendingAction.status).toBe("approved");
    expect(fx.inventory.getById(greens.id).quantity).toBe(1);
    expect(fx.inventory.getById(greens.id).status).toBe("low");
    expect(fx.inventory.getById(tofu.id).quantity).toBe(0);
    expect(fx.inventory.getById(tofu.id).status).toBe("discarded");
    expect(
      (adjRes.appliedResult as { skippedItems: unknown[] }).skippedItems,
    ).toHaveLength(1);
  });

  it("executes meal_adopt atomically (MealLog + inventory deduction + WorkingContext selected) and enforces allergen guard via itemId lookup", () => {
    const fx = setup();
    const tomato = fx.inventory.create({
      name: "西红柿",
      category: "vegetable",
      quantity: 3,
      unit: "个",
      location: "fridge",
    });
    const eggs = fx.inventory.create({
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 6,
      unit: "个",
      location: "fridge",
    });
    const peanuts = fx.inventory.create({
      name: "花生米",
      category: "snack",
      quantity: 1,
      unit: "袋",
      location: "pantry",
    });

    fx.conversations.patchWorkingContext(fx.conversationId, {
      upsertCandidates: [
        {
          id: "cand_1",
          title: "番茄炒蛋",
          usedItemIds: [tomato.id, eggs.id],
          missingItems: [],
          estMinutes: 15,
          status: "proposed",
        },
      ],
    });

    const adoptPa = fx.pendingActions.propose({
      conversationId: fx.conversationId,
      actionType: "meal_adopt",
      title: "采纳并更新库存：番茄炒蛋",
      payload: {
        mealDate: "2026-12-08T12:00:00.000Z",
        mealSlot: "lunch",
        title: "番茄炒蛋",
        usedItems: [
          { itemId: tomato.id, name: "西红柿", quantity: 2, unit: "个" },
          { itemId: eggs.id, name: "鸡蛋", quantity: 3, unit: "个" },
        ],
        consumeItems: [
          {
            itemId: tomato.id,
            itemName: "西红柿",
            deltaQty: 2,
            reason: "做番茄炒蛋",
          },
          {
            itemId: eggs.id,
            itemName: "鸡蛋",
            deltaQty: 3,
            reason: "做番茄炒蛋",
          },
        ],
      },
    });

    // Before approval: zero meal logs and full inventory
    expect(fx.mealLogs.listRecent({ days: 7 })).toHaveLength(0);
    expect(fx.inventory.getById(tomato.id).quantity).toBe(3);

    // Approve with overridePayload adjusting egg deduction from 3 -> 2
    const approved = fx.pendingActions.decide(adoptPa.id, {
      decision: "approve",
      overridePayload: {
        consumeItems: [
          {
            itemId: tomato.id,
            itemName: "西红柿",
            deltaQty: 2,
            reason: "做番茄炒蛋",
          },
          {
            itemId: eggs.id,
            itemName: "鸡蛋",
            deltaQty: 2,
            reason: "做番茄炒蛋",
          },
        ],
      },
    });
    expect(approved.pendingAction.status).toBe("approved");
    expect(fx.mealLogs.listRecent({ days: 7 })).toHaveLength(1);
    expect(fx.mealLogs.listRecent({ days: 7 })[0]?.title).toBe("番茄炒蛋");
    expect(fx.inventory.getById(tomato.id).quantity).toBe(1);
    expect(fx.inventory.getById(eggs.id).quantity).toBe(4);
    expect(
      fx.conversations
        .getWorkingContext(fx.conversationId)
        .candidates.find((c) => c.title === "番茄炒蛋")?.status,
    ).toBe("selected");

    // Idempotent repeat approve does not duplicate mealLog or double-deduct
    const repeat = fx.pendingActions.decide(adoptPa.id, {
      decision: "approve",
    });
    expect(repeat.alreadyDecided).toBe(true);
    expect(fx.mealLogs.listRecent({ days: 7 })).toHaveLength(1);
    expect(fx.inventory.getById(tomato.id).quantity).toBe(1);

    // Allergen guard blocks meal_adopt even when only itemId (without peanut name) is passed
    fx.profile.update({ allergens: ["花生"] });
    expect(() =>
      fx.pendingActions.propose({
        conversationId: fx.conversationId,
        actionType: "meal_adopt",
        title: "采纳并更新库存：家常拌菜",
        payload: {
          mealDate: "2026-12-08T18:00:00.000Z",
          mealSlot: "dinner",
          title: "家常拌菜",
          usedItems: [],
          consumeItems: [
            { itemId: peanuts.id, deltaQty: 1, reason: "配料" },
          ],
        },
      }),
    ).toThrow(AppError);
  });
});
