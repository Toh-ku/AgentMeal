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
  ReminderSettingsRepository,
  ShoppingListRepository,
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
  InMemoryReminderSettingsRepository,
  InMemoryShoppingListRepository,
} from "@agent-meal/fakes";
import {
  createTenantRepositories,
  SqliteControlRepository,
  SqliteDatabase,
} from "../src/index.js";

const USER_A = "usr_aaaaaaaaaaaaaaaa";
const USER_B = "usr_bbbbbbbbbbbbbbbb";

function seedUser(
  sqlite: SqliteDatabase,
  userId: string,
  username: string,
): void {
  const control = new SqliteControlRepository(sqlite);
  control.createUser({
    id: userId,
    username,
    passwordHash: "scrypt$00000000000000000000000000000000$00",
    role: "user",
    status: "active",
    dailyChatQuota: 30,
    dailyVisionQuota: 10,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  });
}

interface ContractFixture {
  tx: TransactionManager;
  inventory: InventoryRepository;
  drafts: IntakeDraftRepository;
  profile: ProfileRepository;
  mealLogs: MealLogRepository;
  conversations: ConversationRepository;
  pendingActions: PendingActionRepository;
  shoppingList: ShoppingListRepository;
  reminderSettings: ReminderSettingsRepository;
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
    shoppingList: new InMemoryShoppingListRepository(db),
    reminderSettings: new InMemoryReminderSettingsRepository(db),
    audit: new InMemoryAuditRepository(db),
    cleanup: () => {},
  };
}

