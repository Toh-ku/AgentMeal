import type {
  ListShoppingListQuery,
  ReminderChannel,
  ReminderDeliveryStatus,
  ReminderSettings,
  ShoppingListItem,
  ShoppingListSource,
  ShoppingListStatus,
} from "@agent-meal/protocol";
import type {
  ReminderDeliveryOutcomePatch,
  ReminderSettingsRepository,
  ShoppingListRepository,
} from "@agent-meal/core";
import { assertSafeUserId, type SqliteDatabase } from "./database.js";

interface ShoppingListRow {
  id: string;
  user_id: string;
  name: string;
  normalized_name: string;
  category: string;
  quantity: number | null;
  unit: string | null;
  status: string;
  source: string;
  notes: string | null;
  linked_draft_id: string | null;
  created_at: string;
  updated_at: string;
  purchased_at: string | null;
}

function mapShoppingListRow(row: ShoppingListRow): ShoppingListItem {
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    category: row.category,
    quantity: row.quantity === null ? null : Number(row.quantity),
    unit: row.unit,
    status: row.status as ShoppingListStatus,
    source: row.source as ShoppingListSource,
    notes: row.notes,
    linkedDraftId: row.linked_draft_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    purchasedAt: row.purchased_at,
  };
}

export class SqliteShoppingListRepository implements ShoppingListRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  create(item: ShoppingListItem): ShoppingListItem {
    this.sqlite
      .prepareCached(
        `INSERT INTO shopping_list_items (
          id, user_id, name, normalized_name, category, quantity, unit,
          status, source, notes, linked_draft_id, created_at, updated_at, purchased_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        this.userId,
        item.name,
        item.normalizedName,
        item.category,
        item.quantity,
        item.unit,
        item.status,
        item.source,
        item.notes,
        item.linkedDraftId,
        item.createdAt,
        item.updatedAt,
        item.purchasedAt,
      );
    return structuredClone(item);
  }

  createMany(items: ShoppingListItem[]): ShoppingListItem[] {
    return this.sqlite.runInTransaction(() =>
      items.map((item) => this.create(item)),
    );
  }

  findById(id: string): ShoppingListItem | null {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM shopping_list_items WHERE user_id = ? AND id = ?",
      )
      .get(this.userId, id) as ShoppingListRow | undefined;
    return row ? mapShoppingListRow(row) : null;
  }

  findPendingByNormalizedName(normalizedName: string): ShoppingListItem | null {
    const row = this.sqlite
      .prepareCached(
        `SELECT * FROM shopping_list_items
         WHERE user_id = ? AND normalized_name = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(this.userId, normalizedName) as ShoppingListRow | undefined;
    return row ? mapShoppingListRow(row) : null;
  }

  findByLinkedDraftId(draftId: string): ShoppingListItem[] {
    const rows = this.sqlite
      .prepareCached(
        "SELECT * FROM shopping_list_items WHERE user_id = ? AND linked_draft_id = ? ORDER BY updated_at DESC",
      )
      .all(this.userId, draftId) as unknown as ShoppingListRow[];
    return rows.map(mapShoppingListRow);
  }

  list(query?: ListShoppingListQuery): ShoppingListItem[] {
    const clauses: string[] = ["user_id = ?"];
    const params: Array<string | number> = [this.userId];

    if (query?.status) {
      clauses.push("status = ?");
      params.push(query.status);
    }
    if (query?.query && query.query.trim()) {
      const pattern = `%${query.query.trim().toLowerCase()}%`;
      clauses.push(
        "(LOWER(name) LIKE ? OR LOWER(normalized_name) LIKE ? OR LOWER(COALESCE(notes, '')) LIKE ?)",
      );
      params.push(pattern, pattern, pattern);
    }

    const where = `WHERE ${clauses.join(" AND ")}`;
    let limitClause = "";
    if (query?.limit !== undefined) {
      limitClause = "LIMIT ?";
      params.push(Math.max(1, Math.min(200, Math.floor(query.limit))));
    }
    const sql = `
      SELECT * FROM shopping_list_items
      ${where}
      ORDER BY
        CASE status WHEN 'pending' THEN 0 WHEN 'purchased' THEN 1 ELSE 2 END ASC,
        updated_at DESC
      ${limitClause}
    `;
    const rows = this.sqlite.db
      .prepare(sql)
      .all(...params) as unknown as ShoppingListRow[];
    return rows.map(mapShoppingListRow);
  }

  update(item: ShoppingListItem): ShoppingListItem {
    this.sqlite
      .prepareCached(
        `UPDATE shopping_list_items SET
          name = ?, normalized_name = ?, category = ?, quantity = ?, unit = ?,
          status = ?, source = ?, notes = ?, linked_draft_id = ?,
          updated_at = ?, purchased_at = ?
        WHERE user_id = ? AND id = ?`,
      )
      .run(
        item.name,
        item.normalizedName,
        item.category,
        item.quantity,
        item.unit,
        item.status,
        item.source,
        item.notes,
        item.linkedDraftId,
        item.updatedAt,
        item.purchasedAt,
        this.userId,
        item.id,
      );
    return structuredClone(item);
  }

