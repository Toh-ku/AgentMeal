import type { AuditEvent, InviteCode, UserStatus } from "@agent-meal/protocol";
import {
  getLocalDateAndHour,
  MAX_DAILY_REMINDER_RETRIES,
  redact,
  type ControlRepository,
  type DailyQuotaUsage,
  type StoredSessionRecord,
  type StoredUserRecord,
} from "@agent-meal/core";
import { parseJsonColumn, type SqliteDatabase } from "./database.js";

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: StoredUserRecord["role"];
  status: StoredUserRecord["status"];
  daily_chat_quota: number;
  daily_vision_quota: number;
  created_at: string;
  updated_at: string;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

interface InviteRow {
  id: string;
  code: string;
  created_by_user_id: string;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  revoked_at: string | null;
  note: string | null;
  created_at: string;
}

interface QuotaRow {
  user_id: string;
  usage_date: string;
  chat_count: number;
  vision_count: number;
}

interface AuditRow {
  id: string;
  event_type: string;
  actor: AuditEvent["actor"];
  entity_type: string | null;
  entity_id: string | null;
  payload_json: string;
  created_at: string;
}

function mapUserRow(row: UserRow): StoredUserRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role,
    status: row.status,
    dailyChatQuota: row.daily_chat_quota,
    dailyVisionQuota: row.daily_vision_quota,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSessionRow(row: SessionRow): StoredSessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

function mapInviteRow(row: InviteRow): InviteCode {
  return {
    id: row.id,
    code: row.code,
    createdByUserId: row.created_by_user_id,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    note: row.note,
    createdAt: row.created_at,
  };
}

export class SqliteControlRepository implements ControlRepository {
  constructor(private readonly sqlite: SqliteDatabase) {}