function createSqliteFixture(): ContractFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-db-"));
  const sqlite = new SqliteDatabase(path.join(dir, "agentmeal.db"));
  seedUser(sqlite, USER_A, "alice");
  const repos = createTenantRepositories(sqlite, USER_A);
  return {
    tx: sqlite,
    inventory: repos.inventory,
    drafts: repos.drafts,
    profile: repos.profile,
    mealLogs: repos.mealLogs,
    conversations: repos.conversations,
    pendingActions: repos.pendingActions,
    shoppingList: repos.shoppingList,
    reminderSettings: repos.reminderSettings,
    audit: repos.audit,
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
    it("persists all tenant domain entities, supports SQL pushdown queries, and rolls back failed transactions", () => {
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
      expect(fx.drafts.findReceiptImageBySha256("a".repeat(64))?.id).toBe(
        img.id,
      );
      expect(fx.drafts.getReceiptStorageStats().unpurgedCount).toBe(1);

      const draft = fx.drafts.createDraft({
        id: "draft_1",
        receiptImageId: img.id,
        receiptImageIds: [img.id],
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
      // Pending review draft -> image is unpurged and NOT purgeable
      expect(fx.drafts.getReceiptStorageStats()).toEqual({
        unpurgedCount: 1,
        unpurgedBytes: 128,
        purgedCount: 0,
        purgeableCount: 0,
        purgeableBytes: 0,
      });

      // Confirm draft -> image becomes purgeable
      fx.drafts.updateDraft({
        ...draft,
        status: "confirmed",
        confirmedAt: "2026-12-06T08:05:00.000Z",
      });
      expect(fx.drafts.getReceiptStorageStats().purgeableCount).toBe(1);
      expect(
        fx.drafts.listPurgeableReceiptImages({
          includeFailed: false,
          includeCancelled: false,
        }),
      ).toHaveLength(1);

      const purged = fx.drafts.markReceiptImagePurged(
        img.id,
        "2026-12-06T12:00:00.000Z",
      );
      expect(purged?.purgedAt).toBe("2026-12-06T12:00:00.000Z");
      expect(fx.drafts.getReceiptStorageStats()).toEqual({
        unpurgedCount: 0,
        unpurgedBytes: 0,
        purgedCount: 1,
        purgeableCount: 0,
        purgeableBytes: 0,
      });

      fx.inventory.create({
        id: "inv_1",
        name: "牛奶",
        category: "egg_dairy",
        quantity: 1,
        unit: "L",
        location: "fridge",
        purchasedAt: "2026-12-06T07:30:00.000Z",
        expiresAt: "2026-12-08T00:00:00.000Z",
        sourceDraftId: draft.id,
        status: "active",
        notes: null,
        createdAt: "2026-12-06T08:01:00.000Z",
        updatedAt: "2026-12-06T08:01:00.000Z",
      });
      fx.inventory.create({
        id: "inv_expired",
        name: "过期酸奶",
        category: "egg_dairy",
        quantity: 1,
        unit: "杯",
        location: "fridge",
        purchasedAt: "2026-12-01T07:30:00.000Z",
        expiresAt: "2026-12-05T00:00:00.000Z",
        sourceDraftId: null,
        status: "active",
        notes: null,
        createdAt: "2026-12-01T08:01:00.000Z",
        updatedAt: "2026-12-01T08:01:00.000Z",
      });
      expect(fx.inventory.findBySourceDraftId(draft.id)).toHaveLength(1);
      expect(
        fx.inventory
          .listExpiring({
            maxExpiresAtIso: "2026-12-09T23:59:59.999Z",
            includeExpired: false,
            minExpiresAtIso: "2026-12-06T00:00:00.000Z",
            limit: 10,
          })
          .map((i) => i.id),
      ).toEqual(["inv_1"]);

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
        mealDate: "2026-12-05",
        mealSlot: "dinner",
        title: "番茄炒蛋",
        usedItems: [{ itemId: "inv_1", name: "鸡蛋", quantity: 2, unit: "个" }],
        notes: "好吃",
        createdAt: "2026-12-05T19:00:00.000Z",
      });
      expect(fx.mealLogs.listRecent({ sinceIso: "2026-12-05", limit: 5 })).toHaveLength(1);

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
      fx.conversations.appendMessage({
        id: "msg_2",
        conversationId: "conv_1",
        role: "assistant",
        content: "推荐番茄炒蛋。",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-06T09:00:01.000Z",
      });
      expect(fx.conversations.listMessages("conv_1")).toHaveLength(2);
      expect(
        fx.conversations.listMessagesAfter("conv_1", "msg_1").map((m) => m.id),
      ).toEqual(["msg_2"]);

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
      expect(fx.conversations.getWorkingContext("conv_1")?.maxPrepMinutes).toBe(
        20,
      );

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
      expect(
        fx.conversations.getLatestContextSummary("conv_1")?.rejectedOptions,
      ).toEqual(["宫保鸡丁"]);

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

      // Shopping list & reminder settings contracts
      fx.shoppingList.create({
        id: "shop_1",
        name: "生抽",
        normalizedName: "生抽",
        category: "condiment",
        quantity: 1,
        unit: "瓶",
        status: "pending",
        source: "manual",
        notes: null,
        linkedDraftId: null,
        createdAt: "2026-12-06T09:10:00.000Z",
        updatedAt: "2026-12-06T09:10:00.000Z",
        purchasedAt: null,
      });
      expect(fx.shoppingList.findPendingByNormalizedName("生抽")?.id).toBe(
        "shop_1",
      );

      fx.reminderSettings.save({
        enabled: true,
        channel: "feishu",
        withinDays: 3,
        remindHour: 18,
        timezone: "Asia/Shanghai",
        lastSentLocalDate: null,
        lastAttemptAt: null,
        lastStatus: "never",
        lastError: null,
        nextRetryAt: null,
        dailyFailCount: 0,
        updatedAt: "2026-12-06T09:15:00.000Z",
      });
      const afterOutcome = fx.reminderSettings.recordDeliveryOutcome({
        lastSentLocalDate: "2026-12-06",
        lastAttemptAt: "2026-12-06T10:00:00.000Z",
        lastStatus: "sent",
        lastError: null,
        nextRetryAt: null,
        dailyFailCount: 0,
        updatedAt: "2026-12-06T10:00:00.000Z",
      });
      expect(afterOutcome.enabled).toBe(true);
      expect(afterOutcome.channel).toBe("feishu");
      expect(afterOutcome.lastStatus).toBe("sent");
      expect(afterOutcome.lastSentLocalDate).toBe("2026-12-06");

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

    it("persists receipt pipeline metadata and resolves findReusableDraftByImageHashes by exact ordered hashes", () => {
      const fx = factory();
      cleanups.push(fx.cleanup);

      const hash1 = "c".repeat(64);
      const hash2 = "d".repeat(64);
      const hash3 = "e".repeat(64);

      const img1 = fx.drafts.createReceiptImage({
        id: "img_p1",
        sha256: hash1,
        sourceType: "receipt_photo",
        mimeType: "image/jpeg",
        sizeBytes: 256,
        relativePath: "2026-12/img_p1.jpg",
        createdAt: "2026-12-25T08:00:00.000Z",
        purgedAt: null,
      });
      const img2 = fx.drafts.createReceiptImage({
        id: "img_p2",
        sha256: hash2,
        sourceType: "receipt_photo",
        mimeType: "image/png",
        sizeBytes: 512,
        relativePath: "2026-12/img_p2.png",
        createdAt: "2026-12-25T08:00:01.000Z",
        purgedAt: null,
      });
      const img3 = fx.drafts.createReceiptImage({
        id: "img_p3",
        sha256: hash3,
        sourceType: "receipt_photo",
        mimeType: "image/webp",
        sizeBytes: 128,
        relativePath: "2026-12/img_p3.webp",
        createdAt: "2026-12-25T08:00:02.000Z",
        purgedAt: null,
      });

      expect(fx.drafts.findReusableDraftByImageHashes([])).toBeNull();
      expect(fx.drafts.findReusableDraftByImageHashes([hash1])).toBeNull();

      const summary = {
        pipelineVersion: "1.0.0",
        totalDurationMs: 88.5,
        cacheHit: false,
        reusedFromDraftId: null,
        inputImageCount: 2,
        dedupedImageCount: 2,
        droppedItemCount: 1,
        operators: [
          {
            name: "NonFoodFilterOp",
            stage: "post_process" as const,
            version: "1.0.0",
            durationMs: 1.2,
            inputCount: 3,
            outputCount: 3,
            filteredCount: 1,
            mergedCount: 0,
            modifiedCount: 1,
            status: "ok" as const,
            note: "已拦截 1 条非食品",
          },
        ],
      };

      // 1. Multi-image confirmed draft with enriched item fields & pipeline summary
      fx.drafts.createDraft({
        id: "draft_multi_1",
        receiptImageId: img1.id,
        receiptImageIds: [img1.id, img2.id],
        status: "confirmed",
        duplicateOfDraftId: null,
        purchasedAt: "2026-12-25T07:50:00.000Z",
        errorSummary: null,
        items: [
          {
            id: "ditem_p1",
            rawText: "【特惠】香脆花生米 250g",
            name: "花生米",
            category: "snack",
            quantity: 250,
            unit: "g",
            location: "pantry",
            expiresAt: "2027-06-25T00:00:00.000Z",
            confidence: 0.94,
            selected: true,
            isFood: true,
            canonicalName: "花生",
            allergenWarnings: ["花生"],
            operatorNotes: ["allergen_flagged", "canonicalized"],
          },
        ],
        cacheHit: false,
        pipelineSummary: summary,
        createdAt: "2026-12-25T08:01:00.000Z",
        updatedAt: "2026-12-25T08:02:00.000Z",
        confirmedAt: "2026-12-25T08:02:00.000Z",
      });

      const loadedMulti = fx.drafts.findDraftById("draft_multi_1");
      expect(loadedMulti?.cacheHit).toBe(false);
      expect(loadedMulti?.pipelineSummary).toEqual(summary);
      expect(loadedMulti?.items[0]?.canonicalName).toBe("花生");
      expect(loadedMulti?.items[0]?.allergenWarnings).toEqual(["花生"]);
      expect(loadedMulti?.items[0]?.operatorNotes).toEqual([
        "allergen_flagged",
        "canonicalized",
      ]);

      // Exact ordered multi-image lookup matches; reversed or partial does not
      expect(
        fx.drafts.findReusableDraftByImageHashes([hash1, hash2])?.id,
      ).toBe("draft_multi_1");
      expect(
        fx.drafts.findReusableDraftByImageHashes([hash2, hash1]),
      ).toBeNull();
      expect(fx.drafts.findReusableDraftByImageHashes([hash1])).toBeNull();

      // 2. Newer failed and cancelled drafts for [hash1, hash2] must be ignored
      fx.drafts.createDraft({
        id: "draft_multi_failed",
        receiptImageId: img1.id,
        receiptImageIds: [img1.id, img2.id],
        status: "failed",
        duplicateOfDraftId: null,
        purchasedAt: null,
        errorSummary: "VLM error",
        items: [],
        createdAt: "2026-12-25T08:05:00.000Z",
        updatedAt: "2026-12-25T08:05:00.000Z",
        confirmedAt: null,
      });
      fx.drafts.createDraft({
        id: "draft_multi_cancelled",
        receiptImageId: img1.id,
        receiptImageIds: [img1.id, img2.id],
        status: "cancelled",
        duplicateOfDraftId: null,
        purchasedAt: null,
        errorSummary: null,
        items: [],
        createdAt: "2026-12-25T08:06:00.000Z",
        updatedAt: "2026-12-25T08:06:00.000Z",
        confirmedAt: null,
      });
      expect(
        fx.drafts.findReusableDraftByImageHashes([hash1, hash2])?.id,
      ).toBe("draft_multi_1");

      // 3. Newer pending_review cached draft becomes the most recent reusable match
      const cachedSummary = {
        ...summary,
        totalDurationMs: 2.1,
        cacheHit: true,
        reusedFromDraftId: "draft_multi_1",
        droppedItemCount: 0,
        operators: [],
      };
      fx.drafts.createDraft({
        id: "draft_multi_cached",
        receiptImageId: img1.id,
        receiptImageIds: [img1.id, img2.id],
        status: "pending_review",
        duplicateOfDraftId: "draft_multi_1",
        purchasedAt: "2026-12-25T07:50:00.000Z",
        errorSummary: null,
        items: [
          {
            id: "ditem_p2",
            rawText: "【特惠】香脆花生米 250g",
            name: "花生米",
            category: "snack",
            quantity: 250,
            unit: "g",
            location: "pantry",
            expiresAt: "2027-06-25T00:00:00.000Z",
            confidence: 0.94,
            selected: true,
            isFood: true,
            canonicalName: "花生",
            allergenWarnings: ["花生"],
            operatorNotes: ["reused_from_cache"],
          },
        ],
        cacheHit: true,
        pipelineSummary: cachedSummary,
        createdAt: "2026-12-25T08:10:00.000Z",
        updatedAt: "2026-12-25T08:10:00.000Z",
        confirmedAt: null,
      });
      const reusableLatest = fx.drafts.findReusableDraftByImageHashes([
        hash1,
        hash2,
      ]);
      expect(reusableLatest?.id).toBe("draft_multi_cached");
      expect(reusableLatest?.cacheHit).toBe(true);
      expect(reusableLatest?.pipelineSummary).toEqual(cachedSummary);
      expect(reusableLatest?.items[0]?.operatorNotes).toEqual([
        "reused_from_cache",
      ]);

      // 4. Single-image draft lookup and updateDraft persistence of pipeline metadata
      fx.drafts.createDraft({
        id: "draft_single_failed",
        receiptImageId: img3.id,
        receiptImageIds: [img3.id],
        status: "failed",
        duplicateOfDraftId: null,
        purchasedAt: null,
        errorSummary: "failed",
        items: [],
        createdAt: "2026-12-25T08:11:00.000Z",
        updatedAt: "2026-12-25T08:11:00.000Z",
        confirmedAt: null,
      });
      expect(fx.drafts.findReusableDraftByImageHashes([hash3])).toBeNull();

      const singleDraft = fx.drafts.createDraft({
        id: "draft_single_ok",
        receiptImageId: img3.id,
        receiptImageIds: [img3.id],
        status: "pending_review",
        duplicateOfDraftId: null,
        purchasedAt: "2026-12-25T08:00:00.000Z",
        errorSummary: null,
        items: [
          {
            id: "ditem_s1",
            rawText: "鲜牛奶 950ml",
            name: "鲜牛奶",
            category: "egg_dairy",
            quantity: 950,
            unit: "ml",
            location: "fridge",
            expiresAt: "2027-01-01T00:00:00.000Z",
            confidence: 0.95,
            selected: true,
            isFood: true,
            canonicalName: "牛奶",
          },
        ],
        createdAt: "2026-12-25T08:12:00.000Z",
        updatedAt: "2026-12-25T08:12:00.000Z",
        confirmedAt: null,
      });
      expect(fx.drafts.findReusableDraftByImageHashes([hash3])?.id).toBe(
        "draft_single_ok",
      );

      fx.drafts.updateDraft({
        ...singleDraft,
        status: "confirmed",
        confirmedAt: "2026-12-25T08:15:00.000Z",
        updatedAt: "2026-12-25T08:15:00.000Z",
        cacheHit: true,
        pipelineSummary: cachedSummary,
        items: [
          {
            ...singleDraft.items[0]!,
            allergenWarnings: ["牛奶"],
            operatorNotes: ["shelf_life_enriched"],
          },
        ],
      });
      const updatedSingle = fx.drafts.findDraftById("draft_single_ok");
      expect(updatedSingle?.cacheHit).toBe(true);
      expect(updatedSingle?.pipelineSummary).toEqual(cachedSummary);
      expect(updatedSingle?.items[0]?.canonicalName).toBe("牛奶");
      expect(updatedSingle?.items[0]?.allergenWarnings).toEqual(["牛奶"]);
      expect(updatedSingle?.items[0]?.operatorNotes).toEqual([
        "shelf_life_enriched",
      ]);
    });
  });
}

