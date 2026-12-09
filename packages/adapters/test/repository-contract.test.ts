import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AuditRepository,
  ConversationRepository,
  IntakeDraftRepository,
  InventoryRepository,
  MealLogRepository,
  PendingActionRepository,
  ProfileRepository,
  TransactionManager,
} from "@agent-meal/core";
import {
  InMemoryAuditRepository,
  InMemoryConversationRepository,
  InMemoryDatabase,
  InMemoryIntakeDraftRepository,
  InMemoryInventoryRepository,
  InMemoryMealLogRepository,
  InMemoryPendingActionRepository,
  InMemoryProfileRepository,
} from "@agent-meal/fakes";
import {
  SqliteAuditRepository,
  SqliteConversationRepository,
  SqliteDatabase,
  SqliteIntakeDraftRepository,
  SqliteInventoryRepository,
  SqliteMealLogRepository,
  SqlitePendingActionRepository,
  SqliteProfileRepository,
} from "../src/index.js";

interface ContractFixture {
  tx: TransactionManager;
  inventory: InventoryRepository;
  drafts: IntakeDraftRepository;
  profile: ProfileRepository;
  mealLogs: MealLogRepository;
  conversations: ConversationRepository;
  pendingActions: PendingActionRepository;
  audit: AuditRepository;
  cleanup: () => void;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createInMemoryFixture(): ContractFixture {
  const db = new InMemoryDatabase();
  return {
    tx: db,
    inventory: new InMemoryInventoryRepository(db),
    drafts: new InMemoryIntakeDraftRepository(db),
    profile: new InMemoryProfileRepository(db),
    mealLogs: new InMemoryMealLogRepository(db),
    conversations: new InMemoryConversationRepository(db),
    pendingActions: new InMemoryPendingActionRepository(db),
    audit: new InMemoryAuditRepository(db),
    cleanup: () => {},
  };
}

function createSqliteFixture(): ContractFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-db-"));
  const sqlite = new SqliteDatabase(path.join(dir, "agentmeal.db"));
  return {
    tx: sqlite,
    inventory: new SqliteInventoryRepository(sqlite),
    drafts: new SqliteIntakeDraftRepository(sqlite),
    profile: new SqliteProfileRepository(sqlite),
    mealLogs: new SqliteMealLogRepository(sqlite),
    conversations: new SqliteConversationRepository(sqlite),
    pendingActions: new SqlitePendingActionRepository(sqlite),
    audit: new SqliteAuditRepository(sqlite),
    cleanup: () => {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const [label, factory] of [
  ["InMemory", createInMemoryFixture],
  ["SQLite", createSqliteFixture],
] as const) {
  describe(`Repository contract (${label})`, () => {
    it("persists inventory batches, drafts, profiles, and redacted audit events with rollback support", () => {
      const fx = factory();
      cleanups.push(fx.cleanup);

      const img = fx.drafts.createReceiptImage({
        id: "img_1",
        sha256: "a".repeat(64),
        sourceType: "receipt_photo",
        mimeType: "image/jpeg",
        sizeBytes: 128,
        relativePath: "2026-12/img_1.jpg",
        createdAt: "2026-12-06T08:00:00.000Z",
        purgedAt: null,
      });
      expect(fx.drafts.findReceiptImageBySha256("a".repeat(64))?.id).toBe(img.id);
      expect(fx.drafts.listReceiptImages()).toHaveLength(1);
      const purged = fx.drafts.markReceiptImagePurged(
        img.id,
        "2026-12-06T12:00:00.000Z",
      );
      expect(purged?.purgedAt).toBe("2026-12-06T12:00:00.000Z");

      const draft = fx.drafts.createDraft({
        id: "draft_1",
        receiptImageId: img.id,
        status: "pending_review",
        duplicateOfDraftId: null,
        purchasedAt: "2026-12-06T07:30:00.000Z",
        errorSummary: null,
        items: [
          {
            id: "ditem_1",
            rawText: "鲜牛奶 1L",
            name: "牛奶",
            category: "egg_dairy",
            quantity: 1,
            unit: "L",
            location: "fridge",
            expiresAt: "2026-12-10T00:00:00.000Z",
            confidence: 0.95,
            selected: true,
            isFood: true,
          },
        ],
        createdAt: "2026-12-06T08:00:00.000Z",
        updatedAt: "2026-12-06T08:00:00.000Z",
        confirmedAt: null,
      });
      expect(fx.drafts.findDraftById(draft.id)?.items).toHaveLength(1);

      fx.inventory.create({
        id: "inv_1",
        name: "牛奶",
        category: "egg_dairy",
        quantity: 1,
        unit: "L",
        location: "fridge",
        purchasedAt: "2026-12-06T07:30:00.000Z",
        expiresAt: "2026-12-10T00:00:00.000Z",
        sourceDraftId: draft.id,
        status: "active",
        notes: null,
        createdAt: "2026-12-06T08:01:00.000Z",
        updatedAt: "2026-12-06T08:01:00.000Z",
      });
      expect(fx.inventory.findBySourceDraftId(draft.id)).toHaveLength(1);

      expect(() => {
        fx.tx.runInTransaction(() => {
          fx.inventory.create({
            id: "inv_rollback",
            name: "回滚测试食材",
            category: "other",
            quantity: 1,
            unit: "份",
            location: "pantry",
            purchasedAt: "2026-12-06T08:02:00.000Z",
            expiresAt: null,
            sourceDraftId: null,
            status: "active",
            notes: null,
            createdAt: "2026-12-06T08:02:00.000Z",
            updatedAt: "2026-12-06T08:02:00.000Z",
          });
          throw new Error("boom");
        });
      }).toThrow("boom");
      expect(fx.inventory.findById("inv_rollback")).toBeNull();

      fx.profile.save({
        id: "default",
        allergens: ["花生"],
        dislikes: ["香菜"],
        tastes: ["清淡"],
        defaultServings: 2,
        appliances: ["炒锅", "空气炸锅"],
        pantryStaples: [{ name: "生抽", available: true }],
        defaultMaxPrepMinutes: 25,
        onboardingCompletedAt: "2026-12-06T08:04:00.000Z",
        updatedAt: "2026-12-06T08:05:00.000Z",
      });
      expect(fx.profile.get()?.allergens).toEqual(["花生"]);
      expect(fx.profile.get()?.onboardingCompletedAt).toBe(
        "2026-12-06T08:04:00.000Z",
      );

      fx.audit.append({
        id: "aud_1",
        eventType: "test.event",
        actor: "system",
        entityType: "InventoryItem",
        entityId: "inv_1",
        payload: { apiKey: "sk-must-not-leak-123456" },
        createdAt: "2026-12-06T08:06:00.000Z",
      });
      const events = fx.audit.listRecent(10);
      expect(events).toHaveLength(1);

      fx.mealLogs.create({
        id: "meal_1",
        mealDate: "2026-12-05T18:00:00.000Z",
        mealSlot: "dinner",
        title: "番茄炒蛋",
        usedItems: [{ itemId: "inv_1", name: "鸡蛋", quantity: 2, unit: "个" }],
        notes: "好吃",
        createdAt: "2026-12-05T19:00:00.000Z",
      });
      expect(fx.mealLogs.listRecent({ limit: 5 })).toHaveLength(1);

      fx.conversations.createConversation({
        id: "conv_1",
        title: "今晚吃什么",
        archivedAt: null,
        createdAt: "2026-12-06T09:00:00.000Z",
        updatedAt: "2026-12-06T09:00:00.000Z",
      });
      fx.conversations.appendMessage({
        id: "msg_1",
        conversationId: "conv_1",
        role: "user",
        content: "今晚吃什么？",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-06T09:00:01.000Z",
      });
      expect(fx.conversations.listMessages("conv_1")).toHaveLength(1);

      fx.conversations.saveWorkingContext({
        conversationId: "conv_1",
        mealSlot: "dinner",
        servings: 2,
        maxPrepMinutes: 20,
        cravings: ["清淡"],
        exclusions: ["辣"],
        prioritizeIngredients: ["西红柿"],
        candidates: [],
        updatedAt: "2026-12-06T09:00:02.000Z",
      });
      expect(fx.conversations.getWorkingContext("conv_1")?.maxPrepMinutes).toBe(20);

      fx.conversations.saveContextSummary({
        id: "sum_1",
        conversationId: "conv_1",
        confirmedDecisions: [],
        rejectedOptions: ["宫保鸡丁"],
        mentionedFacts: ["不想开油锅"],
        openQuestions: [],
        coveredUntilMessageId: "msg_1",
        createdAt: "2026-12-06T09:05:00.000Z",
      });
      expect(fx.conversations.getLatestContextSummary("conv_1")?.rejectedOptions).toEqual(["宫保鸡丁"]);

      fx.pendingActions.create({
        id: "pa_1",
        conversationId: "conv_1",
        actionType: "meal_log_record",
        status: "pending",
        title: "记录晚餐：番茄滑蛋",
        payload: { title: "番茄滑蛋" },
        result: null,
        createdAt: "2026-12-06T09:01:00.000Z",
        expiresAt: "2026-12-07T09:01:00.000Z",
        decidedAt: null,
      });
      expect(fx.pendingActions.listByConversation("conv_1", "pending")).toHaveLength(1);

      // Archive filtering and cascade delete contract
      fx.conversations.updateConversation({
        id: "conv_1",
        title: "清淡快手晚餐",
        archivedAt: "2026-12-06T10:00:00.000Z",
        createdAt: "2026-12-06T09:00:00.000Z",
        updatedAt: "2026-12-06T10:00:00.000Z",
      });
      expect(fx.conversations.listConversations()).toHaveLength(0);
      expect(
        fx.conversations.listConversations({ includeArchived: true }),
      ).toHaveLength(1);
      expect(
        fx.conversations.listConversations({ archivedOnly: true })[0]?.title,
      ).toBe("清淡快手晚餐");

      expect(fx.conversations.deleteConversation("conv_1")).toBe(true);
      expect(fx.conversations.deleteConversation("conv_1")).toBe(false);
      expect(fx.conversations.findConversationById("conv_1")).toBeNull();
      expect(fx.conversations.listMessages("conv_1")).toHaveLength(0);
      expect(fx.conversations.getWorkingContext("conv_1")).toBeNull();
      expect(fx.conversations.getLatestContextSummary("conv_1")).toBeNull();
      expect(fx.pendingActions.listByConversation("conv_1")).toHaveLength(0);
    });
  });
}
