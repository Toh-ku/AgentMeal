import type { PendingAction, PendingActionStatus } from "@agent-meal/protocol";
import type { PendingActionRepository } from "@agent-meal/core";
import {
  parseJsonColumn,
  toIsoString,
  toNullableIsoString,
} from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface PendingActionRow {
  id: string;
  user_id: string;
  conversation_id: string;
  action_type: PendingAction["actionType"];
  status: PendingActionStatus;
  title: string;
  payload_json: unknown;
  result_json: unknown;
  created_at: Date | string;
  expires_at: Date | string;
  decided_at: Date | string | null;
}

function mapPendingActionRow(row: PendingActionRow): PendingAction {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    actionType: row.action_type,
    status: row.status,
    title: row.title,
    payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
    result: parseJsonColumn<Record<string, unknown> | null>(
      row.result_json,
      null,
    ),
    createdAt: toIsoString(row.created_at),
    expiresAt: toIsoString(row.expires_at),
    decidedAt: toNullableIsoString(row.decided_at),
  };
}

export class PgPendingActionRepository implements PendingActionRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async create(action: PendingAction): Promise<PendingAction> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<PendingActionRow>(
        `INSERT INTO pending_actions (
           id, user_id, conversation_id, action_type, status, title,
           payload_json, result_json, created_at, expires_at, decided_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)
         RETURNING id, user_id, conversation_id, action_type, status, title,
                   payload_json, result_json, created_at, expires_at, decided_at`,
        [
          action.id,
          this.userId,
          action.conversationId,
          action.actionType,
          action.status,
          action.title,
          JSON.stringify(action.payload),
          action.result !== null ? JSON.stringify(action.result) : null,
          action.createdAt,
          action.expiresAt,
          action.decidedAt,
        ],
      );
      return mapPendingActionRow(res.rows[0]!);
    });
  }

  async findById(id: string): Promise<PendingAction | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<PendingActionRow>(
        `SELECT id, user_id, conversation_id, action_type, status, title,
                payload_json, result_json, created_at, expires_at, decided_at
         FROM pending_actions
         WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return res.rows[0] ? mapPendingActionRow(res.rows[0]) : null;
    });
  }

  async listByConversation(
    conversationId: string,
    status?: PendingActionStatus,
  ): Promise<PendingAction[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const params: unknown[] = [this.userId, conversationId];
      let statusClause = "";
      if (status) {
        params.push(status);
        statusClause = `AND status = $${params.length}`;
      }

      const res = await client.query<PendingActionRow>(
        `SELECT id, user_id, conversation_id, action_type, status, title,
                payload_json, result_json, created_at, expires_at, decided_at
         FROM pending_actions
         WHERE user_id = $1 AND conversation_id = $2 ${statusClause}
         ORDER BY created_at DESC, id DESC`,
        params,
      );
      return res.rows.map(mapPendingActionRow);
    });
  }

  async update(action: PendingAction): Promise<PendingAction> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<PendingActionRow>(
        `UPDATE pending_actions
         SET status = $3,
             title = $4,
             payload_json = $5::jsonb,
             result_json = $6::jsonb,
             expires_at = $7,
             decided_at = $8
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, conversation_id, action_type, status, title,
                   payload_json, result_json, created_at, expires_at, decided_at`,
        [
          this.userId,
          action.id,
          action.status,
          action.title,
          JSON.stringify(action.payload),
          action.result !== null ? JSON.stringify(action.result) : null,
          action.expiresAt,
          action.decidedAt,
        ],
      );
      if (!res.rows[0]) {
        throw new Error(`PendingAction not found for update: ${action.id}`);
      }
      return mapPendingActionRow(res.rows[0]);
    });
  }
}