describe("Single-DB SQLite multi-tenant isolation, PRAGMAs, and schema hardening", () => {
  it("configures required PRAGMAs, creates all 23 unified tables, and executes incremental vacuum safely", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-pragma-"));
    const sqlite = new SqliteDatabase(path.join(dir, "agentmeal.db"));
    cleanups.push(() => {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const autoVacuum = sqlite.db.prepare("PRAGMA auto_vacuum;").get() as {
      auto_vacuum: number;
    };
    const journalMode = sqlite.db.prepare("PRAGMA journal_mode;").get() as {
      journal_mode: string;
    };
    const foreignKeys = sqlite.db.prepare("PRAGMA foreign_keys;").get() as {
      foreign_keys: number;
    };
    const busyTimeout = sqlite.db.prepare("PRAGMA busy_timeout;").get() as {
      timeout: number;
    };
    const synchronous = sqlite.db.prepare("PRAGMA synchronous;").get() as {
      synchronous: number;
    };
    const journalSizeLimit = sqlite.db
      .prepare("PRAGMA journal_size_limit;")
      .get() as { journal_size_limit: number };

    expect(autoVacuum.auto_vacuum).toBe(2); // INCREMENTAL
    expect(journalMode.journal_mode.toLowerCase()).toBe("wal");
    expect(foreignKeys.foreign_keys).toBe(1);
    expect(busyTimeout.timeout).toBe(5000);
    expect(synchronous.synchronous).toBe(1); // NORMAL
    expect(journalSizeLimit.journal_size_limit).toBe(67108864);

    const tables = (
      sqlite.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(tables).toEqual([
      "admin_audit_events",
      "audit_events",
      "context_summaries",
      "conversations",
      "intake_draft_images",
      "intake_draft_items",
      "intake_drafts",
      "inventory_items",
      "invite_codes",
      "meal_logs",
      "messages",
      "pending_actions",
      "quota_usage_daily",
      "receipt_images",
      "reminder_settings",
      "schema_migrations",
      "sessions",
      "shopping_list_items",
      "system_secrets",
      "user_profiles",
      "user_secrets",
      "users",
      "working_contexts",
    ]);
    expect(tables).toHaveLength(23);

    expect(() => sqlite.runIncrementalVacuum(16)).not.toThrow();
  });

  it("isolates all 15 tenant tables across users and enforces composite FKs & triggers at the SQLite layer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-iso-"));
    const sqlite = new SqliteDatabase(path.join(dir, "agentmeal.db"));
    cleanups.push(() => {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    seedUser(sqlite, USER_A, "alice");
    seedUser(sqlite, USER_B, "bob");

    const repoA = createTenantRepositories(sqlite, USER_A);
    const repoB = createTenantRepositories(sqlite, USER_B);

    // Populate ALL 15 tenant tables for User A
    repoA.drafts.createReceiptImage({
      id: "img_a1",
      sha256: "1".repeat(64),
      sourceType: "receipt_photo",
      mimeType: "image/png",
      sizeBytes: 512,
      relativePath: "2026-12/img_a1.png",
      createdAt: "2026-12-06T08:00:00.000Z",
      purgedAt: null,
    });
    repoA.drafts.createDraft({
      id: "draft_a1",
      receiptImageId: "img_a1",
      receiptImageIds: ["img_a1"],
      status: "confirmed",
      duplicateOfDraftId: null,
      purchasedAt: "2026-12-06T08:00:00.000Z",
      errorSummary: null,
      items: [
        {
          id: "ditem_a1",
          rawText: "番茄 500g",
          name: "番茄",
          category: "vegetable",
          quantity: 500,
          unit: "g",
          location: "fridge",
          expiresAt: "2026-12-10T00:00:00.000Z",
          confidence: 0.95,
          selected: true,
          isFood: true,
        },
      ],
      createdAt: "2026-12-06T08:01:00.000Z",
      updatedAt: "2026-12-06T08:02:00.000Z",
      confirmedAt: "2026-12-06T08:02:00.000Z",
    });
    repoA.inventory.create({
      id: "inv_a1",
      name: "番茄",
      category: "vegetable",
      quantity: 500,
      unit: "g",
      location: "fridge",
      purchasedAt: "2026-12-06T08:00:00.000Z",
      expiresAt: "2026-12-08T00:00:00.000Z",
      sourceDraftId: "draft_a1",
      status: "active",
      notes: "Alice private note",
      createdAt: "2026-12-06T08:03:00.000Z",
      updatedAt: "2026-12-06T08:03:00.000Z",
    });
    repoA.profile.save({
      id: "default",
      allergens: ["花生"],
      dislikes: ["香菜"],
      tastes: ["清淡"],
      defaultServings: 2,
      appliances: ["炒锅"],
      pantryStaples: [],
      defaultMaxPrepMinutes: 20,
      onboardingCompletedAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z",
    });
    repoA.mealLogs.create({
      id: "meal_a1",
      mealDate: "2026-12-06",
      mealSlot: "dinner",
      title: "番茄炒蛋",
      usedItems: [],
      notes: null,
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    repoA.conversations.createConversation({
      id: "conv_a1",
      title: "Alice 晚餐规划",
      archivedAt: null,
      createdAt: "2026-12-06T09:00:00.000Z",
      updatedAt: "2026-12-06T09:00:00.000Z",
    });
    repoA.conversations.appendMessage({
      id: "msg_a1",
      conversationId: "conv_a1",
      role: "user",
      content: "Alice 私有消息",
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: "2026-12-06T09:01:00.000Z",
    });
    repoA.conversations.saveWorkingContext({
      conversationId: "conv_a1",
      mealSlot: "dinner",
      servings: 2,
      maxPrepMinutes: 25,
      cravings: ["汤面"],
      exclusions: [],
      prioritizeIngredients: [],
      candidates: [],
      updatedAt: "2026-12-06T09:01:00.000Z",
    });
    repoA.conversations.saveContextSummary({
      id: "sum_a1",
      conversationId: "conv_a1",
      confirmedDecisions: ["番茄汤面"],
      rejectedOptions: [],
      mentionedFacts: [],
      openQuestions: [],
      coveredUntilMessageId: "msg_a1",
      createdAt: "2026-12-06T09:02:00.000Z",
    });
    repoA.pendingActions.create({
      id: "pa_a1",
      conversationId: "conv_a1",
      actionType: "meal_log_record",
      status: "pending",
      title: "记录番茄汤面",
      payload: { title: "番茄汤面" },
      result: null,
      createdAt: "2026-12-06T09:03:00.000Z",
      expiresAt: "2026-12-07T09:03:00.000Z",
      decidedAt: null,
    });
    repoA.shoppingList.create({
      id: "shop_a1",
      name: "生抽",
      normalizedName: "生抽",
      category: "condiment",
      quantity: 1,
      unit: "瓶",
      status: "pending",
      source: "manual",
      notes: null,
      linkedDraftId: "draft_a1",
      createdAt: "2026-12-06T09:04:00.000Z",
      updatedAt: "2026-12-06T09:04:00.000Z",
      purchasedAt: null,
    });
    repoA.reminderSettings.save({
      enabled: true,
      channel: "feishu",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      lastSentLocalDate: null,
      lastAttemptAt: null,
      lastStatus: "never",
      lastError: null,
      nextRetryAt: null,
      dailyFailCount: 0,
      updatedAt: "2026-12-06T09:05:00.000Z",
    });
    repoA.audit.append({
      id: "aud_a1",
      eventType: "alice.action",
      actor: "user",
      entityType: "InventoryItem",
      entityId: "inv_a1",
      payload: { secret: "alice" },
      createdAt: "2026-12-06T09:06:00.000Z",
    });

    // User B cannot READ, LIST, UPDATE, PURGE, or DELETE any of User A's records across all 15 tables
    expect(repoB.drafts.findReceiptImageBySha256("1".repeat(64))).toBeNull();
    expect(repoB.drafts.getReceiptStorageStats().unpurgedCount).toBe(0);
    expect(
      repoB.drafts.listPurgeableReceiptImages({
        includeFailed: true,
        includeCancelled: true,
      }),
    ).toHaveLength(0);
    expect(
      repoB.drafts.markReceiptImagePurged("img_a1", "2026-12-07T00:00:00.000Z"),
    ).toBeNull();
    expect(repoB.drafts.findDraftById("draft_a1")).toBeNull();
    expect(repoB.drafts.findLatestDraftByReceiptImageId("img_a1")).toBeNull();
    expect(
      repoA.drafts.findReusableDraftByImageHashes(["1".repeat(64)])?.id,
    ).toBe("draft_a1");
    expect(
      repoB.drafts.findReusableDraftByImageHashes(["1".repeat(64)]),
    ).toBeNull();

    // Update draft attempt by B does not mutate A's draft or draft items
    repoB.drafts.updateDraft({
      id: "draft_a1",
      receiptImageId: "img_a1",
      receiptImageIds: ["img_a1"],
      status: "cancelled",
      duplicateOfDraftId: null,
      purchasedAt: null,
      errorSummary: "hijacked",
      items: [],
      createdAt: "2026-12-06T08:01:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      confirmedAt: null,
    });
    expect(repoA.drafts.findDraftById("draft_a1")?.status).toBe("confirmed");
    expect(repoA.drafts.findDraftById("draft_a1")?.items).toHaveLength(1);

    expect(repoB.inventory.findById("inv_a1")).toBeNull();
    expect(repoB.inventory.findBySourceDraftId("draft_a1")).toHaveLength(0);
    expect(repoB.inventory.list()).toHaveLength(0);
    expect(
      repoB.inventory.listExpiring({
        maxExpiresAtIso: "2026-12-30T00:00:00.000Z",
        includeExpired: true,
        limit: 10,
      }),
    ).toHaveLength(0);
    expect(repoB.inventory.delete("inv_a1")).toBe(false);
    repoB.inventory.update({
      ...repoA.inventory.findById("inv_a1")!,
      name: "篡改食材",
    });
    expect(repoA.inventory.findById("inv_a1")?.name).toBe("番茄");

    expect(repoB.profile.get()).toBeNull();
    expect(repoB.mealLogs.findById("meal_a1")).toBeNull();
    expect(repoB.mealLogs.listRecent()).toHaveLength(0);
    expect(repoB.mealLogs.delete("meal_a1")).toBe(false);

    expect(repoB.conversations.findConversationById("conv_a1")).toBeNull();
    expect(
      repoB.conversations.listConversations({ includeArchived: true }),
    ).toHaveLength(0);
    expect(repoB.conversations.deleteConversation("conv_a1")).toBe(false);
    expect(repoB.conversations.listMessages("conv_a1")).toHaveLength(0);
    expect(
      repoB.conversations.listMessagesAfter("conv_a1", null),
    ).toHaveLength(0);
    expect(repoB.conversations.getWorkingContext("conv_a1")).toBeNull();
    expect(repoB.conversations.getLatestContextSummary("conv_a1")).toBeNull();

    expect(repoB.pendingActions.findById("pa_a1")).toBeNull();
    expect(repoB.pendingActions.listByConversation("conv_a1")).toHaveLength(0);
    repoB.pendingActions.update({
      ...repoA.pendingActions.findById("pa_a1")!,
      status: "rejected",
    });
    expect(repoA.pendingActions.findById("pa_a1")?.status).toBe("pending");

    expect(repoB.shoppingList.findById("shop_a1")).toBeNull();
    expect(repoB.shoppingList.findPendingByNormalizedName("生抽")).toBeNull();
    expect(repoB.shoppingList.findByLinkedDraftId("draft_a1")).toHaveLength(0);
    expect(repoB.shoppingList.list()).toHaveLength(0);
    expect(repoB.shoppingList.delete("shop_a1")).toBe(false);

    expect(repoB.reminderSettings.get()).toBeNull();
    expect(repoB.audit.listRecent(10)).toHaveLength(0);

    // Composite FKs & cross-tenant triggers reject cross-user child writes even in raw SQL
    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO intake_drafts (id, user_id, receipt_image_id, status, created_at, updated_at)
           VALUES ('draft_evil', ?, 'img_a1', 'pending_review', '2026-12-06T09:00:00.000Z', '2026-12-06T09:00:00.000Z')`,
        )
        .run(USER_B),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO intake_draft_items (id, user_id, draft_id, sort_order, raw_text, name, category, quantity, unit, location, confidence, selected, is_food)
           VALUES ('ditem_evil', ?, 'draft_a1', 0, 'x', 'x', 'other', 1, '个', 'fridge', 1, 1, 1)`,
        )
        .run(USER_B),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO intake_draft_images (user_id, draft_id, receipt_image_id, sort_order)
           VALUES (?, 'draft_a1', 'img_a1', 0)`,
        )
        .run(USER_B),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO inventory_items (id, user_id, name, category, quantity, unit, location, purchased_at, source_draft_id, status, created_at, updated_at)
           VALUES ('inv_evil', ?, 'x', 'other', 1, '个', 'fridge', '2026-12-06T00:00:00.000Z', 'draft_a1', 'active', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        )
        .run(USER_B),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO shopping_list_items (id, user_id, name, normalized_name, category, status, source, linked_draft_id, created_at, updated_at)
           VALUES ('shop_evil', ?, '盐', '盐', 'condiment', 'pending', 'manual', 'draft_a1', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        )
        .run(USER_B),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      repoB.conversations.appendMessage({
        id: "msg_evil",
        conversationId: "conv_a1",
        role: "user",
        content: "evil",
        toolName: null,
        toolCallId: null,
        metadata: null,
        createdAt: "2026-12-06T09:10:00.000Z",
      }),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      repoB.conversations.saveWorkingContext({
        conversationId: "conv_a1",
        mealSlot: "lunch",
        servings: 9,
        maxPrepMinutes: 5,
        cravings: ["hijack"],
        exclusions: [],
        prioritizeIngredients: [],
        candidates: [],
        updatedAt: "2026-12-06T09:10:00.000Z",
      }),
    ).toThrow(/FOREIGN KEY/i);
    // Verify Alice's WorkingContext was NOT overwritten
    expect(repoA.conversations.getWorkingContext("conv_a1")?.cravings).toEqual([
      "汤面",
    ]);

    expect(() =>
      repoB.conversations.saveContextSummary({
        id: "sum_evil",
        conversationId: "conv_a1",
        confirmedDecisions: [],
        rejectedOptions: [],
        mentionedFacts: [],
        openQuestions: [],
        coveredUntilMessageId: "msg_a1",
        createdAt: "2026-12-06T09:10:00.000Z",
      }),
    ).toThrow(/FOREIGN KEY/i);

    expect(() =>
      repoB.pendingActions.create({
        id: "pa_evil",
        conversationId: "conv_a1",
        actionType: "meal_log_record",
        status: "pending",
        title: "evil",
        payload: {},
        result: null,
        createdAt: "2026-12-06T09:10:00.000Z",
        expiresAt: "2026-12-07T09:10:00.000Z",
        decidedAt: null,
      }),
    ).toThrow(/FOREIGN KEY/i);

    // User A's records remain completely untouched
    expect(repoA.drafts.findReceiptImageBySha256("1".repeat(64))?.purgedAt).toBeNull();
    expect(repoA.inventory.findById("inv_a1")?.name).toBe("番茄");
    expect(repoA.conversations.listMessages("conv_a1")).toHaveLength(1);
  });

  it("enforces CHECK constraints, partial unique shopping index, ON DELETE SET NULL, and resilient JSON parsing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentmeal-check-"));
    const sqlite = new SqliteDatabase(path.join(dir, "agentmeal.db"));
    cleanups.push(() => {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    seedUser(sqlite, USER_A, "alice");
    seedUser(sqlite, USER_B, "bob");
    const repoA = createTenantRepositories(sqlite, USER_A);
    const repoB = createTenantRepositories(sqlite, USER_B);

    // 1. CHECK constraints reject invalid enums, invalid remind_hour, and non-YYYY-MM-DD meal_date
    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO inventory_items (id, user_id, name, category, quantity, unit, location, purchased_at, status, created_at, updated_at)
           VALUES ('inv_bad', ?, '蛋', 'egg_dairy', 1, '个', 'fridge', '2026-12-06T00:00:00.000Z', 'invalid_status', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        )
        .run(USER_A),
    ).toThrow(/CHECK/i);

    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO meal_logs (id, user_id, meal_date, meal_slot, title, used_items_json, created_at)
           VALUES ('meal_bad', ?, '2026-12-06T18:00:00.000Z', 'dinner', 'bad', '[]', '2026-12-06T18:00:00.000Z')`,
        )
        .run(USER_A),
    ).toThrow(/CHECK/i);

    expect(() =>
      sqlite.db
        .prepare(
          `INSERT INTO reminder_settings (user_id, enabled, channel, within_days, remind_hour, timezone, last_status, updated_at)
           VALUES (?, 1, 'feishu', 3, 24, 'Asia/Shanghai', 'never', '2026-12-06T00:00:00.000Z')`,
        )
        .run(USER_A),
    ).toThrow(/CHECK/i);

    // 2. Partial unique index on shopping_list_items(user_id, normalized_name) WHERE status = 'pending'
    const baseItem = {
      name: "鸡蛋",
      normalizedName: "鸡蛋",
      category: "egg_dairy",
      quantity: 12,
      unit: "个",
      status: "pending" as const,
      source: "manual" as const,
      notes: null,
      linkedDraftId: null,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z",
      purchasedAt: null,
    };
    repoA.shoppingList.create({ id: "shop_1", ...baseItem });
    // Duplicate pending for same user rejected by partial unique index
    expect(() =>
      repoA.shoppingList.create({ id: "shop_2", ...baseItem }),
    ).toThrow(/UNIQUE/i);
    // Same item for User B is allowed
    expect(() =>
      repoB.shoppingList.create({ id: "shop_b1", ...baseItem }),
    ).not.toThrow();
    // Once User A's item is purchased, User A can add a new pending item with the same name
    repoA.shoppingList.update({
      id: "shop_1",
      ...baseItem,
      status: "purchased",
      purchasedAt: "2026-12-06T09:00:00.000Z",
    });
    expect(() =>
      repoA.shoppingList.create({ id: "shop_3", ...baseItem }),
    ).not.toThrow();

    // 3. ON DELETE SET NULL clears source_draft_id / linked_draft_id cleanly without violating user_id NOT NULL
    repoA.drafts.createReceiptImage({
      id: "img_del",
      sha256: "2".repeat(64),
      sourceType: "receipt_photo",
      mimeType: "image/jpeg",
      sizeBytes: 64,
      relativePath: "2026-12/img_del.jpg",
      createdAt: "2026-12-06T08:00:00.000Z",
      purgedAt: null,
    });
    repoA.drafts.createDraft({
      id: "draft_del",
      receiptImageId: "img_del",
      receiptImageIds: ["img_del"],
      status: "confirmed",
      duplicateOfDraftId: null,
      purchasedAt: "2026-12-06T08:00:00.000Z",
      errorSummary: null,
      items: [],
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z",
      confirmedAt: "2026-12-06T08:00:00.000Z",
    });
    repoA.inventory.create({
      id: "inv_linked",
      name: "测试菜",
      category: "vegetable",
      quantity: 1,
      unit: "把",
      location: "fridge",
      purchasedAt: "2026-12-06T08:00:00.000Z",
      expiresAt: null,
      sourceDraftId: "draft_del",
      status: "active",
      notes: null,
      createdAt: "2026-12-06T08:00:00.000Z",
      updatedAt: "2026-12-06T08:00:00.000Z",
    });
    sqlite.db.prepare("DELETE FROM intake_drafts WHERE id = ?").run("draft_del");
    expect(repoA.inventory.findById("inv_linked")?.sourceDraftId).toBeNull();

    // 4. Malformed JSON in audit_events degrades gracefully instead of crashing
    sqlite.db
      .prepare(
        `INSERT INTO audit_events (id, user_id, event_type, actor, entity_type, entity_id, payload_json, created_at)
         VALUES ('aud_corrupt', ?, 'corrupt.test', 'system', NULL, NULL, '{broken-json', '2026-12-06T10:00:00.000Z')`,
      )
      .run(USER_A);
    const audits = repoA.audit.listRecent(5);
    expect(audits[0]?.id).toBe("aud_corrupt");
    expect(audits[0]?.payload).toEqual({});

    // 5. runInTransaction preserves original error even if SQLite already rolled back
    expect(() =>
      sqlite.runInTransaction(() => {
        sqlite.db.exec("ROLLBACK");
        throw new Error("original-domain-error");
      }),
    ).toThrow("original-domain-error");
    // Transaction depth stays balanced (subsequent transaction works cleanly)
    expect(sqlite.runInTransaction(() => 42)).toBe(42);
  });
});
