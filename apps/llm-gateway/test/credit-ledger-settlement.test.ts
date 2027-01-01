import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { UserAccount } from "@agent-meal/protocol";
import {
  AppError,
  CHAT_ESTIMATED_FREEZE_CREDITS,
  CreditService,
  DEFAULT_INITIAL_CREDITS,
  VISION_ESTIMATED_FREEZE_CREDITS,
} from "@agent-meal/core";
import {
  PgControlRepository,
  PgCreditRepository,
  PgLlmUsageLedgerRepository,
  PgTransactionManager,
  createPgPools,
  runPgMigrations,
  type PgPools,
} from "@agent-meal/adapters";

const ADMIN_USER_ID = "usr_ad11223344556677";
const TARGET_USER_ID = "usr_dd11223344556677";

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

describe("CreditService + PgCreditRepository + PgLlmUsageLedgerRepository end-to-end settlement", () => {
  let pools: PgPools;
  let txManager: PgTransactionManager;
  let controlRepo: PgControlRepository;
  let creditRepo: PgCreditRepository;
  let usageRepo: PgLlmUsageLedgerRepository;
  let creditService: CreditService;
  let adminUser: UserAccount;
  let normalUser: UserAccount;
  let seq = 0;

  beforeAll(async () => {
    pools = createPgPools();
    txManager = new PgTransactionManager(pools);
    controlRepo = new PgControlRepository(txManager);
    creditRepo = new PgCreditRepository(txManager);
    usageRepo = new PgLlmUsageLedgerRepository(txManager);

    await pools.ping();
    await runPgMigrations(pools.systemPool);

    creditService = new CreditService(
      creditRepo,
      controlRepo,
      { now: () => new Date() },
      { nextId: (prefix = "id") => `${prefix}_${++seq}_${crypto.randomBytes(3).toString("hex")}` },
    );
  });

  afterAll(async () => {
    await pools.systemPool.query(
      "DELETE FROM llm_usage_ledger WHERE user_id IN ($1, $2)",
      [ADMIN_USER_ID, TARGET_USER_ID],
    );
    await pools.systemPool.query(
      "DELETE FROM admin_audit_events WHERE entity_id IN ($1, $2)",
      [ADMIN_USER_ID, TARGET_USER_ID],
    );
    await pools.systemPool.query("DELETE FROM users WHERE id IN ($1, $2)", [
      ADMIN_USER_ID,
      TARGET_USER_ID,
    ]);
    await pools.close();
  });

  beforeEach(async () => {
    await pools.systemPool.query(
      "DELETE FROM llm_usage_ledger WHERE user_id IN ($1, $2)",
      [ADMIN_USER_ID, TARGET_USER_ID],
    );
    await pools.systemPool.query(
      "DELETE FROM admin_audit_events WHERE entity_id IN ($1, $2)",
      [ADMIN_USER_ID, TARGET_USER_ID],
    );
    await pools.systemPool.query("DELETE FROM users WHERE id IN ($1, $2)", [
      ADMIN_USER_ID,
      TARGET_USER_ID,
    ]);

    const now = new Date().toISOString();
    adminUser = await controlRepo.createUser({
      id: ADMIN_USER_ID,
      username: "credit_admin",
      email: null,
      emailVerifiedAt: null,
      passwordHash: "scrypt$00$00",
      role: "admin",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    normalUser = await controlRepo.createUser({
      id: TARGET_USER_ID,
      username: "credit_user",
      email: null,
      emailVerifiedAt: null,
      passwordHash: "scrypt$00$00",
      role: "user",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  });

  it("grants initial credits idempotently and exposes account + ledger view", async () => {
    const first = await creditService.grantInitialCredits(TARGET_USER_ID);
    expect(first.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS);
    expect(first.frozenCredits).toBe(0);
    expect(first.totalGrantedCredits).toBe(DEFAULT_INITIAL_CREDITS);
    expect(first.totalConsumedCredits).toBe(0);

    const second = await creditService.grantInitialCredits(TARGET_USER_ID);
    expect(second.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS);

    const view = await creditService.getAccountView(TARGET_USER_ID);
    expect(view.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS);
    expect(view.recentLedger).toHaveLength(1);
    expect(view.recentLedger[0]).toMatchObject({
      type: "initial_grant",
      amountCredits: DEFAULT_INITIAL_CREDITS,
      balanceAfter: DEFAULT_INITIAL_CREDITS,
      frozenAfter: 0,
    });
  });

  it("prevents oversell under concurrent Promise.all freezeForChat and freezeForVision", async () => {
    // Configure tight balance of 130 credits
    await creditRepo.ensureAccount(TARGET_USER_ID, 130, new Date().toISOString());

    // 5 concurrent chat freezes (each 50 credits) -> at most 2 can succeed (100 frozen, 30 left)
    const chatResults = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) =>
        creditService.freezeForChat(TARGET_USER_ID, `run_concurrent_${idx}`),
      ),
    );

    const fulfilled = chatResults.filter((r) => r.status === "fulfilled");
    const rejected = chatResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(AppError);
      expect((r.reason as AppError).code).toBe("INSUFFICIENT_CREDITS");
      expect((r.reason as AppError).statusCode).toBe(402);
    }

    // Concurrent vision freeze (100 credits) when only 30 available must fail cleanly
    await expect(
      creditService.freezeForVision(TARGET_USER_ID, "job_concurrent_overflow"),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_CREDITS",
      statusCode: 402,
    });

    const view = await creditService.getAccountView(TARGET_USER_ID);
    expect(view.account.balanceCredits).toBe(130);
    expect(view.account.frozenCredits).toBe(2 * CHAT_ESTIMATED_FREEZE_CREDITS);
  });

  it("settles multi-round usage via sumCreditsByCorrelationId (refund surplus & charge overage)", async () => {
    await creditService.grantInitialCredits(TARGET_USER_ID);
    const now = new Date().toISOString();

    // Case A: Multi-round run where actual < frozen (refund surplus)
    const runA = uid("run_surplus");
    const freezeA = await creditService.freezeForChat(TARGET_USER_ID, runA);
    expect(freezeA.frozenCredits).toBe(CHAT_ESTIMATED_FREEZE_CREDITS);

    await usageRepo.record({
      id: uid("usg"),
      requestId: uid("req"),
      correlationId: runA,
      traceId: uid("trc"),
      userId: TARGET_USER_ID,
      operation: "chat",
      provider: "primary",
      model: "deepseek-chat",
      fallbackUsed: false,
      inputTokens: 400,
      outputTokens: 60,
      cacheReadTokens: 0,
      ttftMs: 40,
      durationMs: 120,
      costUsd: 0.00018,
      creditsCharged: 18,
      status: "ok",
      errorCode: null,
      createdAt: now,
    });
    await usageRepo.record({
      id: uid("usg"),
      requestId: uid("req"),
      correlationId: runA,
      traceId: uid("trc"),
      userId: TARGET_USER_ID,
      operation: "chat",
      provider: "primary",
      model: "deepseek-chat",
      fallbackUsed: false,
      inputTokens: 500,
      outputTokens: 80,
      cacheReadTokens: 200,
      ttftMs: 35,
      durationMs: 150,
      costUsd: 0.00012,
      creditsCharged: 12,
      status: "ok",
      errorCode: null,
      createdAt: now,
    });
    // Summarize entry under same correlationId has creditsCharged = 0
    await usageRepo.record({
      id: uid("usg"),
      requestId: uid("req"),
      correlationId: runA,
      traceId: uid("trc"),
      userId: TARGET_USER_ID,
      operation: "summarize",
      provider: "primary",
      model: "deepseek-chat",
      fallbackUsed: false,
      inputTokens: 1500,
      outputTokens: 200,
      cacheReadTokens: 0,
      ttftMs: 50,
      durationMs: 200,
      costUsd: 0.0006,
      creditsCharged: 0,
      status: "ok",
      errorCode: null,
      createdAt: now,
    });

    const actualA = await usageRepo.sumCreditsByCorrelationId(runA);
    expect(actualA).toBe(30);

    const settledA = await creditService.settleFromUsage({
      userId: TARGET_USER_ID,
      frozenCredits: freezeA.frozenCredits,
      actualCredits: actualA,
      referenceType: "conversation_run",
      referenceId: runA,
      reason: "多轮对话实际用量结算",
    });
    expect(settledA.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS - 30);
    expect(settledA.account.frozenCredits).toBe(0);
    expect(settledA.account.totalConsumedCredits).toBe(30);

    // Case B: Vision job where actual > frozen (charge overage)
    const jobB = uid("job_overage");
    const freezeB = await creditService.freezeForVision(TARGET_USER_ID, jobB);
    expect(freezeB.frozenCredits).toBe(VISION_ESTIMATED_FREEZE_CREDITS);

    await usageRepo.record({
      id: uid("usg"),
      requestId: uid("req"),
      correlationId: jobB,
      traceId: uid("trc"),
      userId: TARGET_USER_ID,
      operation: "vision",
      provider: "backup",
      model: "gpt-4o",
      fallbackUsed: true,
      inputTokens: 3000,
      outputTokens: 600,
      cacheReadTokens: 0,
      ttftMs: 80,
      durationMs: 420,
      costUsd: 0.00145,
      creditsCharged: 145,
      status: "ok",
      errorCode: null,
      createdAt: now,
    });

    const actualB = await usageRepo.sumCreditsByCorrelationId(jobB);
    expect(actualB).toBe(145);

    const settledB = await creditService.settleFromUsage({
      userId: TARGET_USER_ID,
      frozenCredits: freezeB.frozenCredits,
      actualCredits: actualB,
      referenceType: "receipt_job",
      referenceId: jobB,
      reason: "小票识别实际用量结算",
    });
    expect(settledB.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS - 30 - 145);
    expect(settledB.account.frozenCredits).toBe(0);
    expect(settledB.account.totalConsumedCredits).toBe(175);

    // Repeat settle is idempotent and does not double-charge
    const settledBDup = await creditService.settleFromUsage({
      userId: TARGET_USER_ID,
      frozenCredits: freezeB.frozenCredits,
      actualCredits: actualB,
      referenceType: "receipt_job",
      referenceId: jobB,
      reason: "幂等重试",
    });
    expect(settledBDup.ledgerEntry.id).toBe(settledB.ledgerEntry.id);
    expect(settledBDup.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS - 175);
  });

  it("refunds frozen credits idempotently on failure or cache hit without releasing sibling holds", async () => {
    await creditService.grantInitialCredits(TARGET_USER_ID);

    const jobCache = uid("job_cache");
    const runFail = uid("run_fail");
    const freezeJob = await creditService.freezeForVision(TARGET_USER_ID, jobCache);
    await creditService.freezeForChat(TARGET_USER_ID, runFail);

    // Total frozen = 150
    let view = await creditService.getAccountView(TARGET_USER_ID);
    expect(view.account.frozenCredits).toBe(150);

    // Cache hit refunds job (100), leaving runFail (50) intact
    const refund1 = await creditService.refundOnFailureOrCacheHit({
      userId: TARGET_USER_ID,
      frozenCredits: freezeJob.frozenCredits,
      referenceType: "receipt_job",
      referenceId: jobCache,
      reason: "小票哈希缓存命中全额退还",
    });
    expect(refund1.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS);
    expect(refund1.account.frozenCredits).toBe(50);

    // Idempotent second refund on same reference must NOT release runFail's 50!
    const refund1Dup = await creditService.refundOnFailureOrCacheHit({
      userId: TARGET_USER_ID,
      frozenCredits: freezeJob.frozenCredits,
      referenceType: "receipt_job",
      referenceId: jobCache,
      reason: "幂等重试退款",
    });
    expect(refund1Dup.ledgerEntry.id).toBe(refund1.ledgerEntry.id);
    expect(refund1Dup.account.frozenCredits).toBe(50);

    // Failure refunds remaining 50
    const refund2 = await creditService.refundOnFailureOrCacheHit({
      userId: TARGET_USER_ID,
      frozenCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
      referenceType: "conversation_run",
      referenceId: runFail,
      reason: "上游模型失败退还",
    });
    expect(refund2.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS);
    expect(refund2.account.frozenCredits).toBe(0);
    expect(refund2.account.totalConsumedCredits).toBe(0);
  });

  it("enforces adminAdjust permissions, frozen-floor 409 guard, and admin audit trail", async () => {
    await creditRepo.ensureAccount(TARGET_USER_ID, 200, new Date().toISOString());
    await creditService.freezeForVision(TARGET_USER_ID, uid("job_hold"));

    // Non-admin rejected with 403
    await expect(
      creditService.adminAdjust({
        actor: normalUser,
        targetUserId: TARGET_USER_ID,
        deltaCredits: 500,
        reason: "非管理员尝试调额",
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });

    // Deducting below frozenCredits (100) rejected with 409 CONFLICT
    await expect(
      creditService.adminAdjust({
        actor: adminUser,
        targetUserId: TARGET_USER_ID,
        deltaCredits: -120,
        reason: "扣减超过可用余额",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
    });

    // Valid top-up succeeds and writes admin_audit_events
    const adjusted = await creditService.adminAdjust({
      actor: adminUser,
      targetUserId: TARGET_USER_ID,
      deltaCredits: 800,
      reason: "管理员充值额度",
    });
    expect(adjusted.account.balanceCredits).toBe(1000);
    expect(adjusted.account.frozenCredits).toBe(100);
    expect(adjusted.ledgerEntry.type).toBe("admin_adjust");
    expect(adjusted.ledgerEntry.createdByUserId).toBe(ADMIN_USER_ID);

    const auditRes = await pools.systemPool.query<{
      event_type: string;
      entity_id: string;
      payload_json: Record<string, unknown>;
    }>(
      `SELECT event_type, entity_id, payload_json
       FROM admin_audit_events
       WHERE entity_id = $1 AND event_type = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [TARGET_USER_ID, "admin.credits_adjusted"],
    );
    const matching = auditRes.rows[0];
    expect(matching).toBeDefined();
    expect(matching?.payload_json).toMatchObject({
      adminId: ADMIN_USER_ID,
      deltaCredits: 800,
      balanceAfter: 1000,
      reason: "管理员充值额度",
    });
  });
});
