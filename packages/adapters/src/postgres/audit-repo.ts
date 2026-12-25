import type { AuditEvent } from "@agent-meal/protocol";
import type { AuditRepository } from "@agent-meal/core";
import { parseJsonColumn, toIsoString } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface AuditEventRow {
  id: string;
  user_id: string;
  event_type: string;
  actor: AuditEvent["actor"];
  entity_type: string | null;
  entity_id: string | null;
  payload_json: unknown;
  created_at: Date | string;
}

function mapAuditRow(row: AuditEventRow): AuditEvent {
  return {
    id: row.id,
    eventType: row.event_type,
    actor: row.actor,
    entityType: row.entity_type,
    entityId: row.entity_id,
    payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
    createdAt: toIsoString(row.created_at),
  };
}

export class PgAuditRepository implements AuditRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async append(event: AuditEvent): Promise<AuditEvent> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<AuditEventRow>(
        `INSERT INTO audit_events (
           id, user_id, event_type, actor, entity_type, entity_id,
           payload_json, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         RETURNING id, user_id, event_type, actor, entity_type, entity_id,
                   payload_json, created_at`,
        [
          event.id,
          this.userId,
          event.eventType,
          event.actor,
          event.entityType,
          event.entityId,
          JSON.stringify(event.payload),
          event.createdAt,
        ],
      );
      return mapAuditRow(res.rows[0]!);
    });
  }

  async listRecent(limit = 50): Promise<AuditEvent[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<AuditEventRow>(
        `SELECT id, user_id, event_type, actor, entity_type, entity_id,
                payload_json, created_at
         FROM audit_events
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [this.userId, Math.max(1, limit)],
      );
      return res.rows.map(mapAuditRow);
    });
  }
}
