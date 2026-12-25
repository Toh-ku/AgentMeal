import { describe, expect, it } from "vitest";
import {
  AGENT_TOOL_NAMES,
  ActiveConversationRunViewSchema,
  AdminOverviewSchema,
  AdminUpdateUserInputSchema,
  AdminUserSummarySchema,
  AgentSseEventSchema,
  ApiErrorSchema,
  AuthBootstrapAdminInputSchema,
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  AuthStatusViewSchema,
  CancelConversationRunOutputSchema,
  ConfirmIntakeDraftInputSchema,
  ConfirmIntakeDraftOutputSchema,
  ContextCompactionResultSchema,
  CreateInviteInputSchema,
  CreateShoppingListItemInputSchema,
  DecidePendingActionInputSchema,
  DraftCorrectionDiffSchema,
  DraftCorrectionFieldCountsSchema,
  IntakeDraftItemSchema,
  IntakeDraftSchema,
  InventoryItemSchema,
  OperatorTraceSchema,
  OperatorTraceStatusSchema,
  ProviderSettingsViewSchema,
  QuotaStatusViewSchema,
  ReceiptPipelineStageSchema,
  ReceiptPipelineSummarySchema,
  ReminderSettingsViewSchema,
  ShoppingListItemSchema,
  ShoppingListProposeAddInputSchema,
  TestReminderOutputSchema,
  UpdateProviderSettingsInputSchema,
  UpdateReminderSettingsInputSchema,
  VlmExtractedItemSchema,
  VlmReceiptExtractionSchema,
} from "../src/index.js";

