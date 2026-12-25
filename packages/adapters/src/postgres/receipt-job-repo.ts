import type { PoolClient } from "pg";
import type { ReceiptJob, ReceiptPipelineStage } from "@agent-meal/protocol";
import type { ReceiptJobRepository } from "@agent-meal/core";
import {
  parseJsonColumn,
  toIsoString,
  toNullableIsoString,
} from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface ReceiptJobRow {
  id: string;
  user_id: string;
  source_type: ReceiptJob["sourceType"];
  object_keys_json: unknown;
  status: ReceiptJob["status"];
  draft_id: string | null;
  current_stage: ReceiptPipelineStage | null;
  current_operator: string | null;
  error_code: string | null;
  error_message: string | null;
  credit_reservation_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  completed_at: Date | string | null;
}

function mapReceiptJobRow(row: ReceiptJobRow): ReceiptJob {
  return {
    id: row.id,
    userId: row.user_id,
    sourceType: row.source_type,
    objectKeys: parseJsonColumn<string[]>(row.object_keys_json, []),
    status: row.status,
    draftId: row.draft_id,
    currentStage: row.current_stage,
    currentOperator: row.current_operator,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    creditReservationId: row.credit_reservation_id,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    completedAt: toNullableIsoString(row.completed_at),
  };
}

