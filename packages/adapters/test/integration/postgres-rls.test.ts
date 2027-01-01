import crypto from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "@agent-meal/core";
import {
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgOutboxRepository,
  PgReceiptJobRepository,
  PgTransactionManager,
  SecretEnvelopeCipher,
  createPgPools,
  createPgTenantRepositories,
  runPgMigrations,
  type PgPools,
} from "../../src/index.js";

const execFileAsync = promisify(execFile);
const TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const NEW_MASTER_KEY = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const USER_A = "usr_aaaa111122223333";
const USER_B = "usr_bbbb111122223333";

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

describe("PostgreSQL dual-role RLS, transactions, outbox & credits integration", () => {
  let pools: PgPools;
  let txManager: PgTransactionManager;
  let control: PgControlRepository;
  let outbox: PgOutboxRepository;
  let credits: PgCreditRepository;
  let llmUsage: PgLlmUsageLedgerRepository;
  let cipher: SecretEnvelopeCipher;

  beforeAll(async () => {
    pools = createPgPools();
    txManager = new PgTransactionManager(pools);
    control = new PgControlRepository(txManager);
    outbox = new PgOutboxRepository(txManager, { claimLeaseMs: 5_000 });
    credits = new PgCreditRepository(txManager);
    llmUsage = new PgLlmUsageLedgerRepository(txManager);
    cipher = new SecretEnvelopeCipher({ masterKey: TEST_MASTER_KEY });

    await pools.ping();
    const first = await runPgMigrations(pools.systemPool);
    expect(first.applied.length + first.skipped.length).toBeGreaterThanOrEqual(4);

    const second = await runPgMigrations(pools.systemPool);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      "0001_init",
      "0002_rls_policies",
      "0003_drop_conversation_archive",
      "0004_user_email_verification",
    ]);
  });

  afterAll(async () => {
    await pools.systemPool.query("DELETE FROM users WHERE id IN ($1, $2)", [
      USER_A,
      USER_B,
    ]);
    await pools.systemPool.query(
      "DELETE FROM outbox_events WHERE user_id IN ($1, $2) OR aggregate_id LIKE 'test_outbox_%'",
      [USER_A, USER_B],
    );
    await pools.close();
  });

  beforeEach(async () => {
    await pools.systemPool.query("DELETE FROM users WHERE id IN ($1, $2)", [
      USER_A,
      USER_B,
    ]);
    await pools.systemPool.query(
      "DELETE FROM outbox_events WHERE user_id IN ($1, $2) OR aggregate_id LIKE 'test_outbox_%'",
      [USER_A, USER_B],
    );

    const now = "2026-12-25T08:00:00.000Z";
    await control.createUser({
      id: USER_A,
      username: "rls_tenant_a",
      email: null,
      emailVerifiedAt: null,
      passwordHash: "scrypt$00$00",
      role: "user",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await control.createUser({
      id: USER_B,
      username: "rls_tenant_b",
      email: null,
      emailVerifiedAt: null,
      passwordHash: "scrypt$00$00",
      role: "user",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });

  it("supports full CRUD across tenant & system repositories", async () => {
    const reposA = createPgTenantRepositories(txManager, USER_A, { cipher });
    const now = "2026-12-25T08:10:00.000Z";

    const inv = await reposA.inventory.create({
      id: uid("inv"),
      name: "鲜鸡蛋",
      category: "egg_dairy",
      quantity: 12,
      unit: "个",
      location: "fridge",
      purchasedAt: now,
      expiresAt: "2026-12-30T00:00:00.000Z",
      sourceDraftId: null,
      status: "active",
      notes: "散养土鸡蛋",
      createdAt: now,
      updatedAt: now,
    });
    expect((await reposA.inventory.findById(inv.id))?.name).toBe("鲜鸡蛋");
    expect(
      (await reposA.inventory.list({ query: "鸡蛋" })).map((i) => i.id),
    ).toContain(inv.id);

    const expiring = await reposA.inventory.listExpiring({
      maxExpiresAtIso: "2026-12-31T23:59:59.000Z",
      includeExpired: true,
      limit: 10,
    });
    expect(expiring.map((i) => i.id)).toContain(inv.id);

    const sha = "a".repeat(64);
    const img = await reposA.drafts.createReceiptImage({
      id: uid("img"),
      sha256: sha,
      sourceType: "receipt_photo",
      mimeType: "image/jpeg",
      sizeBytes: 2048,
      objectKey: `receipts/${USER_A}/2026-12/sample.jpg`,
      createdAt: now,
      purgedAt: null,
    });

    const draft = await reposA.drafts.createDraft({
      id: uid("draft"),
      receiptImageId: img.id,
      receiptImageIds: [img.id],
      status: "pending_review",
      duplicateOfDraftId: null,
      purchasedAt: now,
      errorSummary: null,
      items: [
        {
          id: uid("ditem"),
          rawText: "鲜鸡蛋 12个",
          name: "鸡蛋",
          canonicalName: "鸡蛋",
          category: "egg_dairy",
          quantity: 12,
          unit: "个",
          location: "fridge",
          expiresAt: "2026-12-30T00:00:00.000Z",
          confidence: 0.95,
          selected: true,
          isFood: true,
          allergenWarnings: [],
          operatorNotes: ["canonicalized"],
        },
      ],
      cacheHit: false,
      pipelineSummary: null,
      createdAt: now,
      updatedAt: now,
      confirmedAt: null,
    });

    const reused = await reposA.drafts.findReusableDraftByImageHashes([sha]);
    expect(reused?.id).toBe(draft.id);

    const job = await reposA.receiptJobs.create({
      id: uid("rjob"),
      userId: USER_A,
      sourceType: "receipt_photo",
      objectKeys: [img.objectKey],
      status: "queued",
      draftId: null,
      currentStage: null,
      currentOperator: null,
      errorCode: null,
      errorMessage: null,
      creditReservationId: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    });
    const sysJobs = new PgReceiptJobRepository(txManager);
    const claimed = await sysJobs.claimForProcessing(job.id, now);
    expect(claimed?.status).toBe("processing");
    expect(await sysJobs.claimForProcessing(job.id, now)).toBeNull();
    const succeeded = await sysJobs.markSucceeded(job.id, draft.id, now);
    expect(succeeded?.status).toBe("succeeded");
    expect(succeeded?.draftId).toBe(draft.id);

    await reposA.profile.save({
      id: "default",
      allergens: ["花生"],
      dislikes: ["香菜"],
      tastes: ["清淡"],
      defaultServings: 2,
      appliances: ["炒锅"],
      pantryStaples: [{ name: "盐", available: true }],
      defaultMaxPrepMinutes: 30,
      onboardingCompletedAt: now,
      updatedAt: now,
    });
    expect((await reposA.profile.get())?.allergens).toEqual(["花生"]);

    const shopItem = await reposA.shoppingList.create({
      id: uid("shop"),
      name: "番茄",
      normalizedName: "西红柿",
      category: "vegetable",
      quantity: 2,
      unit: "个",
      status: "pending",
      source: "manual",
      notes: null,
      linkedDraftId: null,
      createdAt: now,
      updatedAt: now,
      purchasedAt: null,
    });
    expect(
      (await reposA.shoppingList.findPendingByNormalizedName("西红柿"))?.id,
    ).toBe(shopItem.id);

    await reposA.reminderSettings.save({
      enabled: true,
      channel: "generic_json",
      withinDays: 3,
      remindHour: 18,
      timezone: "Asia/Shanghai",
      lastSentLocalDate: null,
      lastAttemptAt: null,
      lastStatus: "never",
      lastError: null,
      nextRetryAt: null,
      dailyFailCount: 0,
      updatedAt: now,
    });
    expect(await control.listDueReminderUserIds(now)).toContain(USER_A);

    await reposA.webhookSecrets.saveWebhookSecrets({
      webhookUrl: "https://hooks.example.com/secret-a",
      authSecret: "bearer-a",
      signingSecret: null,
      updatedAt: now,
    });
    expect((await reposA.webhookSecrets.getWebhookSecrets())?.authSecret).toBe(
      "bearer-a",
    );

    await llmUsage.record({
      id: uid("usg"),
      requestId: "req_1",
      correlationId: "run_1",
      traceId: "trace_1",
      userId: USER_A,
      operation: "chat",
      provider: "deepseek",
      model: "deepseek-chat",
      fallbackUsed: false,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      ttftMs: 120,
      durationMs: 450,
      costUsd: 0.00025,
      creditsCharged: 25,
      status: "ok",
      errorCode: null,
      createdAt: now,
    });
    expect(await llmUsage.sumCreditsByCorrelationId("run_1")).toBe(25);
  });

  it("rolls back outer transactions and nested SAVEPOINTs cleanly", async () => {
    const reposA = createPgTenantRepositories(txManager, USER_A, { cipher });
    const now = "2026-12-25T08:20:00.000Z";
    const rolledBackId = uid("inv");

    await expect(
      reposA.tx.runInTransaction(async () => {
        await reposA.inventory.create({
          id: rolledBackId,
          name: "将回滚的西红柿",
          category: "vegetable",
          quantity: 1,
          unit: "个",
          location: "fridge",
          purchasedAt: now,
          expiresAt: null,
          sourceDraftId: null,
          status: "active",
          notes: null,
          createdAt: now,
          updatedAt: now,
        });
        throw new Error("force outer rollback");
      }),
    ).rejects.toThrow("force outer rollback");
    expect(await reposA.inventory.findById(rolledBackId)).toBeNull();

    const keptId = uid("inv");
    const innerFailedId = uid("inv");
    await reposA.tx.runInTransaction(async () => {
      await reposA.inventory.create({
        id: keptId,
        name: "外层保留的牛奶",
        category: "egg_dairy",
        quantity: 1,
        unit: "盒",
        location: "fridge",
        purchasedAt: now,
        expiresAt: null,
        sourceDraftId: null,
        status: "active",
        notes: null,
        createdAt: now,
        updatedAt: now,
      });

      await expect(
        reposA.tx.runInTransaction(async () => {
          await reposA.inventory.create({
            id: innerFailedId,
            name: "内层保存点回滚",
            category: "other",
            quantity: 1,
            unit: "份",
            location: "pantry",
            purchasedAt: now,
            expiresAt: null,
            sourceDraftId: null,
            status: "active",
            notes: null,
            createdAt: now,
            updatedAt: now,
          });
          throw new Error("inner savepoint error");
        }),
      ).rejects.toThrow("inner savepoint error");
    });

    expect((await reposA.inventory.findById(keptId))?.name).toBe(
      "外层保留的牛奶",
    );
    expect(await reposA.inventory.findById(innerFailedId)).toBeNull();
  });

  it("enforces dual-role PostgreSQL FORCE RLS isolation even on raw SQL without WHERE and prevents pool leakage", async () => {
    const reposA = createPgTenantRepositories(txManager, USER_A, { cipher });
    const reposB = createPgTenantRepositories(txManager, USER_B, { cipher });
    const now = "2026-12-25T08:30:00.000Z";

    const invA = await reposA.inventory.create({
      id: uid("inv"),
      name: "租户A专属和牛",
      category: "meat",
      quantity: 500,
      unit: "g",
      location: "fridge",
      purchasedAt: now,
      expiresAt: null,
      sourceDraftId: null,
      status: "active",
      notes: null,
      createdAt: now,
      updatedAt: now,
    });

    const convA = await reposA.conversations.createConversation({
      id: uid("conv"),
      title: "租户A私有会话",
      createdAt: now,
      updatedAt: now,
    });
    await reposA.conversations.appendMessage({
      id: uid("msg"),
      conversationId: convA.id,
      role: "user",
      content: "租户A的秘密消息",
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: now,
    });
    await reposA.webhookSecrets.saveWebhookSecrets({
      webhookUrl: "https://hooks.example.com/tenant-a-only",
      authSecret: "secret-a",
      signingSecret: null,
      updatedAt: now,
    });
    await credits.ensureAccount(USER_A, 10_000, now);
    await credits.ensureAccount(USER_B, 5_000, now);

    // Raw SQL without WHERE clause through tenantPool as USER_B
    await txManager.withTenantWrite(USER_B, async (client) => {
      const invRows = await client.query("SELECT id, user_id FROM inventory_items");
      expect(invRows.rows).toEqual([]);

      const convRows = await client.query("SELECT id FROM conversations");
      expect(convRows.rows).toEqual([]);

      const msgRows = await client.query("SELECT id FROM messages");
      expect(msgRows.rows).toEqual([]);

      const secretRows = await client.query("SELECT user_id FROM user_secrets");
      expect(secretRows.rows).toEqual([]);

      const creditRows = await client.query<{ user_id: string }>(
        "SELECT user_id FROM credit_accounts",
      );
      expect(creditRows.rows.map((r) => r.user_id)).toEqual([USER_B]);

      const updateRes = await client.query(
        "UPDATE inventory_items SET name = 'hijacked'",
      );
      expect(updateRes.rowCount).toBe(0);

      const deleteRes = await client.query("DELETE FROM inventory_items");
      expect(deleteRes.rowCount).toBe(0);

      // Attempting to INSERT a row forged with USER_A's user_id fails RLS WITH CHECK
      await expect(
        client.query(
          `INSERT INTO inventory_items (
             id, user_id, name, category, quantity, unit, location,
             purchased_at, expires_at, source_draft_id, status, notes,
             created_at, updated_at
           )
           VALUES ($1, $2, 'forged', 'other', 1, '个', 'fridge', $3, NULL, NULL, 'active', NULL, $3, $3)`,
          [uid("inv"), USER_A, now],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });

    // Verify tenant A's data is completely intact
    expect((await reposA.inventory.findById(invA.id))?.name).toBe("租户A专属和牛");
    expect(await reposB.conversations.findConversationById(convA.id)).toBeNull();

    // Direct tenantPool query WITHOUT app.current_user_id returns 0 rows & does not leak previous tenant
    const rawTenantClient = await pools.tenantPool.connect();
    try {
      const settingRes = await rawTenantClient.query<{ val: string | null }>(
        "SELECT NULLIF(current_setting('app.current_user_id', true), '') AS val",
      );
      expect(settingRes.rows[0]?.val).toBeNull();

      const leakCheck = await rawTenantClient.query(
        "SELECT id FROM inventory_items",
      );
      expect(leakCheck.rows).toEqual([]);

      // Least-privilege: tenant role cannot read users or mutate credit_accounts
      await expect(rawTenantClient.query("SELECT id FROM users")).rejects.toMatchObject(
        { code: "42501" },
      );
      await expect(
        rawTenantClient.query(
          "UPDATE credit_accounts SET balance_credits = 999999",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        rawTenantClient.query("SELECT id FROM outbox_events"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      rawTenantClient.release();
    }

    // Cross-tenant nullable FK trigger check even via BYPASSRLS systemPool
    const imgA = await reposA.drafts.createReceiptImage({
      id: uid("img"),
      sha256: "b".repeat(64),
      sourceType: "receipt_photo",
      mimeType: "image/png",
      sizeBytes: 512,
      objectKey: `receipts/${USER_A}/2026-12/a.png`,
      createdAt: now,
      purgedAt: null,
    });
    const draftA = await reposA.drafts.createDraft({
      id: uid("draft"),
      receiptImageId: imgA.id,
      receiptImageIds: [imgA.id],
      status: "confirmed",
      duplicateOfDraftId: null,
      purchasedAt: now,
      errorSummary: null,
      items: [],
      cacheHit: false,
      pipelineSummary: null,
      createdAt: now,
      updatedAt: now,
      confirmedAt: now,
    });
    await expect(
      pools.systemPool.query(
        `INSERT INTO inventory_items (
           id, user_id, name, category, quantity, unit, location,
           purchased_at, expires_at, source_draft_id, status, notes,
           created_at, updated_at
         )
         VALUES ($1, $2, 'cross-tenant-link', 'other', 1, '个', 'fridge', $3, NULL, $4, 'active', NULL, $3, $3)`,
        [uid("inv"), USER_B, now, draftA.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("enforces optimistic lock in saveContextSummary across concurrent compactions", async () => {
    const reposA = createPgTenantRepositories(txManager, USER_A, { cipher });
    const now = "2026-12-25T08:40:00.000Z";
    const conv = await reposA.conversations.createConversation({
      id: uid("conv"),
      title: "压缩并发测试",
      createdAt: now,
      updatedAt: now,
    });

    const m1 = await reposA.conversations.appendMessage({
      id: uid("msg"),
      conversationId: conv.id,
      role: "user",
      content: "第一句",
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: now,
    });
    const m2 = await reposA.conversations.appendMessage({
      id: uid("msg"),
      conversationId: conv.id,
      role: "assistant",
      content: "第二句",
      toolName: null,
      toolCallId: null,
      metadata: null,
      createdAt: now,
    });

    // Verify frozen-timestamp deterministic ordering
    const afterM1 = await reposA.conversations.listMessagesAfter(conv.id, m1.id);
    expect(afterM1.map((m) => m.id)).toEqual([m2.id]);

    const [res1, res2] = await Promise.all([
      reposA.conversations.saveContextSummary(
        {
          id: uid("sum"),
          conversationId: conv.id,
          confirmedDecisions: ["番茄炒蛋"],
          rejectedOptions: [],
          mentionedFacts: ["第一轮"],
          openQuestions: [],
          coveredUntilMessageId: m2.id,
          createdAt: now,
        },
        { expectedPreviousCoveredUntilMessageId: null },
      ),
      reposA.conversations.saveContextSummary(
        {
          id: uid("sum"),
          conversationId: conv.id,
          confirmedDecisions: ["紫菜蛋汤"],
          rejectedOptions: [],
          mentionedFacts: ["竞争写入"],
          openQuestions: [],
          coveredUntilMessageId: m2.id,
          createdAt: now,
        },
        { expectedPreviousCoveredUntilMessageId: null },
      ),
    ]);

    expect([res1.saved, res2.saved].filter(Boolean)).toHaveLength(1);

    // Stale expectedPreviousCoveredUntilMessageId returns saved: false
    const staleAttempt = await reposA.conversations.saveContextSummary(
      {
        id: uid("sum"),
        conversationId: conv.id,
        confirmedDecisions: ["过期期望"],
        rejectedOptions: [],
        mentionedFacts: [],
        openQuestions: [],
        coveredUntilMessageId: m1.id,
        createdAt: now,
      },
      { expectedPreviousCoveredUntilMessageId: null },
    );
    expect(staleAttempt.saved).toBe(false);
  });

  it("claims outbox batches concurrently with FOR UPDATE SKIP LOCKED without duplicates", async () => {
    const reposA = createPgTenantRepositories(txManager, USER_A, { cipher });
    const now = "2026-12-25T08:50:00.000Z";
    const total = 10;

    // Append inside tenant transaction (proves outbox INSERT works under tenant RLS)
    await reposA.tx.runInTransaction(async () => {
      for (let i = 0; i < total; i += 1) {
        await outbox.append({
          id: uid("out"),
          aggregateType: "Conversation",
          aggregateId: `test_outbox_${i}`,
          eventType: "context.compaction_requested",
          userId: USER_A,
          payload: { index: i },
          createdAt: new Date(Date.parse(now) + i * 1000).toISOString(),
        });
      }
    });

    const [batch1, batch2] = await Promise.all([
      outbox.claimPendingBatch(5, now),
      outbox.claimPendingBatch(5, now),
    ]);

    const ids1 = batch1.map((e) => e.id);
    const ids2 = batch2.map((e) => e.id);
    const combined = [...ids1, ...ids2];
    expect(combined).toHaveLength(total);
    expect(new Set(combined).size).toBe(total);

    for (const id of combined) {
      await outbox.markPublished(id, now);
    }

    const empty = await outbox.claimPendingBatch(10, now);
    expect(empty).toEqual([]);
  });

  it("handles CreditRepository freeze, settle, refund, adminAdjust and idempotency atomically", async () => {
    const now = "2026-12-25T09:00:00.000Z";
    const acc = await credits.ensureAccount(USER_A, 100, now);
    expect(acc.balanceCredits).toBe(100);
    expect(acc.frozenCredits).toBe(0);

    // Freeze 50
    const f1 = await credits.freezeCredits({
      userId: USER_A,
      amountCredits: 50,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "freeze",
      nowIso: now,
    });
    expect(f1.account.frozenCredits).toBe(50);

    // Idempotent repeat freeze returns same ledger entry without double-freezing
    const f1Dup = await credits.freezeCredits({
      userId: USER_A,
      amountCredits: 50,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "freeze",
      nowIso: now,
    });
    expect(f1Dup.ledgerEntry.id).toBe(f1.ledgerEntry.id);
    expect(f1Dup.account.frozenCredits).toBe(50);

    // Trying to freeze 60 when only 50 available fails with 402 INSUFFICIENT_CREDITS
    await expect(
      credits.freezeCredits({
        userId: USER_A,
        amountCredits: 60,
        referenceType: "conversation_run",
        referenceId: "run_2",
        reason: "freeze",
        nowIso: now,
      }),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_CREDITS",
      statusCode: 402,
    });

    // Settle actual 35 from frozen 50
    const s1 = await credits.settleCredits({
      userId: USER_A,
      frozenAmountCredits: 50,
      actualAmountCredits: 35,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "settle",
      nowIso: now,
    });
    expect(s1.account.balanceCredits).toBe(65);
    expect(s1.account.frozenCredits).toBe(0);
    expect(s1.account.totalConsumedCredits).toBe(35);

    // Idempotent repeat settle
    const s1Dup = await credits.settleCredits({
      userId: USER_A,
      frozenAmountCredits: 50,
      actualAmountCredits: 35,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "settle",
      nowIso: now,
    });
    expect(s1Dup.ledgerEntry.id).toBe(s1.ledgerEntry.id);
    expect(s1Dup.account.balanceCredits).toBe(65);

    // Freeze 40 then refund
    await credits.freezeCredits({
      userId: USER_A,
      amountCredits: 40,
      referenceType: "receipt_job",
      referenceId: "job_1",
      reason: "vision",
      nowIso: now,
    });

    // Reject admin adjust that would drop balance below frozenCredits (40)
    await expect(
      credits.adjustCredits({
        userId: USER_A,
        deltaCredits: -30,
        reason: "too low",
        adminUserId: USER_B,
        nowIso: now,
      }),
    ).rejects.toBeInstanceOf(AppError);

    const refunded = await credits.refundFrozenCredits({
      userId: USER_A,
      frozenAmountCredits: 40,
      referenceType: "receipt_job",
      referenceId: "job_1",
      reason: "cache_hit",
      nowIso: now,
    });
    expect(refunded.account.balanceCredits).toBe(65);
    expect(refunded.account.frozenCredits).toBe(0);

    const adjusted = await credits.adjustCredits({
      userId: USER_A,
      deltaCredits: 500,
      reason: "topup",
      adminUserId: USER_B,
      nowIso: now,
    });
    expect(adjusted.account.balanceCredits).toBe(565);
    expect(adjusted.account.totalGrantedCredits).toBe(600);
    expect(await credits.sumTotalConsumedCredits()).toBeGreaterThanOrEqual(35);
  });

  it("rotates user_secrets in PostgreSQL via scripts/rotate-master-key.mjs", async () => {
    const reposA = createPgTenantRepositories(txManager, USER_A, { cipher });
    const now = "2026-12-25T09:10:00.000Z";

    await reposA.webhookSecrets.saveWebhookSecrets({
      webhookUrl: "https://hooks.example.com/rotate-test",
      authSecret: "bearer-rotate",
      signingSecret: "sign-rotate",
      updatedAt: now,
    });

    const scriptPath = path.resolve(
      process.cwd(),
      "scripts/rotate-master-key.mjs",
    );
    const { stdout } = await execFileAsync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        AGENTMEAL_SECRETS_MASTER_KEY: NEW_MASTER_KEY,
        AGENTMEAL_SECRETS_PREVIOUS_MASTER_KEYS: TEST_MASTER_KEY,
      },
    });
    const summary = JSON.parse(stdout.trim()) as {
      ok: boolean;
      rotatedUsers: number;
    };
    expect(summary.ok).toBe(true);
    expect(summary.rotatedUsers).toBeGreaterThanOrEqual(1);

    // Decrypt using ONLY the new master key (old key removed)
    const newCipher = new SecretEnvelopeCipher({ masterKey: NEW_MASTER_KEY });
    const newReposA = createPgTenantRepositories(txManager, USER_A, {
      cipher: newCipher,
    });

    expect(await newReposA.webhookSecrets.getWebhookSecrets()).toMatchObject({
      webhookUrl: "https://hooks.example.com/rotate-test",
      authSecret: "bearer-rotate",
      signingSecret: "sign-rotate",
    });
  });

  it("enforces case-insensitive unique email index while allowing multiple NULL emails", async () => {
    const now = "2027-01-01T10:00:00.000Z";
    const u1 = "usr_eee0000000000001";
    const u2 = "usr_eee0000000000002";
    await pools.systemPool.query("DELETE FROM users WHERE id IN ($1, $2)", [
      u1,
      u2,
    ]);

    try {
      const created = await control.createUser({
        id: u1,
        username: "email_unique_1",
        email: "Alice.Unique@Example.com",
        emailVerifiedAt: now,
        passwordHash: "scrypt$00$00",
        role: "user",
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      expect(created.email).toBe("Alice.Unique@Example.com");
      expect(created.emailVerifiedAt).toBe(now);

      const found = await control.findUserByEmail("alice.unique@example.com");
      expect(found?.id).toBe(u1);

      await expect(
        control.createUser({
          id: u2,
          username: "email_unique_2",
          email: "alice.unique@example.com",
          emailVerifiedAt: now,
          passwordHash: "scrypt$00$00",
          role: "user",
          status: "active",
          createdAt: now,
          updatedAt: now,
        }),
      ).rejects.toThrow(/idx_users_email_lower|unique/i);
    } finally {
      await pools.systemPool.query("DELETE FROM users WHERE id IN ($1, $2)", [
        u1,
        u2,
      ]);
    }
  });
});
