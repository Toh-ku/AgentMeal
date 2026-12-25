import {
  AdminAdjustCreditsInputSchema,
  type CreditAccount,
  type CreditAccountView,
  type CreditLedgerEntry,
  type UserAccount,
} from "@agent-meal/protocol";
import { AppError } from "../errors.js";
import {
  runInOptionalTx,
  type Clock,
  type ControlRepository,
  type CreditRepository,
  type IdGenerator,
  type TransactionManager,
} from "../ports/index.js";
import { redact } from "../security/redact.js";

export const DEFAULT_INITIAL_CREDITS = 10_000;
export const CHAT_ESTIMATED_FREEZE_CREDITS = 50;
export const VISION_ESTIMATED_FREEZE_CREDITS = 100;
export const CREDITS_PER_USD = 100_000;

export function computeCreditsFromCostUsd(costUsd: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) {
    return 0;
  }
  return Math.max(1, Math.ceil(costUsd * CREDITS_PER_USD));
}

export interface CreditFreezeResult {
  reservationId: string;
  frozenCredits: number;
  account: CreditAccount;
  ledgerEntry: CreditLedgerEntry;
}

export class CreditService {
  private readonly defaultInitialCredits: number;

  constructor(
    private readonly creditRepo: CreditRepository,
    private readonly controlRepo: ControlRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly tx?: TransactionManager,
    options?: { defaultInitialCredits?: number },
  ) {
    this.defaultInitialCredits =
      options?.defaultInitialCredits ?? DEFAULT_INITIAL_CREDITS;
  }

  async grantInitialCredits(userId: string): Promise<CreditAccount> {
    const nowIso = this.clock.now().toISOString();
    return runInOptionalTx(this.tx, () =>
      this.creditRepo.ensureAccount(userId, this.defaultInitialCredits, nowIso),
    );
  }

  async getAccountView(
    userId: string,
    ledgerLimit = 20,
  ): Promise<CreditAccountView> {
    const nowIso = this.clock.now().toISOString();
    const account =
      (await this.creditRepo.getAccount(userId)) ??
      (await this.creditRepo.ensureAccount(
        userId,
        this.defaultInitialCredits,
        nowIso,
      ));
    const recentLedger = await this.creditRepo.listLedger(userId, ledgerLimit);
    return { account, recentLedger };
  }

  async freezeForChat(
    userId: string,
    runId: string,
  ): Promise<CreditFreezeResult> {
    return this.freezeCredits({
      userId,
      amountCredits: CHAT_ESTIMATED_FREEZE_CREDITS,
      referenceType: "conversation_run",
      referenceId: runId,
      reason: "对话推理预冻结额度",
    });
  }

  async freezeForVision(
    userId: string,
    jobId: string,
  ): Promise<CreditFreezeResult> {
    return this.freezeCredits({
      userId,
      amountCredits: VISION_ESTIMATED_FREEZE_CREDITS,
      referenceType: "receipt_job",
      referenceId: jobId,
      reason: "小票识别任务预冻结额度",
    });
  }

  private async freezeCredits(params: {
    userId: string;
    amountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
  }): Promise<CreditFreezeResult> {
    const nowIso = this.clock.now().toISOString();

    return runInOptionalTx(this.tx, async () => {
      const account =
        (await this.creditRepo.getAccount(params.userId)) ??
        (await this.creditRepo.ensureAccount(
          params.userId,
          this.defaultInitialCredits,
          nowIso,
        ));
      const available = account.balanceCredits - account.frozenCredits;
      if (available < params.amountCredits) {
        throw new AppError({
          code: "INSUFFICIENT_CREDITS",
          message: `账号可用额度不足（当前可用 ${available} 积分，本次需预冻结 ${params.amountCredits} 积分），请联系管理员充值额度。`,
          statusCode: 402,
          retryable: false,
          details: {
            availableCredits: available,
            requiredCredits: params.amountCredits,
            balanceCredits: account.balanceCredits,
            frozenCredits: account.frozenCredits,
          },
        });
      }

      const result = await this.creditRepo.freezeCredits({
        userId: params.userId,
        amountCredits: params.amountCredits,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        reason: params.reason,
        nowIso,
      });

      return {
        reservationId: result.ledgerEntry.id,
        frozenCredits: params.amountCredits,
        account: result.account,
        ledgerEntry: result.ledgerEntry,
      };
    });
  }

