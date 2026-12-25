import crypto from "node:crypto";
import type { CreditAccount, CreditLedgerEntry } from "@agent-meal/protocol";
import { AppError, type CreditRepository } from "@agent-meal/core";
import { toInt, toIsoString } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface CreditAccountRow {
  user_id: string;
  balance_credits: string | number;
  frozen_credits: string | number;
  total_granted_credits: string | number;
  total_consumed_credits: string | number;
  updated_at: Date | string;
}

interface CreditLedgerRow {
  id: string;
  user_id: string;
  type: CreditLedgerEntry["type"];
  amount_credits: string | number;
  balance_after: string | number;
  frozen_after: string | number;
  reference_type: string | null;
  reference_id: string | null;
  reason: string | null;
  created_by_user_id: string | null;
  created_at: Date | string;
}

function nextLedgerId(): string {
  return `cled_${crypto.randomBytes(8).toString("hex")}`;
}

function mapCreditAccountRow(row: CreditAccountRow): CreditAccount {
  return {
    userId: row.user_id,
    balanceCredits: toInt(row.balance_credits),
    frozenCredits: toInt(row.frozen_credits),
    totalGrantedCredits: toInt(row.total_granted_credits),
    totalConsumedCredits: toInt(row.total_consumed_credits),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapCreditLedgerRow(row: CreditLedgerRow): CreditLedgerEntry {
  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    amountCredits: toInt(row.amount_credits),
    balanceAfter: toInt(row.balance_after),
    frozenAfter: toInt(row.frozen_after),
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    reason: row.reason,
    createdByUserId: row.created_by_user_id,
    createdAt: toIsoString(row.created_at),
  };
}

export class PgCreditRepository implements CreditRepository {
  constructor(private readonly txManager: PgTransactionManager) {}

  async ensureAccount(
    userId: string,
    initialCredits: number,
    nowIso: string,
  ): Promise<CreditAccount> {
    const safeUserId = assertSafeUserId(userId);
    const safeInitial = Math.max(0, Math.trunc(initialCredits));

    return this.txManager.withSystemTransaction(async (client) => {
      const inserted = await client.query<CreditAccountRow>(
        `INSERT INTO credit_accounts (
           user_id, balance_credits, frozen_credits,
           total_granted_credits, total_consumed_credits, updated_at
         )
         VALUES ($1, $2, 0, $2, 0, $3)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id, balance_credits, frozen_credits,
                   total_granted_credits, total_consumed_credits, updated_at`,
        [safeUserId, safeInitial, nowIso],
      );

      if (inserted.rows[0]) {
        await client.query(
          `INSERT INTO credit_ledger (
             id, user_id, type, amount_credits, balance_after, frozen_after,
             reference_type, reference_id, reason, created_by_user_id, created_at
           )
           VALUES ($1, $2, 'initial_grant', $3, $3, 0, 'account_init', $2, '新用户初始额度赠送', NULL, $4)`,
          [nextLedgerId(), safeUserId, safeInitial, nowIso],
        );
        return mapCreditAccountRow(inserted.rows[0]);
      }

      const existing = await client.query<CreditAccountRow>(
        `SELECT user_id, balance_credits, frozen_credits,
                total_granted_credits, total_consumed_credits, updated_at
         FROM credit_accounts
         WHERE user_id = $1`,
        [safeUserId],
      );
      return mapCreditAccountRow(existing.rows[0]!);
    });
  }

  async getAccount(userId: string): Promise<CreditAccount | null> {
    const safeUserId = assertSafeUserId(userId);
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<CreditAccountRow>(
        `SELECT user_id, balance_credits, frozen_credits,
                total_granted_credits, total_consumed_credits, updated_at
         FROM credit_accounts
         WHERE user_id = $1`,
        [safeUserId],
      );
      return res.rows[0] ? mapCreditAccountRow(res.rows[0]) : null;
    });
  }

  async listLedger(userId: string, limit = 20): Promise<CreditLedgerEntry[]> {
    const safeUserId = assertSafeUserId(userId);
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<CreditLedgerRow>(
        `SELECT id, user_id, type, amount_credits, balance_after, frozen_after,
                reference_type, reference_id, reason, created_by_user_id, created_at
         FROM credit_ledger
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [safeUserId, Math.max(1, limit)],
      );
      return res.rows.map(mapCreditLedgerRow);
    });
  }

  async freezeCredits(params: {
    userId: string;
    amountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    const safeUserId = assertSafeUserId(params.userId);
    const amount = Math.max(0, Math.trunc(params.amountCredits));

    return this.txManager.withSystemTransaction(async (client) => {
      const accRes = await client.query<CreditAccountRow>(
        `SELECT user_id, balance_credits, frozen_credits,
                total_granted_credits, total_consumed_credits, updated_at
         FROM credit_accounts
         WHERE user_id = $1
         FOR UPDATE`,
        [safeUserId],
      );
      if (!accRes.rows[0]) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到用户额度账户: ${safeUserId}`,
          statusCode: 404,
        });
      }
      const acc = mapCreditAccountRow(accRes.rows[0]);

      const existingLedgerRes = await client.query<CreditLedgerRow>(
        `SELECT id, user_id, type, amount_credits, balance_after, frozen_after,
                reference_type, reference_id, reason, created_by_user_id, created_at
         FROM credit_ledger
         WHERE user_id = $1
           AND reference_type = $2
           AND reference_id = $3
           AND type = 'freeze'`,
        [safeUserId, params.referenceType, params.referenceId],
      );
      if (existingLedgerRes.rows[0]) {
        return {
          account: acc,
          ledgerEntry: mapCreditLedgerRow(existingLedgerRes.rows[0]),
        };
      }

      const available = acc.balanceCredits - acc.frozenCredits;
      if (available < amount) {
        throw new AppError({
          code: "INSUFFICIENT_CREDITS",
          message: `账号可用额度不足（当前可用 ${available} 积分，本次需预冻结 ${amount} 积分），请联系管理员充值额度。`,
          statusCode: 402,
          retryable: false,
          details: {
            availableCredits: available,
            requiredCredits: amount,
            balanceCredits: acc.balanceCredits,
            frozenCredits: acc.frozenCredits,
          },
        });
      }

      const nextFrozen = acc.frozenCredits + amount;
      const updatedAccRes = await client.query<CreditAccountRow>(
        `UPDATE credit_accounts
         SET frozen_credits = $2,
             updated_at = $3
         WHERE user_id = $1
         RETURNING user_id, balance_credits, frozen_credits,
                   total_granted_credits, total_consumed_credits, updated_at`,
        [safeUserId, nextFrozen, params.nowIso],
      );

      const ledgerRes = await client.query<CreditLedgerRow>(
        `INSERT INTO credit_ledger (
           id, user_id, type, amount_credits, balance_after, frozen_after,
           reference_type, reference_id, reason, created_by_user_id, created_at
         )
         VALUES ($1, $2, 'freeze', $3, $4, $5, $6, $7, $8, NULL, $9)
         RETURNING id, user_id, type, amount_credits, balance_after, frozen_after,
                   reference_type, reference_id, reason, created_by_user_id, created_at`,
        [
          nextLedgerId(),
          safeUserId,
          -amount,
          acc.balanceCredits,
          nextFrozen,
          params.referenceType,
          params.referenceId,
          params.reason,
          params.nowIso,
        ],
      );

      return {
        account: mapCreditAccountRow(updatedAccRes.rows[0]!),
        ledgerEntry: mapCreditLedgerRow(ledgerRes.rows[0]!),
      };
    });
  }

  async settleCredits(params: {
    userId: string;
    frozenAmountCredits: number;
    actualAmountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    const safeUserId = assertSafeUserId(params.userId);
    const requestedFrozen = Math.max(0, Math.trunc(params.frozenAmountCredits));
    const requestedActual = Math.max(0, Math.trunc(params.actualAmountCredits));

    return this.txManager.withSystemTransaction(async (client) => {
      const accRes = await client.query<CreditAccountRow>(
        `SELECT user_id, balance_credits, frozen_credits,
                total_granted_credits, total_consumed_credits, updated_at
         FROM credit_accounts
         WHERE user_id = $1
         FOR UPDATE`,
        [safeUserId],
      );
      if (!accRes.rows[0]) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到用户额度账户: ${safeUserId}`,
          statusCode: 404,
        });
      }
      const acc = mapCreditAccountRow(accRes.rows[0]);

      const existingLedgerRes = await client.query<CreditLedgerRow>(
        `SELECT id, user_id, type, amount_credits, balance_after, frozen_after,
                reference_type, reference_id, reason, created_by_user_id, created_at
         FROM credit_ledger
         WHERE user_id = $1
           AND reference_type = $2
           AND reference_id = $3
           AND type IN ('settle', 'refund')
         ORDER BY created_at DESC
         LIMIT 1`,
        [safeUserId, params.referenceType, params.referenceId],
      );
      if (existingLedgerRes.rows[0]) {
        return {
          account: acc,
          ledgerEntry: mapCreditLedgerRow(existingLedgerRes.rows[0]),
        };
      }

      const frozenToRelease = Math.min(acc.frozenCredits, requestedFrozen);
      const nextFrozen = acc.frozenCredits - frozenToRelease;
      const maxDeductible = Math.max(0, acc.balanceCredits - nextFrozen);
      const actualDeducted = Math.min(maxDeductible, requestedActual);
      const nextBalance = acc.balanceCredits - actualDeducted;
      const nextConsumed = acc.totalConsumedCredits + actualDeducted;

      const updatedAccRes = await client.query<CreditAccountRow>(
        `UPDATE credit_accounts
         SET balance_credits = $2,
             frozen_credits = $3,
             total_consumed_credits = $4,
             updated_at = $5
         WHERE user_id = $1
         RETURNING user_id, balance_credits, frozen_credits,
                   total_granted_credits, total_consumed_credits, updated_at`,
        [safeUserId, nextBalance, nextFrozen, nextConsumed, params.nowIso],
      );

      const ledgerRes = await client.query<CreditLedgerRow>(
        `INSERT INTO credit_ledger (
           id, user_id, type, amount_credits, balance_after, frozen_after,
           reference_type, reference_id, reason, created_by_user_id, created_at
         )
         VALUES ($1, $2, 'settle', $3, $4, $5, $6, $7, $8, NULL, $9)
         RETURNING id, user_id, type, amount_credits, balance_after, frozen_after,
                   reference_type, reference_id, reason, created_by_user_id, created_at`,
        [
          nextLedgerId(),
          safeUserId,
          -actualDeducted,
          nextBalance,
          nextFrozen,
          params.referenceType,
          params.referenceId,
          params.reason,
          params.nowIso,
        ],
      );

      return {
        account: mapCreditAccountRow(updatedAccRes.rows[0]!),
        ledgerEntry: mapCreditLedgerRow(ledgerRes.rows[0]!),
      };
    });
  }

  async refundFrozenCredits(params: {
    userId: string;
    frozenAmountCredits: number;
    referenceType: string;
    referenceId: string;
    reason: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    const safeUserId = assertSafeUserId(params.userId);
    const requestedFrozen = Math.max(0, Math.trunc(params.frozenAmountCredits));

    return this.txManager.withSystemTransaction(async (client) => {
      const accRes = await client.query<CreditAccountRow>(
        `SELECT user_id, balance_credits, frozen_credits,
                total_granted_credits, total_consumed_credits, updated_at
         FROM credit_accounts
         WHERE user_id = $1
         FOR UPDATE`,
        [safeUserId],
      );
      if (!accRes.rows[0]) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到用户额度账户: ${safeUserId}`,
          statusCode: 404,
        });
      }
      const acc = mapCreditAccountRow(accRes.rows[0]);

      const existingLedgerRes = await client.query<CreditLedgerRow>(
        `SELECT id, user_id, type, amount_credits, balance_after, frozen_after,
                reference_type, reference_id, reason, created_by_user_id, created_at
         FROM credit_ledger
         WHERE user_id = $1
           AND reference_type = $2
           AND reference_id = $3
           AND type IN ('refund', 'settle')
         ORDER BY created_at DESC
         LIMIT 1`,
        [safeUserId, params.referenceType, params.referenceId],
      );
      if (existingLedgerRes.rows[0]) {
        return {
          account: acc,
          ledgerEntry: mapCreditLedgerRow(existingLedgerRes.rows[0]),
        };
      }

      const frozenToRelease = Math.min(acc.frozenCredits, requestedFrozen);
      const nextFrozen = acc.frozenCredits - frozenToRelease;

      const updatedAccRes = await client.query<CreditAccountRow>(
        `UPDATE credit_accounts
         SET frozen_credits = $2,
             updated_at = $3
         WHERE user_id = $1
         RETURNING user_id, balance_credits, frozen_credits,
                   total_granted_credits, total_consumed_credits, updated_at`,
        [safeUserId, nextFrozen, params.nowIso],
      );

      const ledgerRes = await client.query<CreditLedgerRow>(
        `INSERT INTO credit_ledger (
           id, user_id, type, amount_credits, balance_after, frozen_after,
           reference_type, reference_id, reason, created_by_user_id, created_at
         )
         VALUES ($1, $2, 'refund', 0, $3, $4, $5, $6, $7, NULL, $8)
         RETURNING id, user_id, type, amount_credits, balance_after, frozen_after,
                   reference_type, reference_id, reason, created_by_user_id, created_at`,
        [
          nextLedgerId(),
          safeUserId,
          acc.balanceCredits,
          nextFrozen,
          params.referenceType,
          params.referenceId,
          params.reason,
          params.nowIso,
        ],
      );

      return {
        account: mapCreditAccountRow(updatedAccRes.rows[0]!),
        ledgerEntry: mapCreditLedgerRow(ledgerRes.rows[0]!),
      };
    });
  }

  async adjustCredits(params: {
    userId: string;
    deltaCredits: number;
    reason: string;
    adminUserId: string;
    nowIso: string;
  }): Promise<{ account: CreditAccount; ledgerEntry: CreditLedgerEntry }> {
    const safeUserId = assertSafeUserId(params.userId);
    const delta = Math.trunc(params.deltaCredits);

    return this.txManager.withSystemTransaction(async (client) => {
      const accRes = await client.query<CreditAccountRow>(
        `SELECT user_id, balance_credits, frozen_credits,
                total_granted_credits, total_consumed_credits, updated_at
         FROM credit_accounts
         WHERE user_id = $1
         FOR UPDATE`,
        [safeUserId],
      );
      if (!accRes.rows[0]) {
        throw new AppError({
          code: "NOT_FOUND",
          message: `未找到用户额度账户: ${safeUserId}`,
          statusCode: 404,
        });
      }
      const acc = mapCreditAccountRow(accRes.rows[0]);
      const nextBalance = acc.balanceCredits + delta;
      if (nextBalance < acc.frozenCredits) {
        throw new AppError({
          code: "CONFLICT",
          message: `调整后余额（${nextBalance}）不能小于当前冻结额度（${acc.frozenCredits}）。`,
          statusCode: 409,
        });
      }
      const nextGranted = acc.totalGrantedCredits + (delta > 0 ? delta : 0);

      const updatedAccRes = await client.query<CreditAccountRow>(
        `UPDATE credit_accounts
         SET balance_credits = $2,
             total_granted_credits = $3,
             updated_at = $4
         WHERE user_id = $1
         RETURNING user_id, balance_credits, frozen_credits,
                   total_granted_credits, total_consumed_credits, updated_at`,
        [safeUserId, nextBalance, nextGranted, params.nowIso],
      );

      const ledgerRes = await client.query<CreditLedgerRow>(
        `INSERT INTO credit_ledger (
           id, user_id, type, amount_credits, balance_after, frozen_after,
           reference_type, reference_id, reason, created_by_user_id, created_at
         )
         VALUES ($1, $2, 'admin_adjust', $3, $4, $5, NULL, NULL, $6, $7, $8)
         RETURNING id, user_id, type, amount_credits, balance_after, frozen_after,
                   reference_type, reference_id, reason, created_by_user_id, created_at`,
        [
          nextLedgerId(),
          safeUserId,
          delta,
          nextBalance,
          acc.frozenCredits,
          params.reason,
          params.adminUserId,
          params.nowIso,
        ],
      );

      return {
        account: mapCreditAccountRow(updatedAccRes.rows[0]!),
        ledgerEntry: mapCreditLedgerRow(ledgerRes.rows[0]!),
      };
    });
  }

  async sumTotalConsumedCredits(): Promise<number> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ total: string }>(
        `SELECT COALESCE(SUM(total_consumed_credits), 0) AS total
         FROM credit_accounts`,
      );
      return toInt(res.rows[0]!.total);
    });
  }
}