export class PgReceiptJobRepository implements ReceiptJobRepository {
  private readonly scopedUserId: string | null;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId?: string | null,
  ) {
    this.scopedUserId = userId ? assertSafeUserId(userId) : null;
  }

  private withRead<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (this.scopedUserId) {
      return this.txManager.withTenantRead(this.scopedUserId, fn);
    }
    return this.txManager.withSystemClient(fn);
  }

  private withWrite<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (this.scopedUserId) {
      return this.txManager.withTenantWrite(this.scopedUserId, fn);
    }
    return this.txManager.withSystemTransaction(fn);
  }

  async create(job: ReceiptJob): Promise<ReceiptJob> {
    const userId = this.scopedUserId ?? assertSafeUserId(job.userId);
    return this.withWrite(async (client) => {
      const res = await client.query<ReceiptJobRow>(
        `INSERT INTO receipt_jobs (
           id, user_id, source_type, object_keys_json, status, draft_id,
           current_stage, current_operator, error_code, error_message,
           credit_reservation_id, created_at, updated_at, completed_at
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                   current_stage, current_operator, error_code, error_message,
                   credit_reservation_id, created_at, updated_at, completed_at`,
        [
          job.id,
          userId,
          job.sourceType,
          JSON.stringify(job.objectKeys),
          job.status,
          job.draftId,
          job.currentStage,
          job.currentOperator,
          job.errorCode,
          job.errorMessage,
          job.creditReservationId,
          job.createdAt,
          job.updatedAt,
          job.completedAt,
        ],
      );
      return mapReceiptJobRow(res.rows[0]!);
    });
  }

  async findById(id: string): Promise<ReceiptJob | null> {
    return this.withRead(async (client) => {
      const res = this.scopedUserId
        ? await client.query<ReceiptJobRow>(
            `SELECT id, user_id, source_type, object_keys_json, status, draft_id,
                    current_stage, current_operator, error_code, error_message,
                    credit_reservation_id, created_at, updated_at, completed_at
             FROM receipt_jobs
             WHERE user_id = $1 AND id = $2`,
            [this.scopedUserId, id],
          )
        : await client.query<ReceiptJobRow>(
            `SELECT id, user_id, source_type, object_keys_json, status, draft_id,
                    current_stage, current_operator, error_code, error_message,
                    credit_reservation_id, created_at, updated_at, completed_at
             FROM receipt_jobs
             WHERE id = $1`,
            [id],
          );
      return res.rows[0] ? mapReceiptJobRow(res.rows[0]) : null;
    });
  }

  async claimForProcessing(
    id: string,
    updatedAt: string,
  ): Promise<ReceiptJob | null> {
    return this.withWrite(async (client) => {
      const res = this.scopedUserId
        ? await client.query<ReceiptJobRow>(
            `UPDATE receipt_jobs
             SET status = 'processing', updated_at = $3
             WHERE user_id = $1 AND id = $2 AND status = 'queued'
             RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                       current_stage, current_operator, error_code, error_message,
                       credit_reservation_id, created_at, updated_at, completed_at`,
            [this.scopedUserId, id, updatedAt],
          )
        : await client.query<ReceiptJobRow>(
            `UPDATE receipt_jobs
             SET status = 'processing', updated_at = $2
             WHERE id = $1 AND status = 'queued'
             RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                       current_stage, current_operator, error_code, error_message,
                       credit_reservation_id, created_at, updated_at, completed_at`,
            [id, updatedAt],
          );
      return res.rows[0] ? mapReceiptJobRow(res.rows[0]) : null;
    });
  }

  async updateProgress(
    id: string,
    stage: ReceiptPipelineStage,
    operator: string,
    updatedAt: string,
  ): Promise<void> {
    await this.withWrite(async (client) => {
      if (this.scopedUserId) {
        await client.query(
          `UPDATE receipt_jobs
           SET current_stage = $3, current_operator = $4, updated_at = $5
           WHERE user_id = $1 AND id = $2 AND status = 'processing'`,
          [this.scopedUserId, id, stage, operator, updatedAt],
        );
      } else {
        await client.query(
          `UPDATE receipt_jobs
           SET current_stage = $2, current_operator = $3, updated_at = $4
           WHERE id = $1 AND status = 'processing'`,
          [id, stage, operator, updatedAt],
        );
      }
    });
  }

  async markSucceeded(
    id: string,
    draftId: string,
    completedAt: string,
  ): Promise<ReceiptJob | null> {
    return this.withWrite(async (client) => {
      const res = this.scopedUserId
        ? await client.query<ReceiptJobRow>(
            `UPDATE receipt_jobs
             SET status = 'succeeded',
                 draft_id = $3,
                 updated_at = $4,
                 completed_at = $4
             WHERE user_id = $1 AND id = $2 AND status IN ('queued', 'processing')
             RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                       current_stage, current_operator, error_code, error_message,
                       credit_reservation_id, created_at, updated_at, completed_at`,
            [this.scopedUserId, id, draftId, completedAt],
          )
        : await client.query<ReceiptJobRow>(
            `UPDATE receipt_jobs
             SET status = 'succeeded',
                 draft_id = $2,
                 updated_at = $3,
                 completed_at = $3
             WHERE id = $1 AND status IN ('queued', 'processing')
             RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                       current_stage, current_operator, error_code, error_message,
                       credit_reservation_id, created_at, updated_at, completed_at`,
            [id, draftId, completedAt],
          );
      return res.rows[0] ? mapReceiptJobRow(res.rows[0]) : null;
    });
  }

  async markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    completedAt: string,
  ): Promise<ReceiptJob | null> {
    return this.withWrite(async (client) => {
      const res = this.scopedUserId
        ? await client.query<ReceiptJobRow>(
            `UPDATE receipt_jobs
             SET status = 'failed',
                 error_code = $3,
                 error_message = $4,
                 updated_at = $5,
                 completed_at = $5
             WHERE user_id = $1 AND id = $2 AND status IN ('queued', 'processing')
             RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                       current_stage, current_operator, error_code, error_message,
                       credit_reservation_id, created_at, updated_at, completed_at`,
            [this.scopedUserId, id, errorCode, errorMessage, completedAt],
          )
        : await client.query<ReceiptJobRow>(
            `UPDATE receipt_jobs
             SET status = 'failed',
                 error_code = $2,
                 error_message = $3,
                 updated_at = $4,
                 completed_at = $4
             WHERE id = $1 AND status IN ('queued', 'processing')
             RETURNING id, user_id, source_type, object_keys_json, status, draft_id,
                       current_stage, current_operator, error_code, error_message,
                       credit_reservation_id, created_at, updated_at, completed_at`,
            [id, errorCode, errorMessage, completedAt],
          );
      return res.rows[0] ? mapReceiptJobRow(res.rows[0]) : null;
    });
  }

  async claimStaleJobs(
    staleBeforeIso: string,
    limit: number,
  ): Promise<ReceiptJob[]> {
    return this.txManager.withSystemTransaction(async (client) => {
      const res = await client.query<ReceiptJobRow>(
        `SELECT id, user_id, source_type, object_keys_json, status, draft_id,
                current_stage, current_operator, error_code, error_message,
                credit_reservation_id, created_at, updated_at, completed_at
         FROM receipt_jobs
         WHERE status IN ('queued', 'processing')
           AND updated_at < $1
         ORDER BY updated_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [staleBeforeIso, Math.max(1, limit)],
      );
      return res.rows.map(mapReceiptJobRow);
    });
  }
}