  async settleFromUsage(params: {
    userId: string;
    frozenCredits: number;
    actualCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    if (
      !Number.isFinite(params.frozenCredits) ||
      !Number.isFinite(params.actualCredits)
    ) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "结算积分参数必须为有效有限数字。",
        statusCode: 400,
        retryable: false,
      });
    }
    const frozenAmountCredits = Math.max(0, Math.trunc(params.frozenCredits));
    const actualAmountCredits = Math.max(0, Math.trunc(params.actualCredits));
    const nowIso = this.clock.now().toISOString();

    return runInOptionalTx(this.tx, () =>
      this.creditRepo.settleCredits({
        userId: params.userId,
        frozenAmountCredits,
        actualAmountCredits,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        reason: params.reason,
        nowIso,
      }),
    );
  }

  async refundOnFailureOrCacheHit(params: {
    userId: string;
    frozenCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    if (!Number.isFinite(params.frozenCredits)) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "退还冻结积分参数必须为有效有限数字。",
        statusCode: 400,
        retryable: false,
      });
    }
    const frozenAmountCredits = Math.max(0, Math.trunc(params.frozenCredits));
    const nowIso = this.clock.now().toISOString();

    return runInOptionalTx(this.tx, () =>
      this.creditRepo.refundFrozenCredits({
        userId: params.userId,
        frozenAmountCredits,
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        reason: params.reason,
        nowIso,
      }),
    );
  }

  async adminAdjust(params: {
    actor: UserAccount;
    targetUserId: string;
    deltaCredits: number;
    reason: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    if (params.actor.role !== "admin") {
      throw new AppError({
        code: "FORBIDDEN",
        message: "仅管理员可执行额度调整操作。",
        statusCode: 403,
      });
    }

    const input = AdminAdjustCreditsInputSchema.parse({
      deltaCredits: params.deltaCredits,
      reason: params.reason,
    });
    const nowIso = this.clock.now().toISOString();

    return runInOptionalTx(this.tx, async () => {
      const targetUser = await this.controlRepo.findUserById(
        params.targetUserId,
      );
      if (!targetUser) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到用户: ${params.targetUserId}`,
          statusCode: 404,
        });
      }

      const existingAccount =
        (await this.creditRepo.getAccount(params.targetUserId)) ??
        (await this.creditRepo.ensureAccount(
          params.targetUserId,
          this.defaultInitialCredits,
          nowIso,
        ));

      const nextBalance = existingAccount.balanceCredits + input.deltaCredits;
      if (nextBalance < existingAccount.frozenCredits) {
        throw new AppError({
          code: "CONFLICT",
          message: `调整后余额（${nextBalance}）不能小于当前冻结额度（${existingAccount.frozenCredits}）。`,
          statusCode: 409,
        });
      }

      const adjusted = await this.creditRepo.adjustCredits({
        userId: params.targetUserId,
        deltaCredits: input.deltaCredits,
        reason: input.reason,
        adminUserId: params.actor.id,
        nowIso,
      });

      await this.controlRepo.appendAdminAudit({
        id: this.ids.nextId("aaud"),
        eventType: "admin.credits_adjusted",
        actor: "user",
        entityType: "CreditAccount",
        entityId: params.targetUserId,
        payload: redact({
          adminId: params.actor.id,
          deltaCredits: input.deltaCredits,
          balanceAfter: adjusted.account.balanceCredits,
          reason: input.reason,
        }),
        createdAt: nowIso,
      });

      return adjusted;
    });
  }
}
