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
  ReminderSettingsRepository,
  ShoppingListRepository,
} from "@agent-meal/core";
import type { SqliteDatabase } from "./database.js";

interface ShoppingListRow {
  id: string;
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
  constructor(private readonly db: SqliteDatabase) {}

  create(item: ShoppingListItem): ShoppingListItem {
    this.db.db
      .prepare(
        `INSERT INTO shopping_list_items (
          id, name, normalized_name, category, quantity, unit,
          status, source, notes, linked_draft_id, created_at, updated_at, purchased_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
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
    return item;
  }

  createMany(items: ShoppingListItem[]): ShoppingListItem[] {
    for (const item of items) {
      this.create(item);
    }
    return items;
  }

  findById(id: string): ShoppingListItem | null {
    const row = this.db.db
      .prepare("SELECT * FROM shopping_list_items WHERE id = ?")
      .get(id) as ShoppingListRow | undefined;
    return row ? mapShoppingListRow(row) : null;
  }

  findByLinkedDraftId(draftId: string): ShoppingListItem[] {
    const rows = this.db.db
      .prepare(
        "SELECT * FROM shopping_list_items WHERE linked_draft_id = ? ORDER BY updated_at DESC",
      )
      .all(draftId) as unknown as ShoppingListRow[];
    return rows.map(mapShoppingListRow);
  }

  list(query?: ListShoppingListQuery): ShoppingListItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (query?.status) {
      clauses.push("status = ?");
      params.push(query.status);
    }
    if (query?.query && query.query.trim()) {
      const pattern = `%${query.query.trim().toLowerCase()}%`;
      clauses.push("(LOWER(name) LIKE ? OR LOWER(normalized_name) LIKE ? OR LOWER(COALESCE(notes, '')) LIKE ?)");
      params.push(pattern, pattern, pattern);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitClause = query?.limit ? `LIMIT ${Math.max(1, Math.min(200, Math.floor(query.limit)))}` : "";
    const sql = `
      SELECT * FROM shopping_list_items
      ${where}
      ORDER BY
        CASE status WHEN 'pending' THEN 0 WHEN 'purchased' THEN 1 ELSE 2 END ASC,
        updated_at DESC
      ${limitClause}
    `;
    const rows = this.db.db.prepare(sql).all(...params) as unknown as ShoppingListRow[];
    return rows.map(mapShoppingListRow);
  }

  update(item: ShoppingListItem): ShoppingListItem {
    this.db.db
      .prepare(
        `UPDATE shopping_list_items SET
          name = ?, normalized_name = ?, category = ?, quantity = ?, unit = ?,
          status = ?, source = ?, notes = ?, linked_draft_id = ?,
          updated_at = ?, purchased_at = ?
        WHERE id = ?`,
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
        item.id,
      );
    return item;
  }

  delete(id: string): boolean {
    const res = this.db.db
      .prepare("DELETE FROM shopping_list_items WHERE id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }

  deletePurchased(): number {
    const res = this.db.db
      .prepare("DELETE FROM shopping_list_items WHERE status = 'purchased'")
      .run();
    return Number(res.changes);
  }
}

interface ReminderSettingsRow {
  id: string;
  enabled: number;
  channel: string;
  within_days: number;
  remind_hour: number;
  timezone: string;
  last_sent_local_date: string | null;
  last_attempt_at: string | null;
  last_status: string;
  last_error: string | null;
  updated_at: string;
}

export class SqliteReminderSettingsRepository
  implements ReminderSettingsRepository
{
  constructor(private readonly db: SqliteDatabase) {}

  get(): ReminderSettings | null {
    const row = this.db.db
      .prepare("SELECT * FROM reminder_settings WHERE id = 'default'")
      .get() as ReminderSettingsRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      enabled: Boolean(row.enabled),
      channel: row.channel as ReminderChannel,
      withinDays: Number(row.within_days),
      remindHour: Number(row.remind_hour),
      timezone: row.timezone,
      lastSentLocalDate: row.last_sent_local_date,
      lastAttemptAt: row.last_attempt_at,
      lastStatus: row.last_status as ReminderDeliveryStatus,
      lastError: row.last_error,
      updatedAt: row.updated_at,
    };
  }

  save(settings: ReminderSettings): ReminderSettings {
    this.db.db
      .prepare(
        `INSERT INTO reminder_settings (
          id, enabled, channel, within_days, remind_hour, timezone,
          last_sent_local_date, last_attempt_at, last_status, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          enabled = excluded.enabled,
          channel = excluded.channel,
          within_days = excluded.within_days,
          remind_hour = excluded.remind_hour,
          timezone = excluded.timezone,
          last_sent_local_date = excluded.last_sent_local_date,
          last_attempt_at = excluded.last_attempt_at,
          last_status = excluded.last_status,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at`,
      )
      .run(
        settings.id,
        settings.enabled ? 1 : 0,
        settings.channel,
        settings.withinDays,
        settings.remindHour,
        settings.timezone,
        settings.lastSentLocalDate,
        settings.lastAttemptAt,
        settings.lastStatus,
        settings.lastError,
        settings.updatedAt,
      );
    return settings;
  }
}