  delete(id: string): boolean {
    const res = this.sqlite
      .prepareCached(
        "DELETE FROM shopping_list_items WHERE user_id = ? AND id = ?",
      )
      .run(this.userId, id);
    return Number(res.changes) > 0;
  }

  deletePurchased(): number {
    const res = this.sqlite
      .prepareCached(
        "DELETE FROM shopping_list_items WHERE user_id = ? AND status = 'purchased'",
      )
      .run(this.userId);
    return Number(res.changes);
  }
}

interface ReminderSettingsRow {
  user_id: string;
  enabled: number;
  channel: string;
  within_days: number;
  remind_hour: number;
  timezone: string;
  last_sent_local_date: string | null;
  last_attempt_at: string | null;
  last_status: string;
  last_error: string | null;
  next_retry_at: string | null;
  daily_fail_count: number;
  updated_at: string;
}

function mapReminderSettingsRow(row: ReminderSettingsRow): ReminderSettings {
  return {
    id: "default",
    enabled: Boolean(row.enabled),
    channel: row.channel as ReminderChannel,
    withinDays: Number(row.within_days),
    remindHour: Number(row.remind_hour),
    timezone: row.timezone,
    lastSentLocalDate: row.last_sent_local_date,
    lastAttemptAt: row.last_attempt_at,
    lastStatus: row.last_status as ReminderDeliveryStatus,
    lastError: row.last_error,
    nextRetryAt: row.next_retry_at ?? null,
    dailyFailCount: Number(row.daily_fail_count ?? 0),
    updatedAt: row.updated_at,
  };
}

export class SqliteReminderSettingsRepository
  implements ReminderSettingsRepository
{
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  get(): ReminderSettings | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM reminder_settings WHERE user_id = ?")
      .get(this.userId) as ReminderSettingsRow | undefined;
    return row ? mapReminderSettingsRow(row) : null;
  }

  save(settings: ReminderSettings): ReminderSettings {
    this.sqlite
      .prepareCached(
        `INSERT INTO reminder_settings (
          user_id, enabled, channel, within_days, remind_hour, timezone,
          last_sent_local_date, last_attempt_at, last_status, last_error,
          next_retry_at, daily_fail_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          enabled = excluded.enabled,
          channel = excluded.channel,
          within_days = excluded.within_days,
          remind_hour = excluded.remind_hour,
          timezone = excluded.timezone,
          last_sent_local_date = excluded.last_sent_local_date,
          last_attempt_at = excluded.last_attempt_at,
          last_status = excluded.last_status,
          last_error = excluded.last_error,
          next_retry_at = excluded.next_retry_at,
          daily_fail_count = excluded.daily_fail_count,
          updated_at = excluded.updated_at`,
      )
      .run(
        this.userId,
        settings.enabled ? 1 : 0,
        settings.channel,
        settings.withinDays,
        settings.remindHour,
        settings.timezone,
        settings.lastSentLocalDate,
        settings.lastAttemptAt,
        settings.lastStatus,
        settings.lastError,
        settings.nextRetryAt ?? null,
        settings.dailyFailCount ?? 0,
        settings.updatedAt,
      );
    return structuredClone({
      ...settings,
      id: "default",
      nextRetryAt: settings.nextRetryAt ?? null,
      dailyFailCount: settings.dailyFailCount ?? 0,
    });
  }

  recordDeliveryOutcome(patch: ReminderDeliveryOutcomePatch): ReminderSettings {
    const hasLastSentLocalDate = patch.lastSentLocalDate !== undefined ? 1 : 0;
    this.sqlite
      .prepareCached(
        `INSERT INTO reminder_settings (
          user_id, enabled, channel, within_days, remind_hour, timezone,
          last_sent_local_date, last_attempt_at, last_status, last_error,
          next_retry_at, daily_fail_count, updated_at
        ) VALUES (?, 0, 'generic_json', 3, 18, 'Asia/Shanghai', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          last_sent_local_date = CASE WHEN ? = 1 THEN excluded.last_sent_local_date ELSE reminder_settings.last_sent_local_date END,
          last_attempt_at = excluded.last_attempt_at,
          last_status = excluded.last_status,
          last_error = excluded.last_error,
          next_retry_at = excluded.next_retry_at,
          daily_fail_count = excluded.daily_fail_count,
          updated_at = excluded.updated_at`,
      )
      .run(
        this.userId,
        patch.lastSentLocalDate ?? null,
        patch.lastAttemptAt,
        patch.lastStatus,
        patch.lastError,
        patch.nextRetryAt,
        patch.dailyFailCount,
        patch.updatedAt,
        hasLastSentLocalDate,
      );

    return this.get()!;
  }
}
