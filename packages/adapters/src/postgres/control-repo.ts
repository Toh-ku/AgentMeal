import type {
  AuditEvent,
  InviteCode,
  UserStatus,
} from "@agent-meal/protocol";
import type {
  ControlRepository,
  StoredSessionRecord,
  StoredUserRecord,
} from "@agent-meal/core";
import {
  parseJsonColumn,
  toInt,
  toIsoString,
  toNullableIsoString,
} from "./mappers.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: StoredUserRecord["role"];
  status: UserStatus;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  created_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
}

interface InviteRow {
  id: string;
  code: string;
  created_by_user_id: string;
  max_uses: number;
  used_count: number;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  note: string | null;
  created_at: Date | string;
}

interface AdminAuditRow {
  id: string;
  event_type: string;
  actor: AuditEvent["actor"];
  entity_type: string | null;
  entity_id: string | null;
  payload_json: unknown;
  created_at: Date | string;
}

function mapUserRow(row: UserRow): StoredUserRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapSessionRow(row: SessionRow): StoredSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    createdAt: toIsoString(row.created_at),
    expiresAt: toIsoString(row.expires_at),
    revokedAt: toNullableIsoString(row.revoked_at),
  };
}

function mapInviteRow(row: InviteRow): InviteCode {
  return {
    id: row.id,
    code: row.code,
    createdByUserId: row.created_by_user_id,
    maxUses: toInt(row.max_uses),
    usedCount: toInt(row.used_count),
    expiresAt: toNullableIsoString(row.expires_at),
    revokedAt: toNullableIsoString(row.revoked_at),
    note: row.note,
    createdAt: toIsoString(row.created_at),
  };
}

