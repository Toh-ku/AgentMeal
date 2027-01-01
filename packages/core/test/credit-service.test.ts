import { describe, expect, it, vi } from "vitest";
import type {
  CreditAccount,
  CreditLedgerEntry,
  UserAccount,
} from "@agent-meal/protocol";
import {
  CHAT_ESTIMATED_FREEZE_CREDITS,
  CREDITS_PER_USD,
  CreditService,
  DEFAULT_INITIAL_CREDITS,
  VISION_ESTIMATED_FREEZE_CREDITS,
  computeCreditsFromCostUsd,
} from "../src/credits/credit-service.js";
import type {
  Clock,
  ControlRepository,
  CreditRepository,
  IdGenerator,
  TransactionManager,
} from "../src/ports/index.js";

function makeAccount(overrides: Partial<CreditAccount> = {}): CreditAccount {
  return {
    userId: "usr_0123456789abcdef",
    balanceCredits: DEFAULT_INITIAL_CREDITS,
    frozenCredits: 0,
    totalGrantedCredits: DEFAULT_INITIAL_CREDITS,
    totalConsumedCredits: 0,
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

function makeLedgerEntry(
  overrides: Partial<CreditLedgerEntry> = {},
): CreditLedgerEntry {
  return {
    id: "cled_0001",
    userId: "usr_0123456789abcdef",
    type: "freeze",
    amountCredits: -50,
    balanceAfter: DEFAULT_INITIAL_CREDITS,
    frozenAfter: 50,
    referenceType: "conversation_run",
    referenceId: "run_1",
    reason: "test",
    createdByUserId: null,
    createdAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

function makeDeps() {
  const creditRepo: CreditRepository = {
    ensureAccount: vi.fn().mockResolvedValue(makeAccount()),
    getAccount: vi.fn().mockResolvedValue(makeAccount()),
    listLedger: vi.fn().mockResolvedValue([]),
    freezeCredits: vi.fn().mockResolvedValue({
      account: makeAccount({ frozenCredits: CHAT_ESTIMATED_FREEZE_CREDITS }),
      ledgerEntry: makeLedgerEntry(),
    }),
    settleCredits: vi.fn().mockResolvedValue({
      account: makeAccount({
        balanceCredits: DEFAULT_INITIAL_CREDITS - 35,
        frozenCredits: 0,
        totalConsumedCredits: 35,
      }),
      ledgerEntry: makeLedgerEntry({ type: "settle", amountCredits: -35 }),
    }),
    refundFrozenCredits: vi.fn().mockResolvedValue({
      account: makeAccount({ frozenCredits: 0 }),
      ledgerEntry: makeLedgerEntry({ type: "refund", amountCredits: 0 }),
    }),
    adjustCredits: vi.fn().mockResolvedValue({
      account: makeAccount({
        balanceCredits: DEFAULT_INITIAL_CREDITS + 2_000,
        totalGrantedCredits: DEFAULT_INITIAL_CREDITS + 2_000,
      }),
      ledgerEntry: makeLedgerEntry({
        type: "admin_adjust",
        amountCredits: 2_000,
      }),
    }),
    sumTotalConsumedCredits: vi.fn().mockResolvedValue(0),
  };

  const controlRepo = {
    findUserById: vi.fn().mockResolvedValue({
      id: "usr_0123456789abcdef",
      username: "alice_01",
      role: "user",
      status: "active",
      passwordHash: "hash",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    }),
    appendAdminAudit: vi.fn().mockResolvedValue({
      id: "aaud_1",
      eventType: "admin.credits_adjusted",
      actor: "user",
      entityType: "CreditAccount",
      entityId: "usr_0123456789abcdef",
      payload: {},
      createdAt: "2026-12-25T00:00:00.000Z",
    }),
  } as unknown as ControlRepository;

  const clock: Clock = {
    now: () => new Date("2026-12-25T08:00:00.000Z"),
  };
  let seq = 0;
  const ids: IdGenerator = {
    nextId: (prefix = "id") => `${prefix}_${++seq}`,
  };
  const tx: TransactionManager = {
    runInTransaction: async (fn) => fn(),
  };

  const service = new CreditService(creditRepo, controlRepo, clock, ids, tx);
  return { creditRepo, controlRepo, service };
}

describe("CreditService and token credit calculations", () => {
  it("converts USD cost to integer credits with minimum 1 on non-zero usage", () => {
    expect(CREDITS_PER_USD).toBe(100_000);
    expect(computeCreditsFromCostUsd(0)).toBe(0);
    expect(computeCreditsFromCostUsd(-0.01)).toBe(0);
    expect(computeCreditsFromCostUsd(Number.NaN)).toBe(0);
    expect(computeCreditsFromCostUsd(0.000001)).toBe(1);
    expect(computeCreditsFromCostUsd(0.00123)).toBe(123);
    expect(computeCreditsFromCostUsd(0.015)).toBe(1500);
  });

  it("grants initial credits and retrieves account view", async () => {
    const { creditRepo, service } = makeDeps();
    const acc = await service.grantInitialCredits("usr_0123456789abcdef");
    expect(acc.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS);
    expect(creditRepo.ensureAccount).toHaveBeenCalledWith(
      "usr_0123456789abcdef",
      DEFAULT_INITIAL_CREDITS,
      "2026-12-25T08:00:00.000Z",
    );

    const view = await service.getAccountView("usr_0123456789abcdef", 10);
    expect(view.account.userId).toBe("usr_0123456789abcdef");
    expect(creditRepo.listLedger).toHaveBeenCalledWith(
      "usr_0123456789abcdef",
      10,
    );
  });

  it("freezes credits for chat and vision and rejects insufficient available balance with 402", async () => {
    const { creditRepo, service } = makeDeps();

    const chatFreeze = await service.freezeForChat(
      "usr_0123456789abcdef",
      "run_1",
    );
    expect(chatFreeze.frozenCredits).toBe(CHAT_ESTIMATED_FREEZE_CREDITS);
    expect(creditRepo.freezeCredits).toHaveBeenCalledWith({
      userId: "usr_0123456789abcdef",
      amountCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "对话推理预冻结额度",
      nowIso: "2026-12-25T08:00:00.000Z",
    });

    await service.freezeForVision("usr_0123456789abcdef", "rjob_1");
    expect(creditRepo.freezeCredits).toHaveBeenCalledWith({
      userId: "usr_0123456789abcdef",
      amountCredits: VISION_ESTIMATED_FREEZE_CREDITS,
      referenceType: "receipt_job",
      referenceId: "rjob_1",
      reason: "小票识别任务预冻结额度",
      nowIso: "2026-12-25T08:00:00.000Z",
    });

    // Available = 120 - 80 = 40 < 50 -> throws INSUFFICIENT_CREDITS (402)
    vi.mocked(creditRepo.getAccount).mockResolvedValueOnce(
      makeAccount({ balanceCredits: 120, frozenCredits: 80 }),
    );
    await expect(
      service.freezeForChat("usr_0123456789abcdef", "run_2"),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_CREDITS",
      statusCode: 402,
      retryable: false,
    });
  });

  it("settles actual usage and refunds frozen credits cleanly", async () => {
    const { creditRepo, service } = makeDeps();

    const settled = await service.settleFromUsage({
      userId: "usr_0123456789abcdef",
      frozenCredits: 50,
      actualCredits: 35,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "对话结算",
    });
    expect(settled.account.totalConsumedCredits).toBe(35);
    expect(creditRepo.settleCredits).toHaveBeenCalledWith({
      userId: "usr_0123456789abcdef",
      frozenAmountCredits: 50,
      actualAmountCredits: 35,
      referenceType: "conversation_run",
      referenceId: "run_1",
      reason: "对话结算",
      nowIso: "2026-12-25T08:00:00.000Z",
    });

    await service.refundOnFailureOrCacheHit({
      userId: "usr_0123456789abcdef",
      frozenCredits: 100,
      referenceType: "receipt_job",
      referenceId: "rjob_1",
      reason: "命中缓存全额退还",
    });
    expect(creditRepo.refundFrozenCredits).toHaveBeenCalledWith({
      userId: "usr_0123456789abcdef",
      frozenAmountCredits: 100,
      referenceType: "receipt_job",
      referenceId: "rjob_1",
      reason: "命中缓存全额退还",
      nowIso: "2026-12-25T08:00:00.000Z",
    });
  });

  it("enforces admin role, non-zero delta, and frozen floor on adminAdjust", async () => {
    const { creditRepo, controlRepo, service } = makeDeps();
    const normalUser: UserAccount = {
      id: "usr_1111111111111111",
      username: "bob_01",
      email: null,
      emailVerifiedAt: null,
      role: "user",
      status: "active",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    };
    const adminUser: UserAccount = {
      ...normalUser,
      id: "usr_0000000000000001",
      username: "admin_01",
      role: "admin",
    };

    await expect(
      service.adminAdjust({
        actor: normalUser,
        targetUserId: "usr_0123456789abcdef",
        deltaCredits: 500,
        reason: "非管理员尝试",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    // Reject reducing balance below frozenCredits
    vi.mocked(creditRepo.getAccount).mockResolvedValueOnce(
      makeAccount({ balanceCredits: 200, frozenCredits: 100 }),
    );
    await expect(
      service.adminAdjust({
        actor: adminUser,
        targetUserId: "usr_0123456789abcdef",
        deltaCredits: -150,
        reason: "扣减过多",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });

    const adjusted = await service.adminAdjust({
      actor: adminUser,
      targetUserId: "usr_0123456789abcdef",
      deltaCredits: 2_000,
      reason: "活动赠送",
    });
    expect(adjusted.account.balanceCredits).toBe(DEFAULT_INITIAL_CREDITS + 2_000);
    expect(controlRepo.appendAdminAudit).toHaveBeenCalledTimes(1);
  });

  it("rejects non-finite settlement/refund amounts, handles overage and negative clamping, and checks adminAdjust boundaries", async () => {
    const { creditRepo, controlRepo, service } = makeDeps();
    const adminUser: UserAccount = {
      id: "usr_0000000000000001",
      username: "admin_01",
      email: null,
      emailVerifiedAt: null,
      role: "admin",
      status: "active",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    };

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(
        service.settleFromUsage({
          userId: "usr_0123456789abcdef",
          frozenCredits: 50,
          actualCredits: bad,
          referenceType: "conversation_run",
          referenceId: "run_bad_actual",
          reason: "无效实际消耗",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

      await expect(
        service.settleFromUsage({
          userId: "usr_0123456789abcdef",
          frozenCredits: bad,
          actualCredits: 10,
          referenceType: "conversation_run",
          referenceId: "run_bad_frozen",
          reason: "无效冻结金额",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

      await expect(
        service.refundOnFailureOrCacheHit({
          userId: "usr_0123456789abcdef",
          frozenCredits: bad,
          referenceType: "receipt_job",
          referenceId: "rjob_bad_refund",
          reason: "无效退还金额",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
    }

    await service.settleFromUsage({
      userId: "usr_0123456789abcdef",
      frozenCredits: 50,
      actualCredits: 120,
      referenceType: "conversation_run",
      referenceId: "run_overage",
      reason: "超额扣减",
    });
    expect(creditRepo.settleCredits).toHaveBeenLastCalledWith(
      expect.objectContaining({
        frozenAmountCredits: 50,
        actualAmountCredits: 120,
      }),
    );

    await service.settleFromUsage({
      userId: "usr_0123456789abcdef",
      frozenCredits: -10,
      actualCredits: -5,
      referenceType: "conversation_run",
      referenceId: "run_negative_clamp",
      reason: "负数钳位",
    });
    expect(creditRepo.settleCredits).toHaveBeenLastCalledWith(
      expect.objectContaining({
        frozenAmountCredits: 0,
        actualAmountCredits: 0,
      }),
    );

    await expect(
      service.adminAdjust({
        actor: adminUser,
        targetUserId: "usr_0123456789abcdef",
        deltaCredits: 0,
        reason: "零变更",
      }),
    ).rejects.toThrow();

    vi.mocked(controlRepo.findUserById).mockResolvedValueOnce(null);
    await expect(
      service.adminAdjust({
        actor: adminUser,
        targetUserId: "usr_missing_00000001",
        deltaCredits: 100,
        reason: "用户不存在",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });

    // Exact balance - frozen boundary: 200 - 100 = 100 -> -100 is allowed
    vi.mocked(creditRepo.getAccount).mockResolvedValueOnce(
      makeAccount({ balanceCredits: 200, frozenCredits: 100 }),
    );
    await service.adminAdjust({
      actor: adminUser,
      targetUserId: "usr_0123456789abcdef",
      deltaCredits: -100,
      reason: "精确扣减至冻结下限",
    });
    expect(creditRepo.adjustCredits).toHaveBeenLastCalledWith(
      expect.objectContaining({ deltaCredits: -100 }),
    );
  });
});
