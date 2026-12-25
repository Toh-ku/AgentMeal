import type { LlmUsageLedger } from "@agent-meal/protocol";
import type { LlmUsageLedgerRepository } from "@agent-meal/core";
import { toInt, toIsoString, toNullableInt, toNumber } from "./mappers.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface LlmUsageRow {
  id: string;
  request_id: string;
  correlation_id: string | null;
  trace_id: string;
  user_id: string;
  operation: LlmUsageLedger["operation"];
  provider: string;
  model: string;
  fallback_used: boolean;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  ttft_ms: number | null;
  duration_ms: number;
  cost_usd: string | number;
  credits_charged: string | number;
  status: LlmUsageLedger["status"];
  error_code: string | null;
  created_at: Date | string;
}

function mapLlmUsageRow(row: LlmUsageRow): LlmUsageLedger {
  return {
    id: row.id,
    requestId: row.request_id,
    correlationId: row.correlation_id,
    traceId: row.trace_id,
    userId: row.user_id,
    operation: row.operation,
    provider: row.provider,
    model: row.model,
    fallbackUsed: row.fallback_used,
    inputTokens: toInt(row.input_tokens),
    outputTokens: toInt(row.output_tokens),
    cacheReadTokens: toInt(row.cache_read_tokens),
    ttftMs: toNullableInt(row.ttft_ms),
    durationMs: toInt(row.duration_ms),
    costUsd: toNumber(row.cost_usd),
    creditsCharged: toInt(row.credits_charged),
    status: row.status,
    errorCode: row.error_code,
    createdAt: toIsoString(row.created_at),
  };
}

export class PgLlmUsageLedgerRepository implements LlmUsageLedgerRepository {
  constructor(private readonly txManager: PgTransactionManager) {}

  async record(entry: LlmUsageLedger): Promise<LlmUsageLedger> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<LlmUsageRow>(
        `INSERT INTO llm_usage_ledger (
           id, request_id, correlation_id, trace_id, user_id, operation,
           provider, model, fallback_used, input_tokens, output_tokens,
           cache_read_tokens, ttft_ms, duration_ms, cost_usd, credits_charged,
           status, error_code, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         RETURNING id, request_id, correlation_id, trace_id, user_id, operation,
                   provider, model, fallback_used, input_tokens, output_tokens,
                   cache_read_tokens, ttft_ms, duration_ms, cost_usd, credits_charged,
                   status, error_code, created_at`,
        [
          entry.id,
          entry.requestId,
          entry.correlationId,
          entry.traceId,
          entry.userId,
          entry.operation,
          entry.provider,
          entry.model,
          entry.fallbackUsed,
          entry.inputTokens,
          entry.outputTokens,
          entry.cacheReadTokens,
          entry.ttftMs,
          entry.durationMs,
          entry.costUsd,
          entry.creditsCharged,
          entry.status,
          entry.errorCode,
          entry.createdAt,
        ],
      );
      return mapLlmUsageRow(res.rows[0]!);
    });
  }

  async sumCreditsByCorrelationId(correlationId: string): Promise<number> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ total: string }>(
        `SELECT COALESCE(SUM(credits_charged), 0) AS total
         FROM llm_usage_ledger
         WHERE correlation_id = $1`,
        [correlationId],
      );
      return toInt(res.rows[0]!.total);
    });
  }
}