describe("@agent-meal/protocol schemas", () => {
  it("validates a valid InventoryItem batch record", () => {
    const parsed = InventoryItemSchema.parse({
      id: "inv_1",
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: 12,
      unit: "个",
      location: "fridge",
      purchasedAt: "2026-12-06T00:00:00.000Z",
      expiresAt: "2026-12-20T00:00:00.000Z",
      sourceDraftId: "draft_1",
      status: "active",
      notes: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    });
    expect(parsed.quantity).toBe(12);
    expect(parsed.sourceDraftId).toBe("draft_1");
  });

  it("rejects negative inventory quantities", () => {
    const result = InventoryItemSchema.safeParse({
      id: "inv_1",
      name: "鸡蛋",
      category: "egg_dairy",
      quantity: -1,
      unit: "个",
      location: "fridge",
      purchasedAt: "2026-12-06T00:00:00.000Z",
      expiresAt: null,
      sourceDraftId: null,
      status: "active",
      notes: null,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });

  it("validates DeepSeek independent chatModel and visionModel settings", () => {
    const input = UpdateProviderSettingsInputSchema.parse({
      provider: "deepseek",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKey: "sk-test-1234567890",
    });
    expect(input.provider).toBe("deepseek");
    expect(input.chatModel).toBe("deepseek-chat");
    expect(input.visionModel).toBe("deepseek-flash");

    const view = ProviderSettingsViewSchema.parse({
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      chatModel: "deepseek-chat",
      visionModel: "deepseek-flash",
      apiKeyConfigured: true,
      apiKeyMasked: "sk-***7890",
      visionProvider: null,
      visionBaseUrl: null,
      visionApiKeyConfigured: false,
      visionApiKeyMasked: null,
      updatedAt: "2026-12-06T00:00:00.000Z",
    });
    expect("apiKey" in view).toBe(false);
  });

  it("validates VLM extraction payload and draft confirmation payload", () => {
    const extracted = VlmReceiptExtractionSchema.parse({
      purchasedAt: "2026-12-06",
      items: [
        {
          rawText: "有机土鸡蛋 12枚装",
          name: "鸡蛋",
          category: "egg_dairy",
          quantity: 12,
          unit: "个",
          location: "fridge",
          estimatedShelfLifeDays: 14,
          confidence: 0.94,
          isFood: true,
        },
      ],
    });
    expect(extracted.items).toHaveLength(1);

    const confirm = ConfirmIntakeDraftInputSchema.parse({
      items: [
        {
          id: "item_1",
          name: "鸡蛋",
          category: "egg_dairy",
          quantity: 12,
          unit: "个",
          location: "fridge",
          expiresAt: "2026-12-20T00:00:00.000Z",
          selected: true,
        },
      ],
    });
    expect(confirm.items[0]?.selected).toBe(true);
  });

  it("exposes all 13 canonical agent tool names matching ^[a-zA-Z0-9_-]+$ and unified error schema", () => {
    expect(AGENT_TOOL_NAMES).toHaveLength(13);
    for (const name of AGENT_TOOL_NAMES) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
    }
    const err = ApiErrorSchema.parse({
      error: {
        code: "VLM_EXTRACTION_FAILED",
        message: "解析失败",
        retryable: true,
      },
    });
    expect(err.error.retryable).toBe(true);
  });

  it("validates AgentSseEvent, PendingAction decision, and ContextCompaction schemas", () => {
    const sse = AgentSseEventSchema.parse({
      type: "tool_start",
      toolCallId: "tc_1",
      toolName: "inventory_search",
    });
    expect(sse.type).toBe("tool_start");

    const cancelledEvent = AgentSseEventSchema.parse({
      type: "cancelled",
      conversationId: "conv_1",
      assistantMessageId: null,
      content: "",
      pendingActions: [],
      workingContext: {
        conversationId: "conv_1",
        mealSlot: "dinner",
        servings: 2,
        maxPrepMinutes: 20,
        cravings: [],
        exclusions: [],
        prioritizeIngredients: [],
        candidates: [],
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    });
    expect(cancelledEvent.type).toBe("cancelled");

    const activeRun = ActiveConversationRunViewSchema.parse({
      runId: "run_1",
      conversationId: "conv_1",
      status: "running",
      seq: 3,
      text: "推荐番茄炒蛋",
      toolTraces: [
        {
          toolCallId: "tc_1",
          toolName: "inventory_search",
          status: "done",
        },
      ],
      pendingActions: [],
      workingContext: null,
      startedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(activeRun.seq).toBe(3);

    const cancelOut = CancelConversationRunOutputSchema.parse({
      cancelled: true,
      conversationId: "conv_1",
    });
    expect(cancelOut.cancelled).toBe(true);

    const decision = DecidePendingActionInputSchema.parse({
      decision: "approve",
    });
    expect(decision.decision).toBe("approve");

    const compaction = ContextCompactionResultSchema.parse({
      confirmedDecisions: ["晚餐准备做番茄滑蛋"],
      rejectedOptions: ["宫保鸡丁（含花生）"],
      mentionedFacts: ["家里只有空气炸锅和炒锅"],
      openQuestions: [],
    });
    expect(compaction.confirmedDecisions).toHaveLength(1);
  });

  it("validates multi-user auth, invite, quota, and admin schemas", () => {
    const status = AuthStatusViewSchema.parse({
      authenticated: true,
      bootstrapRequired: false,
      user: {
        id: "usr_0123456789abcdef",
        username: "kitchen_admin",
        role: "admin",
        status: "active",
        dailyChatQuota: 30,
        dailyVisionQuota: 10,
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
      },
    });
    expect(status.user?.role).toBe("admin");

    const bootstrap = AuthBootstrapAdminInputSchema.parse({
      username: "admin_01",
      password: "StrongPassword123!",
    });
    expect(bootstrap.username).toBe("admin_01");

    const register = AuthRegisterInputSchema.parse({
      username: "alice_01",
      password: "AlicePassword123!",
      inviteCode: "INV-ABCDEF12",
    });
    expect(register.inviteCode).toBe("INV-ABCDEF12");
    expect(
      AuthRegisterInputSchema.safeParse({
        username: "a",
        password: "123",
        inviteCode: "x",
      }).success,
    ).toBe(false);

    const login = AuthLoginInputSchema.parse({
      username: "alice_01",
      password: "AlicePassword123!",
    });
    expect(login.username).toBe("alice_01");

    const invite = CreateInviteInputSchema.parse({
      maxUses: 5,
      expiresInDays: 7,
      note: "家人群邀请",
    });
    expect(invite.maxUses).toBe(5);

    const quota = QuotaStatusViewSchema.parse({
      source: "shared_quota",
      dailyChatLimit: 30,
      dailyChatUsed: 2,
      dailyVisionLimit: 10,
      dailyVisionUsed: 1,
      resetDate: "2026-12-06",
      timezone: "Asia/Shanghai",
    });
    expect(quota.source).toBe("shared_quota");
    expect(quota.timezone).toBe("Asia/Shanghai");

    const adminPatch = AdminUpdateUserInputSchema.parse({
      status: "disabled",
      dailyChatQuota: 50,
    });
    expect(adminPatch.status).toBe("disabled");

    const userSummary = AdminUserSummarySchema.parse({
      id: "usr_0123456789abcdef",
      username: "alice_01",
      role: "user",
      status: "active",
      dailyChatQuota: 30,
      dailyVisionQuota: 10,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
      storageBytes: 4096,
      todayChatUsed: 2,
      todayVisionUsed: 1,
    });
    expect(userSummary.storageBytes).toBe(4096);

    const overview = AdminOverviewSchema.parse({
      totalUsers: 2,
      activeUsers: 2,
      activeInvites: 1,
      totalStorageBytes: 8192,
      todaySharedChatUsed: 4,
      todaySharedVisionUsed: 1,
      sharedProviderConfigured: true,
    });
    expect(overview.sharedProviderConfigured).toBe(true);

    const rateErr = ApiErrorSchema.parse({
      error: {
        code: "QUOTA_EXCEEDED",
        message: "今日共享配额已用完",
        retryable: false,
      },
    });
    expect(rateErr.error.code).toBe("QUOTA_EXCEEDED");

    for (const code of [
      "CONVERSATION_BUSY",
      "MODEL_TIMEOUT",
      "SSRF_BLOCKED",
      "WEBHOOK_DELIVERY_FAILED",
      "SERVICE_UNAVAILABLE",
    ] as const) {
      const err = ApiErrorSchema.parse({
        error: { code, message: "test", retryable: true },
      });
      expect(err.error.code).toBe(code);
    }
  });

  it("validates shopping list and expiring webhook reminder schemas", () => {
    const shoppingInput = CreateShoppingListItemInputSchema.parse({
      name: "西红柿",
      quantity: 500,
      unit: "g",
    });
    expect(shoppingInput.source).toBe("manual");

    const shoppingItem = ShoppingListItemSchema.parse({
      id: "shop_1",
      name: "西红柿",
      normalizedName: "番茄",
      category: "vegetable",
      quantity: 500,
      unit: "g",
      status: "pending",
      source: "agent_proposal",
      notes: "做番茄滑蛋用",
      linkedDraftId: null,
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
      purchasedAt: null,
    });
    expect(shoppingItem.status).toBe("pending");

    const proposal = ShoppingListProposeAddInputSchema.parse({
      items: [{ name: "鲜牛奶", quantity: 1, unit: "盒" }],
      reason: "牛奶已用完",
    });
    expect(proposal.items).toHaveLength(1);

    const reminderUpdate = UpdateReminderSettingsInputSchema.parse({
      enabled: true,
      channel: "feishu",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-token",
      signingSecret: "feishu-sign-secret-abc",
    });
    expect(reminderUpdate.channel).toBe("feishu");
    expect(reminderUpdate.signingSecret).toBe("feishu-sign-secret-abc");

    const reminderView = ReminderSettingsViewSchema.parse({
      enabled: true,
      channel: "feishu",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      webhookUrlConfigured: true,
      webhookUrlMasked: "https://open.feishu.cn/…",
      authSecretConfigured: false,
      signingSecretConfigured: true,
      lastSentLocalDate: null,
      lastAttemptAt: null,
      lastStatus: "never",
      lastError: null,
      updatedAt: "2026-12-11T00:00:00.000Z",
    });
    expect("webhookUrl" in reminderView).toBe(false);
    expect("signingSecret" in reminderView).toBe(false);

    const testOut = TestReminderOutputSchema.parse({
      delivered: true,
      channel: "feishu",
      expiringCount: 2,
      message: "测试提醒已发送",
      settings: reminderView,
    });
    expect(testOut.delivered).toBe(true);
  });

  it("validates receipt pipeline observability and correction diff schemas with defaults", () => {
    for (const stage of ["pre_process", "extract", "post_process"] as const) {
      expect(ReceiptPipelineStageSchema.parse(stage)).toBe(stage);
    }
    expect(ReceiptPipelineStageSchema.safeParse("unknown").success).toBe(false);

    for (const status of ["ok", "skipped", "degraded", "failed"] as const) {
      expect(OperatorTraceStatusSchema.parse(status)).toBe(status);
    }
    expect(OperatorTraceStatusSchema.safeParse("pending").success).toBe(false);

    const minimalTrace = OperatorTraceSchema.parse({
      name: "NonFoodFilterOp",
      stage: "post_process",
      version: "1.0.0",
      durationMs: 1.25,
      inputCount: 5,
      outputCount: 4,
      status: "ok",
    });
    expect(minimalTrace.filteredCount).toBe(0);
    expect(minimalTrace.mergedCount).toBe(0);
    expect(minimalTrace.modifiedCount).toBe(0);
    expect(minimalTrace.note).toBeUndefined();

    const fullTrace = OperatorTraceSchema.parse({
      name: "CrossImageOverlapDedupOp",
      stage: "post_process",
      version: "1.0.0",
      durationMs: 2.5,
      inputCount: 6,
      outputCount: 5,
      filteredCount: 0,
      mergedCount: 1,
      modifiedCount: 1,
      status: "degraded",
      note: "合并 1 条跨图重叠条目",
    });
    expect(fullTrace.mergedCount).toBe(1);
    expect(fullTrace.note).toBe("合并 1 条跨图重叠条目");

    expect(
      OperatorTraceSchema.safeParse({
        name: "BadOp",
        stage: "post_process",
        version: "1.0.0",
        durationMs: -1,
        inputCount: 1,
        outputCount: 1,
        status: "ok",
      }).success,
    ).toBe(false);

    expect(
      OperatorTraceSchema.safeParse({
        name: "LongNoteOp",
        stage: "extract",
        version: "1.0.0",
        durationMs: 10,
        inputCount: 1,
        outputCount: 1,
        status: "ok",
        note: "a".repeat(301),
      }).success,
    ).toBe(false);

    const summary = ReceiptPipelineSummarySchema.parse({
      pipelineVersion: "1.0.0",
      totalDurationMs: 142.8,
      cacheHit: false,
      reusedFromDraftId: null,
      inputImageCount: 2,
      dedupedImageCount: 1,
      droppedItemCount: 1,
      operators: [minimalTrace, fullTrace],
    });
    expect(summary.operators).toHaveLength(2);
    expect(summary.reusedFromDraftId).toBeNull();

    const cachedSummary = ReceiptPipelineSummarySchema.parse({
      pipelineVersion: "1.0.0",
      totalDurationMs: 3.1,
      cacheHit: true,
      reusedFromDraftId: "draft_prev_1",
      inputImageCount: 1,
      dedupedImageCount: 1,
      droppedItemCount: 0,
      operators: [],
    });
    expect(cachedSummary.cacheHit).toBe(true);
    expect(cachedSummary.reusedFromDraftId).toBe("draft_prev_1");

    const fieldCounts = DraftCorrectionFieldCountsSchema.parse({
      name: 1,
      category: 0,
      quantity: 2,
      unit: 1,
      location: 0,
      expiresAt: 1,
    });
    expect(fieldCounts.quantity).toBe(2);

    const diff = DraftCorrectionDiffSchema.parse({
      totalItems: 5,
      modifiedItems: 2,
      editRate: 0.4,
      unselectedCount: 1,
      reselectedCount: 0,
      addedItemCount: 0,
      fieldEdits: fieldCounts,
    });
    expect(diff.editRate).toBe(0.4);

    expect(
      DraftCorrectionDiffSchema.safeParse({
        totalItems: 5,
        modifiedItems: 2,
        editRate: 1.5,
        unselectedCount: 0,
        reselectedCount: 0,
        addedItemCount: 0,
        fieldEdits: fieldCounts,
      }).success,
    ).toBe(false);
  });

  it("keeps IntakeDraftItemSchema, IntakeDraftSchema, and draft APIs backward-compatible", () => {
    const legacyItem = IntakeDraftItemSchema.parse({
      id: "item_legacy_1",
      rawText: "有机西红柿 500g",
      name: "西红柿",
      quantity: 500,
      unit: "g",
      location: "fridge",
      expiresAt: null,
      confidence: 0.9,
      selected: true,
    });
    expect(legacyItem.category).toBe("other");
    expect(legacyItem.isFood).toBe(true);
    expect(legacyItem.canonicalName).toBeUndefined();
    expect(legacyItem.allergenWarnings).toBeUndefined();
    expect(legacyItem.operatorNotes).toBeUndefined();

    const enrichedItem = IntakeDraftItemSchema.parse({
      id: "item_enriched_1",
      rawText: "【特惠】香脆花生米 250g",
      name: "花生米",
      category: "snack",
      quantity: 250,
      unit: "g",
      location: "pantry",
      expiresAt: "2027-06-01T00:00:00.000Z",
      confidence: 0.92,
      selected: true,
      isFood: true,
      canonicalName: "花生",
      allergenWarnings: ["花生"],
      operatorNotes: ["allergen_flagged"],
    });
    expect(enrichedItem.canonicalName).toBe("花生");
    expect(enrichedItem.allergenWarnings).toEqual(["花生"]);
    expect(enrichedItem.operatorNotes).toEqual(["allergen_flagged"]);

    const nullCanonicalItem = IntakeDraftItemSchema.parse({
      id: "item_null_canonical",
      rawText: "购物袋",
      name: "购物袋",
      quantity: 1,
      unit: "个",
      location: "pantry",
      expiresAt: null,
      confidence: 0.99,
      selected: false,
      isFood: false,
      canonicalName: null,
    });
    expect(nullCanonicalItem.canonicalName).toBeNull();

    const legacyDraft = IntakeDraftSchema.parse({
      id: "draft_legacy_1",
      receiptImageId: "img_1",
      status: "pending_review",
      duplicateOfDraftId: null,
      purchasedAt: "2026-12-25T00:00:00.000Z",
      errorSummary: null,
      items: [legacyItem],
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
      confirmedAt: null,
    });
    expect(legacyDraft.cacheHit).toBeUndefined();
    expect(legacyDraft.pipelineSummary).toBeUndefined();

    const enrichedDraft = IntakeDraftSchema.parse({
      id: "draft_enriched_1",
      receiptImageId: "img_1",
      receiptImageIds: ["img_1"],
      status: "pending_review",
      duplicateOfDraftId: null,
      purchasedAt: "2026-12-25T00:00:00.000Z",
      errorSummary: null,
      items: [enrichedItem],
      cacheHit: true,
      pipelineSummary: {
        pipelineVersion: "1.0.0",
        totalDurationMs: 12,
        cacheHit: true,
        reusedFromDraftId: "draft_legacy_1",
        inputImageCount: 1,
        dedupedImageCount: 1,
        droppedItemCount: 0,
        operators: [
          {
            name: "ReceiptCacheLookupOp",
            stage: "pre_process",
            version: "1.0.0",
            durationMs: 1.5,
            inputCount: 1,
            outputCount: 1,
            status: "ok",
          },
        ],
      },
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
      confirmedAt: null,
    });
    expect(enrichedDraft.cacheHit).toBe(true);
    expect(enrichedDraft.pipelineSummary?.operators[0]?.filteredCount).toBe(0);

    const nullSummaryDraft = IntakeDraftSchema.parse({
      ...legacyDraft,
      pipelineSummary: null,
    });
    expect(nullSummaryDraft.pipelineSummary).toBeNull();

    const vlmItem = VlmExtractedItemSchema.parse({
      rawText: "鲜牛奶 950ml",
      name: "鲜牛奶",
    });
    expect(vlmItem.quantity).toBe(1);
    expect(vlmItem.unit).toBe("份");

    const confirmOut = ConfirmIntakeDraftOutputSchema.parse({
      draft: enrichedDraft,
      createdItems: [],
      alreadyConfirmed: false,
    });
    expect(confirmOut.draft.cacheHit).toBe(true);
  });
});
