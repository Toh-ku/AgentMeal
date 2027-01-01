import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";
import {
  AGENT_TOOL_NAMES,
  ActiveConversationRunViewSchema,
  AdminAdjustCreditsInputSchema,
  AdminOverviewSchema,
  AdminUpdateUserInputSchema,
  AdminUserSummarySchema,
  AgentSseEventSchema,
  ApiErrorSchema,
  AuthLoginInputSchema,
  AuthRegisterInputSchema,
  AuthSendEmailCodeInputSchema,
  AuthSendEmailCodeOutputSchema,
  AuthStatusViewSchema,
  CancelConversationRunOutputSchema,
  ConfirmIntakeDraftInputSchema,
  ConfirmIntakeDraftOutputSchema,
  ContextCompactionResultSchema,
  ConversationCancelSignalSchema,
  ConversationCommandEventSchema,
  CreateReceiptJobInputSchema,
  CreateReceiptJobResponseSchema,
  CreateShoppingListItemInputSchema,
  CreditAccountSchema,
  CreditAccountViewSchema,
  CreditLedgerEntrySchema,
  DecidePendingActionInputSchema,
  DraftCorrectionDiffSchema,
  DraftCorrectionFieldCountsSchema,
  IntakeDraftItemSchema,
  IntakeDraftSchema,
  InventoryItemSchema,
  LlmUsageLedgerSchema,
  OperatorTraceSchema,
  OperatorTraceStatusSchema,
  OutboxEventSchema,
  ReceiptImageSchema,
  ReceiptJobPayloadSchema,
  ReceiptJobProgressEventSchema,
  ReceiptJobSchema,
  ReceiptJobStatusSchema,
  ReceiptPipelineStageSchema,
  ReceiptPipelineSummarySchema,
  ReceiptUploadPresignRequestSchema,
  ReceiptUploadPresignResponseSchema,
  ReminderSettingsViewSchema,
  SequencedConversationEventSchema,
  ShoppingListItemSchema,
  ShoppingListProposeAddInputSchema,
  TestReminderOutputSchema,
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

  it("removes legacy BYOK provider and daily count quota schemas from public exports", () => {
    const exportedKeys = Object.keys(protocol);
    for (const legacyKey of [
      "ProviderKindSchema",
      "UpdateProviderSettingsInputSchema",
      "QuotaSourceSchema",
      "QuotaStatusViewSchema",
      "UserModelStatusViewSchema",
      "ProviderSettingsViewSchema",
      "CreateIntakeDraftFromImageMetaSchema",
      "InviteCodeSchema",
      "CreateInviteInputSchema",
      "AuthBootstrapAdminInputSchema",
    ]) {
      expect(exportedKeys).not.toContain(legacyKey);
    }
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

  it("validates multi-user self-service auth, credit ledger, and admin schemas", () => {
    const status = AuthStatusViewSchema.parse({
      authenticated: true,
      registrationEnabled: true,
      emailVerificationRequired: true,
      user: {
        id: "usr_0123456789abcdef",
        username: "kitchen_admin",
        email: "admin@example.com",
        emailVerifiedAt: "2027-01-01T00:00:00.000Z",
        role: "admin",
        status: "active",
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z",
      },
    });
    expect(status.user?.role).toBe("admin");
    expect(status.user?.email).toBe("admin@example.com");
    expect(status.registrationEnabled).toBe(true);
    expect(status.emailVerificationRequired).toBe(true);

    const sendCodeInput = AuthSendEmailCodeInputSchema.parse({
      email: "  Alice@Example.COM ",
    });
    expect(sendCodeInput.email).toBe("alice@example.com");
    expect(
      AuthSendEmailCodeInputSchema.safeParse({ email: "not-an-email" }).success,
    ).toBe(false);

    const sendCodeOut = AuthSendEmailCodeOutputSchema.parse({
      sent: true,
      expiresInSeconds: 600,
      cooldownSeconds: 60,
    });
    expect(sendCodeOut.sent).toBe(true);

    const register = AuthRegisterInputSchema.parse({
      username: "alice_01",
      password: "AlicePassword123!",
      email: "Alice@Example.com",
      verificationCode: "123456",
    });
    expect(register.username).toBe("alice_01");
    expect(register.email).toBe("alice@example.com");
    expect(register.verificationCode).toBe("123456");
    expect(
      AuthRegisterInputSchema.safeParse({
        username: "alice_01",
        password: "AlicePassword123!",
        email: "alice@example.com",
        verificationCode: "12ab56",
      }).success,
    ).toBe(false);
    expect(
      AuthRegisterInputSchema.safeParse({
        username: "a",
        password: "123",
      }).success,
    ).toBe(false);

    const loginByUsername = AuthLoginInputSchema.parse({
      username: "alice_01",
      password: "AlicePassword123!",
    });
    expect(loginByUsername.username).toBe("alice_01");

    const loginByEmail = AuthLoginInputSchema.parse({
      username: "alice@example.com",
      password: "AlicePassword123!",
    });
    expect(loginByEmail.username).toBe("alice@example.com");

    const account = CreditAccountSchema.parse({
      userId: "usr_0123456789abcdef",
      balanceCredits: 10_000,
      frozenCredits: 50,
      totalGrantedCredits: 10_000,
      totalConsumedCredits: 0,
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(account.balanceCredits - account.frozenCredits).toBe(9_950);

    const ledgerEntry = CreditLedgerEntrySchema.parse({
      id: "cled_1",
      userId: "usr_0123456789abcdef",
      type: "freeze",
      amountCredits: -50,
      balanceAfter: 10_000,
      frozenAfter: 50,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "对话预冻结额度",
      createdByUserId: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });
    expect(ledgerEntry.type).toBe("freeze");

    const creditView = CreditAccountViewSchema.parse({
      account,
      recentLedger: [ledgerEntry],
    });
    expect(creditView.recentLedger).toHaveLength(1);

    const creditAdjust = AdminAdjustCreditsInputSchema.parse({
      deltaCredits: 5_000,
      reason: "管理员充值额度",
    });
    expect(creditAdjust.deltaCredits).toBe(5_000);
    expect(
      AdminAdjustCreditsInputSchema.safeParse({
        deltaCredits: 0,
        reason: "无效调整",
      }).success,
    ).toBe(false);

    const adminPatch = AdminUpdateUserInputSchema.parse({
      status: "disabled",
    });
    expect(adminPatch.status).toBe("disabled");

    const userSummary = AdminUserSummarySchema.parse({
      id: "usr_0123456789abcdef",
      username: "alice_01",
      role: "user",
      status: "active",
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z",
      storageBytes: 4096,
      balanceCredits: 9_850,
      frozenCredits: 100,
    });
    expect(userSummary.storageBytes).toBe(4096);
    expect(userSummary.balanceCredits).toBe(9_850);

    const overview = AdminOverviewSchema.parse({
      totalUsers: 2,
      activeUsers: 2,
      totalStorageBytes: 8192,
      totalCreditsConsumed: 150,
      llmGatewayConfigured: true,
    });
    expect(overview.llmGatewayConfigured).toBe(true);

    const usageLedger = LlmUsageLedgerSchema.parse({
      id: "usage_1",
      requestId: "req_1",
      correlationId: "run_1",
      traceId: "trace_1",
      userId: "usr_0123456789abcdef",
      operation: "chat",
      provider: "deepseek",
      model: "deepseek-chat",
      fallbackUsed: false,
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 600,
      ttftMs: 420,
      durationMs: 1850,
      costUsd: 0.0012,
      creditsCharged: 120,
      status: "ok",
      errorCode: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });
    expect(usageLedger.correlationId).toBe("run_1");

    for (const code of [
      "INSUFFICIENT_CREDITS",
      "IDEMPOTENCY_CONFLICT",
      "CONVERSATION_BUSY",
      "MODEL_TIMEOUT",
      "SSRF_BLOCKED",
      "WEBHOOK_DELIVERY_FAILED",
      "EMAIL_VERIFICATION_INVALID",
      "EMAIL_DELIVERY_FAILED",
      "SERVICE_UNAVAILABLE",
    ] as const) {
      const err = ApiErrorSchema.parse({
        error: { code, message: "test", retryable: true },
      });
      expect(err.error.code).toBe(code);
    }
  });

  it("validates presigned receipt upload, async receipt jobs, and distributed event envelopes", () => {
    const receiptImg = ReceiptImageSchema.parse({
      id: "img_1",
      sha256: "a".repeat(64),
      sourceType: "receipt_photo",
      mimeType: "image/jpeg",
      sizeBytes: 2048,
      objectKey: "receipts/usr_0123456789abcdef/2026-12/img_1.jpg",
      createdAt: "2026-12-25T00:00:00.000Z",
      purgedAt: null,
    });
    expect(receiptImg.objectKey).toContain("receipts/");
    expect("relativePath" in receiptImg).toBe(false);

    const presignReq = ReceiptUploadPresignRequestSchema.parse({
      files: [
        {
          filename: "receipt.jpg",
          contentType: "image/jpeg",
          sizeBytes: 1024,
        },
      ],
    });
    expect(presignReq.sourceType).toBe("receipt_photo");

    const presignResp = ReceiptUploadPresignResponseSchema.parse({
      targets: [
        {
          objectKey: receiptImg.objectKey,
          uploadUrl: "http://localhost:8080/s3/agentmeal-receipts/receipts/...",
          method: "PUT",
          headers: { "Content-Type": "image/jpeg" },
          expiresAt: "2026-12-25T00:15:00.000Z",
        },
      ],
    });
    expect(presignResp.targets[0]?.method).toBe("PUT");

    const jobInput = CreateReceiptJobInputSchema.parse({
      objectKeys: [receiptImg.objectKey],
      sourceType: "app_order_screenshot",
    });
    expect(jobInput.objectKeys).toHaveLength(1);

    expect(ReceiptJobStatusSchema.parse("processing")).toBe("processing");

    const job = ReceiptJobSchema.parse({
      id: "rjob_1",
      userId: "usr_0123456789abcdef",
      sourceType: "receipt_photo",
      objectKeys: [receiptImg.objectKey],
      status: "processing",
      draftId: null,
      currentStage: "extract",
      currentOperator: "VlmExtractAndRepairOp",
      errorCode: null,
      errorMessage: null,
      creditReservationId: "res_1",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:05.000Z",
      completedAt: null,
    });
    const jobResp = CreateReceiptJobResponseSchema.parse({
      jobId: job.id,
      status: job.status,
      job,
    });
    expect(jobResp.jobId).toBe("rjob_1");

    const progressEvent = ReceiptJobProgressEventSchema.parse({
      type: "operator_progress",
      jobId: job.id,
      stage: "post_process",
      operator: "NonFoodFilterOp",
      status: "ok",
    });
    expect(progressEvent.type).toBe("operator_progress");

    const outbox = OutboxEventSchema.parse({
      id: "out_1",
      aggregateType: "Conversation",
      aggregateId: "conv_1",
      eventType: "context.compaction_requested",
      userId: "usr_0123456789abcdef",
      payload: { conversationId: "conv_1" },
      createdAt: "2026-12-25T00:00:00.000Z",
      publishedAt: null,
      retryCount: 0,
      nextRetryAt: null,
      lastError: null,
    });
    expect(outbox.retryCount).toBe(0);

    const cmd = ConversationCommandEventSchema.parse({
      commandId: "cmd_1",
      runId: "run_1",
      traceId: "trace_1",
      requestId: "req_1",
      userId: "usr_0123456789abcdef",
      conversationId: "conv_1",
      content: "今晚吃什么",
      creditReservationId: "res_chat_1",
      createdAt: "2026-12-25T00:00:00.000Z",
    });
    expect(cmd.runId).toBe("run_1");

    const seqEvent = SequencedConversationEventSchema.parse({
      runId: "run_1",
      traceId: "trace_1",
      userId: "usr_0123456789abcdef",
      conversationId: "conv_1",
      seq: 1,
      event: { type: "text_delta", delta: "推荐番茄炒蛋" },
      timestamp: "2026-12-25T00:00:01.000Z",
    });
    expect(seqEvent.seq).toBe(1);

    const jobPayload = ReceiptJobPayloadSchema.parse({
      jobId: job.id,
      traceId: "trace_1",
      requestId: "req_2",
      userId: "usr_0123456789abcdef",
      sourceType: "receipt_photo",
      objectKeys: [receiptImg.objectKey],
      creditReservationId: "res_vision_1",
      createdAt: "2026-12-25T00:00:00.000Z",
    });
    expect(jobPayload.jobId).toBe("rjob_1");

    const cancelSignal = ConversationCancelSignalSchema.parse({
      runId: "run_1",
      userId: "usr_0123456789abcdef",
      conversationId: "conv_1",
      requestedAt: "2026-12-25T00:00:02.000Z",
    });
    expect(cancelSignal.conversationId).toBe("conv_1");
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

  it("enforces bounded integer limits on AdminAdjustCreditsInputSchema", () => {
    for (const validDelta of [-100_000_000, -1, 1, 100_000_000]) {
      const parsed = AdminAdjustCreditsInputSchema.safeParse({
        deltaCredits: validDelta,
        reason: "合理边界调整",
      });
      expect(parsed.success, `expected valid delta ${validDelta}`).toBe(true);
    }

    for (const invalidDelta of [0, 100_000_001, -100_000_001, 1e20]) {
      const parsed = AdminAdjustCreditsInputSchema.safeParse({
        deltaCredits: invalidDelta,
        reason: "越界或无效调整",
      });
      expect(parsed.success, `expected invalid delta ${invalidDelta}`).toBe(false);
    }
  });
});