  countUsers(): number {
    const row = this.sqlite
      .prepareCached("SELECT COUNT(*) AS cnt FROM users")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  countAdmins(): number {
    const row = this.sqlite
      .prepareCached("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin'")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  createUser(user: StoredUserRecord): StoredUserRecord {
    this.sqlite
      .prepareCached(
        `INSERT INTO users (
          id, username, password_hash, role, status,
          daily_chat_quota, daily_vision_quota, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.id,
        user.username,
        user.passwordHash,
        user.role,
        user.status,
        user.dailyChatQuota,
        user.dailyVisionQuota,
        user.createdAt,
        user.updatedAt,
      );
    return structuredClone(user);
  }

  findUserById(id: string): StoredUserRecord | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM users WHERE id = ?")
      .get(id) as UserRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  findUserByUsername(username: string): StoredUserRecord | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
      .get(username) as UserRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  listUsers(): StoredUserRecord[] {
    const rows = this.sqlite
      .prepareCached("SELECT * FROM users ORDER BY created_at ASC, id ASC")
      .all() as unknown as UserRow[];
    return rows.map(mapUserRow);
  }

  updateUser(
    id: string,
    patch: {
      status?: UserStatus;
      dailyChatQuota?: number;
      dailyVisionQuota?: number;
      updatedAt: string;
    },
  ): StoredUserRecord | null {
    const existing = this.findUserById(id);
    if (!existing) return null;

    const nextStatus = patch.status ?? existing.status;
    const nextChat = patch.dailyChatQuota ?? existing.dailyChatQuota;
    const nextVision = patch.dailyVisionQuota ?? existing.dailyVisionQuota;

    this.sqlite
      .prepareCached(
        `UPDATE users
         SET status = ?, daily_chat_quota = ?, daily_vision_quota = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextStatus, nextChat, nextVision, patch.updatedAt, id);

    return this.findUserById(id);
  }

  createSession(session: StoredSessionRecord): StoredSessionRecord {
    this.sqlite
      .prepareCached(
        `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.userId,
        session.tokenHash,
        session.createdAt,
        session.expiresAt,
        session.revokedAt,
      );
    return structuredClone(session);
  }

  findSessionByTokenHash(tokenHash: string): StoredSessionRecord | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM sessions WHERE token_hash = ?")
      .get(tokenHash) as SessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  revokeSessionByTokenHash(tokenHash: string, revokedAt: string): void {
    this.sqlite
      .prepareCached(
        "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      )
      .run(revokedAt, tokenHash);
  }

  revokeAllSessionsForUser(userId: string, revokedAt: string): void {
    this.sqlite
      .prepareCached(
        "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      )
      .run(revokedAt, userId);
  }

  deleteExpiredSessions(cutoffIso: string): number {
    const res = this.sqlite
      .prepareCached(
        "DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
      )
      .run(cutoffIso, cutoffIso);
    return Number(res.changes);
  }

  createInvite(invite: InviteCode): InviteCode {
    this.sqlite
      .prepareCached(
        `INSERT INTO invite_codes (
          id, code, created_by_user_id, max_uses, used_count, expires_at, revoked_at, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        invite.id,
        invite.code,
        invite.createdByUserId,
        invite.maxUses,
        invite.usedCount,
        invite.expiresAt,
        invite.revokedAt,
        invite.note,
        invite.createdAt,
      );
    return structuredClone(invite);
  }

  findInviteByCode(code: string): InviteCode | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM invite_codes WHERE code = ?")
      .get(code) as InviteRow | undefined;
    return row ? mapInviteRow(row) : null;
  }

  findInviteById(id: string): InviteCode | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM invite_codes WHERE id = ?")
      .get(id) as InviteRow | undefined;
    return row ? mapInviteRow(row) : null;
  }

  listInvites(): InviteCode[] {
    const rows = this.sqlite
      .prepareCached(
        "SELECT * FROM invite_codes ORDER BY created_at DESC, id DESC",
      )
      .all() as unknown as InviteRow[];
    return rows.map(mapInviteRow);
  }

  revokeInvite(id: string, revokedAt: string): InviteCode | null {
    this.sqlite
      .prepareCached(
        "UPDATE invite_codes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      )
      .run(revokedAt, id);
    return this.findInviteById(id);
  }

  incrementInviteUsedCount(id: string): InviteCode | null {
    const res = this.sqlite
      .prepareCached(
        "UPDATE invite_codes SET used_count = used_count + 1 WHERE id = ?",
      )
      .run(id);
    if (Number(res.changes) === 0) return null;
    return this.findInviteById(id);
  }

  getDailyQuotaUsage(userId: string, usageDate: string): DailyQuotaUsage {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM quota_usage_daily WHERE user_id = ? AND usage_date = ?",
      )
      .get(userId, usageDate) as QuotaRow | undefined;
    if (!row) {
      return { userId, usageDate, chatCount: 0, visionCount: 0 };
    }
    return {
      userId: row.user_id,
      usageDate: row.usage_date,
      chatCount: row.chat_count,
      visionCount: row.vision_count,
    };
  }

  listDailyQuotaUsageByDate(usageDate: string): DailyQuotaUsage[] {
    const rows = this.sqlite
      .prepareCached("SELECT * FROM quota_usage_daily WHERE usage_date = ?")
      .all(usageDate) as unknown as QuotaRow[];
    return rows.map((row) => ({
      userId: row.user_id,
      usageDate: row.usage_date,
      chatCount: row.chat_count,
      visionCount: row.vision_count,
    }));
  }

  incrementDailyQuotaUsage(
    userId: string,
    usageDate: string,
    kind: "chat" | "vision",
  ): DailyQuotaUsage {
    const chatDelta = kind === "chat" ? 1 : 0;
    const visionDelta = kind === "vision" ? 1 : 0;
    this.sqlite
      .prepareCached(
        `INSERT INTO quota_usage_daily (user_id, usage_date, chat_count, vision_count)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, usage_date) DO UPDATE SET
           chat_count = chat_count + excluded.chat_count,
           vision_count = vision_count + excluded.vision_count`,
      )
      .run(userId, usageDate, chatDelta, visionDelta);
    return this.getDailyQuotaUsage(userId, usageDate);
  }

  decrementDailyQuotaUsage(
    userId: string,
    usageDate: string,
    kind: "chat" | "vision",
  ): DailyQuotaUsage {
    if (kind === "chat") {
      this.sqlite
        .prepareCached(
          `UPDATE quota_usage_daily
           SET chat_count = MAX(0, chat_count - 1)
           WHERE user_id = ? AND usage_date = ?`,
        )
        .run(userId, usageDate);
    } else {
      this.sqlite
        .prepareCached(
          `UPDATE quota_usage_daily
           SET vision_count = MAX(0, vision_count - 1)
           WHERE user_id = ? AND usage_date = ?`,
        )
        .run(userId, usageDate);
    }
    return this.getDailyQuotaUsage(userId, usageDate);
  }

  appendAdminAudit(event: AuditEvent): AuditEvent {
    const safePayload = redact(event.payload);
    this.sqlite
      .prepareCached(
        `INSERT INTO admin_audit_events (
          id, event_type, actor, entity_type, entity_id, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.eventType,
        event.actor,
        event.entityType,
        event.entityId,
        JSON.stringify(safePayload),
        event.createdAt,
      );
    return {
      ...structuredClone(event),
      payload: safePayload,
    };
  }

  listRecentAdminAudits(limit = 50): AuditEvent[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.sqlite
      .prepareCached(
        "SELECT * FROM admin_audit_events ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(safeLimit) as unknown as AuditRow[];

    return rows.map((row) => ({
      id: row.id,
      eventType: row.event_type,
      actor: row.actor,
      entityType: row.entity_type,
      entityId: row.entity_id,
      payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
      createdAt: row.created_at,
    }));
  }

  listDueReminderUserIds(nowIso: string): string[] {
    const rows = this.sqlite
      .prepareCached(
        `SELECT
           u.id,
           rs.timezone,
           rs.remind_hour,
           rs.last_sent_local_date,
           rs.last_attempt_at,
           rs.daily_fail_count
         FROM users u
         INNER JOIN reminder_settings rs ON rs.user_id = u.id
         WHERE u.status = 'active'
           AND rs.enabled = 1
           AND (rs.next_retry_at IS NULL OR rs.next_retry_at <= ?)
         ORDER BY u.created_at ASC, u.id ASC`,
      )
      .all(nowIso) as Array<{
      id: string;
      timezone: string;
      remind_hour: number;
      last_sent_local_date: string | null;
      last_attempt_at: string | null;
      daily_fail_count: number;
    }>;

    const now = new Date(nowIso);
    const dueIds: string[] = [];

    for (const row of rows) {
      let localDate: string;
      let hour: number;
      try {
        ({ localDate, hour } = getLocalDateAndHour(now, row.timezone));
      } catch {
        // Fallback to letting ReminderService evaluate or report if timezone is invalid
        dueIds.push(row.id);
        continue;
      }

      if (hour < Number(row.remind_hour)) {
        continue;
      }
      if (row.last_sent_local_date === localDate) {
        continue;
      }
      if (row.last_attempt_at) {
        const lastAttemptDate = getLocalDateAndHour(
          new Date(row.last_attempt_at),
          row.timezone,
        ).localDate;
        if (
          lastAttemptDate === localDate &&
          Number(row.daily_fail_count ?? 0) >= MAX_DAILY_REMINDER_RETRIES
        ) {
          continue;
        }
      }

      dueIds.push(row.id);
    }

    return dueIds;
  }

  listUsersWithOldReceipts(olderThanIso: string): string[] {
    const rows = this.sqlite
      .prepareCached(
        `SELECT DISTINCT user_id
         FROM receipt_images
         WHERE purged_at IS NULL
           AND created_at <= ?
         ORDER BY user_id ASC`,
      )
      .all(olderThanIso) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id);
  }

  listReceiptStorageBytesByUser(): Map<string, number> {
    const rows = this.sqlite
      .prepareCached(
        `SELECT user_id, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM receipt_images
         WHERE purged_at IS NULL
         GROUP BY user_id`,
      )
      .all() as Array<{ user_id: string; total_bytes: number }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      map.set(row.user_id, Number(row.total_bytes));
    }
    return map;
  }

  expirePendingActions(nowIso: string): number {
    const res = this.sqlite
      .prepareCached(
        `UPDATE pending_actions
         SET status = 'expired', decided_at = ?
         WHERE status = 'pending' AND expires_at < ?`,
      )
      .run(nowIso, nowIso);
    return Number(res.changes);
  }

  listUsersWithOrphanReceipts(olderThanIso: string): string[] {
    const rows = this.sqlite
      .prepareCached(
        `SELECT DISTINCT ri.user_id
         FROM receipt_images ri
         WHERE ri.purged_at IS NULL
           AND ri.created_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM intake_drafts d
             WHERE d.user_id = ri.user_id
               AND d.receipt_image_id = ri.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM intake_draft_images idi
             WHERE idi.user_id = ri.user_id
               AND idi.receipt_image_id = ri.id
           )
         ORDER BY ri.user_id ASC`,
      )
      .all(olderThanIso) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id);
  }

  listActiveReceiptRelativePaths(): Set<string> {
    const rows = this.sqlite
      .prepareCached(
        `SELECT relative_path
         FROM receipt_images
         WHERE purged_at IS NULL`,
      )
      .all() as Array<{ relative_path: string }>;
    return new Set(rows.map((r) => r.relative_path));
  }

  pruneOldRetentionRecords(params: {
    cutoffIso: string;
    cutoffDate: string;
  }): {
    deletedAudits: number;
    deletedAdminAudits: number;
    deletedQuotaRows: number;
  } {
    return this.sqlite.runInTransaction(() => {
      const audits = this.sqlite
        .prepareCached("DELETE FROM audit_events WHERE created_at < ?")
        .run(params.cutoffIso);
      const adminAudits = this.sqlite
        .prepareCached("DELETE FROM admin_audit_events WHERE created_at < ?")
        .run(params.cutoffIso);
      const quotas = this.sqlite
        .prepareCached("DELETE FROM quota_usage_daily WHERE usage_date < ?")
        .run(params.cutoffDate);
      return {
        deletedAudits: Number(audits.changes),
        deletedAdminAudits: Number(adminAudits.changes),
        deletedQuotaRows: Number(quotas.changes),
      };
    });
  }
}
