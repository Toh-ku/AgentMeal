import type { OutboxEvent } from "@agent-meal/protocol";
import type { OutboxRepository } from "@agent-meal/core";
import {
  parseJsonColumn,
  toInt,
  toIsoString,
  toNullableIsoString,
} from "./mappers.js";
import type { PgTransactionManager } from "./transaction-manager.js";

const DEFAULT_CLAIM_LEASE_MS = 30_000;

interface OutboxRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  user_id: string | null;
  payload_json: unknown;
  created_at: Date | string;
  published_at: Date | string | null;
  retry_count: number;
  next_retry_at: Date | string | null;
  last_error: string | null;
}

function mapOutboxRow(row: OutboxRow): OutboxEvent {
  return {
    id: row.id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    userId: row.user_id,
    payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
    createdAt: toIsoString(row.created_at),
    publishedAt: toNullableIsoString(row.published_at),
    retryCount: toInt(row.retry_count),
    nextRetryAt: toNullableIsoString(row.next_retry_at),
    lastError: row.last_error,
  };
}

export class PgOutboxRepository implements OutboxRepository {
  private readonly claimLeaseMs: number;

  constructor(
    private readonly txManager: PgTransactionManager,
    options?: { claimLeaseMs?: number },
  ) {
    this.claimLeaseMs = options?.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
  }

  async append(
    event: Omit<
      OutboxEvent,
      "publishedAt" | "retryCount" | "nextRetryAt" | "lastError"
    >,
  ): Promise<OutboxEvent> {
    return this.txManager.withAmbientOrSystemWrite(async (client) => {
      await client.query(
        `INSERT INTO outbox_events (
           id, aggregate_type, aggregate_id, event_type, user_id,
           payload_json, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          event.id,
          event.aggregateType,
          event.aggregateId,
          event.eventType,
          event.userId,
          JSON.stringify(event.payload),
          event.createdAt,
        ],
      );
      return {
        ...event,
        publishedAt: null,
        retryCount: 0,
        nextRetryAt: null,
        lastError: null,
      };
    });
  }

  async claimPendingBatch(
    limit: number,
    nowIso: string,
  ): Promise<OutboxEvent[]> {
    const safeLimit = Math.max(1, limit);
    const leaseUntilIso = new Date(
      Date.parse(nowIso) + this.claimLeaseMs,
    ).toISOString();

    return this.txManager.withSystemTransaction(async (client) => {
      const res = await client.query<OutboxRow>(
        `WITH claimed AS (
           SELECT id
           FROM outbox_events
           WHERE published_at IS NULL
             AND (next_retry_at IS NULL OR next_retry_at <= $2)
           ORDER BY created_at ASC, id ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE outbox_events o
         SET next_retry_at = $3
         FROM claimed
         WHERE o.id = claimed.id
         RETURNING o.id, o.aggregate_type, o.aggregate_id, o.event_type,
                   o.user_id, o.payload_json, o.created_at, o.published_at,
                   o.retry_count, o.next_retry_at, o.last_error`,
        [safeLimit, nowIso, leaseUntilIso],
      );
      return res.rows
        .map(mapOutboxRow)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }

  async markPublished(id: string, publishedAt: string): Promise<void> {
    await this.txManager.withSystemClient(async (client) => {
      await client.query(
        `UPDATE outbox_events
         SET published_at = $2,
             next_retry_at = NULL,
             last_error = NULL
         WHERE id = $1`,
        [id, publishedAt],
      );
    });
  }

  async markRetryOrFailed(
    id: string,
    error: string,
    nextRetryAt: string | null,
  ): Promise<void> {
    await this.txManager.withSystemClient(async (client) => {
      await client.query(
        `UPDATE outbox_events
         SET retry_count = retry_count + 1,
             last_error = $2,
             next_retry_at = $3
         WHERE id = $1`,
        [id, error, nextRetryAt],
      );
    });
  }
}