function mapAdminAuditRow(row: AdminAuditRow): AuditEvent {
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

export class PgControlRepository implements ControlRepository {
  constructor(private readonly txManager: PgTransactionManager) {}

  async countAdmins(): Promise<number> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'`,
      );
      return toInt(res.rows[0]!.cnt);
    });
  }

  async createUser(user: StoredUserRecord): Promise<StoredUserRecord> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<UserRow>(
        `INSERT INTO users (
           id, username, password_hash, role, status, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, username, password_hash, role, status, created_at, updated_at`,
        [
          user.id,
          user.username,
          user.passwordHash,
          user.role,
          user.status,
          user.createdAt,
          user.updatedAt,
        ],
      );
      return mapUserRow(res.rows[0]!);
    });
  }

  async findUserById(id: string): Promise<StoredUserRecord | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<UserRow>(
        `SELECT id, username, password_hash, role, status, created_at, updated_at
         FROM users
         WHERE id = $1`,
        [id],
      );
      return res.rows[0] ? mapUserRow(res.rows[0]) : null;
    });
  }

  async findUserByUsername(username: string): Promise<StoredUserRecord | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<UserRow>(
        `SELECT id, username, password_hash, role, status, created_at, updated_at
         FROM users
         WHERE LOWER(username) = LOWER($1)`,
        [username],
      );
      return res.rows[0] ? mapUserRow(res.rows[0]) : null;
    });
  }

  async listUsers(): Promise<StoredUserRecord[]> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<UserRow>(
        `SELECT id, username, password_hash, role, status, created_at, updated_at
         FROM users
         ORDER BY created_at ASC, id ASC`,
      );
      return res.rows.map(mapUserRow);
    });
  }

  async updateUser(
    id: string,
    patch: { status?: UserStatus; updatedAt: string },
  ): Promise<StoredUserRecord | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<UserRow>(
        `UPDATE users
         SET status = COALESCE($2, status),
             updated_at = $3
         WHERE id = $1
         RETURNING id, username, password_hash, role, status, created_at, updated_at`,
        [id, patch.status ?? null, patch.updatedAt],
      );
      return res.rows[0] ? mapUserRow(res.rows[0]) : null;
    });
  }

  async createSession(
    session: StoredSessionRecord,
  ): Promise<StoredSessionRecord> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<SessionRow>(
        `INSERT INTO sessions (
           id, user_id, token_hash, created_at, expires_at, revoked_at
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, user_id, token_hash, created_at, expires_at, revoked_at`,
        [
          session.id,
          session.userId,
          session.tokenHash,
          session.createdAt,
          session.expiresAt,
          session.revokedAt,
        ],
      );
      return mapSessionRow(res.rows[0]!);
    });
  }

  async findSessionByTokenHash(
    tokenHash: string,
  ): Promise<StoredSessionRecord | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<SessionRow>(
        `SELECT id, user_id, token_hash, created_at, expires_at, revoked_at
         FROM sessions
         WHERE token_hash = $1`,
        [tokenHash],
      );
      return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
    });
  }

  async revokeSessionByTokenHash(
    tokenHash: string,
    revokedAt: string,
  ): Promise<void> {
    await this.txManager.withSystemClient(async (client) => {
      await client.query(
        `UPDATE sessions
         SET revoked_at = COALESCE(revoked_at, $2)
         WHERE token_hash = $1`,
        [tokenHash, revokedAt],
      );
    });
  }

  async revokeAllSessionsForUser(
    userId: string,
    revokedAt: string,
  ): Promise<void> {
    await this.txManager.withSystemClient(async (client) => {
      await client.query(
        `UPDATE sessions
         SET revoked_at = COALESCE(revoked_at, $2)
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId, revokedAt],
      );
    });
  }

  async deleteExpiredSessions(cutoffIso: string): Promise<number> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query(
        `DELETE FROM sessions
         WHERE expires_at <= $1 OR (revoked_at IS NOT NULL AND revoked_at <= $1)`,
        [cutoffIso],
      );
      return res.rowCount ?? 0;
    });
  }

  async createInvite(invite: InviteCode): Promise<InviteCode> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<InviteRow>(
        `INSERT INTO invite_codes (
           id, code, created_by_user_id, max_uses, used_count,
           expires_at, revoked_at, note, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, code, created_by_user_id, max_uses, used_count,
                   expires_at, revoked_at, note, created_at`,
        [
          invite.id,
          invite.code,
          invite.createdByUserId,
          invite.maxUses,
          invite.usedCount,
          invite.expiresAt,
          invite.revokedAt,
          invite.note,
          invite.createdAt,
        ],
      );
      return mapInviteRow(res.rows[0]!);
    });
  }

  async findInviteByCode(code: string): Promise<InviteCode | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<InviteRow>(
        `SELECT id, code, created_by_user_id, max_uses, used_count,
                expires_at, revoked_at, note, created_at
         FROM invite_codes
         WHERE code = $1`,
        [code],
      );
      return res.rows[0] ? mapInviteRow(res.rows[0]) : null;
    });
  }

  async listInvites(): Promise<InviteCode[]> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<InviteRow>(
        `SELECT id, code, created_by_user_id, max_uses, used_count,
                expires_at, revoked_at, note, created_at
         FROM invite_codes
         ORDER BY created_at DESC, id DESC`,
      );
      return res.rows.map(mapInviteRow);
    });
  }

  async revokeInvite(
    id: string,
    revokedAt: string,
  ): Promise<InviteCode | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<InviteRow>(
        `UPDATE invite_codes
         SET revoked_at = COALESCE(revoked_at, $2)
         WHERE id = $1
         RETURNING id, code, created_by_user_id, max_uses, used_count,
                   expires_at, revoked_at, note, created_at`,
        [id, revokedAt],
      );
      return res.rows[0] ? mapInviteRow(res.rows[0]) : null;
    });
  }

  async incrementInviteUsedCount(id: string): Promise<InviteCode | null> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<InviteRow>(
        `UPDATE invite_codes
         SET used_count = used_count + 1
         WHERE id = $1 AND used_count < max_uses
         RETURNING id, code, created_by_user_id, max_uses, used_count,
                   expires_at, revoked_at, note, created_at`,
        [id],
      );
      return res.rows[0] ? mapInviteRow(res.rows[0]) : null;
    });
  }

  async appendAdminAudit(event: AuditEvent): Promise<AuditEvent> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<AdminAuditRow>(
        `INSERT INTO admin_audit_events (
           id, event_type, actor, entity_type, entity_id, payload_json, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         RETURNING id, event_type, actor, entity_type, entity_id, payload_json, created_at`,
        [
          event.id,
          event.eventType,
          event.actor,
          event.entityType,
          event.entityId,
          JSON.stringify(event.payload),
          event.createdAt,
        ],
      );
      return mapAdminAuditRow(res.rows[0]!);
    });
  }

  async listRecentAdminAudits(limit = 50): Promise<AuditEvent[]> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<AdminAuditRow>(
        `SELECT id, event_type, actor, entity_type, entity_id, payload_json, created_at
         FROM admin_audit_events
         ORDER BY created_at DESC, id DESC
         LIMIT $1`,
        [Math.max(1, limit)],
      );
      return res.rows.map(mapAdminAuditRow);
    });
  }

  async listDueReminderUserIds(nowIso: string): Promise<string[]> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ user_id: string }>(
        `SELECT rs.user_id
         FROM reminder_settings rs
         JOIN users u ON u.id = rs.user_id
         WHERE rs.enabled = TRUE
           AND u.status = 'active'
           AND (rs.next_retry_at IS NULL OR rs.next_retry_at <= $1)
         ORDER BY rs.user_id ASC`,
        [nowIso],
      );
      return res.rows.map((r) => r.user_id);
    });
  }

  async listUsersWithOldReceipts(olderThanIso: string): Promise<string[]> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ user_id: string }>(
        `SELECT DISTINCT user_id
         FROM receipt_images
         WHERE purged_at IS NULL AND created_at <= $1`,
        [olderThanIso],
      );
      return res.rows.map((r) => r.user_id);
    });
  }

  async listReceiptStorageBytesByUser(): Promise<Map<string, number>> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ user_id: string; total_bytes: string }>(
        `SELECT user_id, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM receipt_images
         WHERE purged_at IS NULL
         GROUP BY user_id`,
      );
      const map = new Map<string, number>();
      for (const row of res.rows) {
        map.set(row.user_id, toInt(row.total_bytes));
      }
      return map;
    });
  }

  async expirePendingActions(nowIso: string): Promise<number> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query(
        `UPDATE pending_actions
         SET status = 'expired', decided_at = $1
         WHERE status = 'pending' AND expires_at <= $1`,
        [nowIso],
      );
      return res.rowCount ?? 0;
    });
  }

  async listUsersWithOrphanReceipts(olderThanIso: string): Promise<string[]> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ user_id: string }>(
        `SELECT DISTINCT ri.user_id
         FROM receipt_images ri
         WHERE ri.created_at <= $1
           AND NOT EXISTS (
             SELECT 1 FROM intake_drafts d
             WHERE d.user_id = ri.user_id AND d.receipt_image_id = ri.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM intake_draft_images idi
             WHERE idi.user_id = ri.user_id AND idi.receipt_image_id = ri.id
           )`,
        [olderThanIso],
      );
      return res.rows.map((r) => r.user_id);
    });
  }

  async listActiveReceiptObjectKeys(): Promise<Set<string>> {
    return this.txManager.withSystemClient(async (client) => {
      const res = await client.query<{ object_key: string }>(
        `SELECT DISTINCT object_key
         FROM receipt_images
         WHERE purged_at IS NULL`,
      );
      return new Set(res.rows.map((r) => r.object_key));
    });
  }

  async pruneOldRetentionRecords(params: {
    cutoffIso: string;
  }): Promise<{ deletedAudits: number; deletedAdminAudits: number }> {
    return this.txManager.withSystemTransaction(async (client) => {
      const auditRes = await client.query(
        `DELETE FROM audit_events WHERE created_at < $1`,
        [params.cutoffIso],
      );
      const adminAuditRes = await client.query(
        `DELETE FROM admin_audit_events WHERE created_at < $1`,
        [params.cutoffIso],
      );
      return {
        deletedAudits: auditRes.rowCount ?? 0,
        deletedAdminAudits: adminAuditRes.rowCount ?? 0,
      };
    });
  }
}
