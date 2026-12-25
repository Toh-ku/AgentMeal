import type {
  ListShoppingListQuery,
  ShoppingListItem,
} from "@agent-meal/protocol";
import type { ShoppingListRepository } from "@agent-meal/core";
import { toIsoString, toNullableIsoString, toNumber } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface ShoppingListRow {
  id: string;
  user_id: string;
  name: string;
  normalized_name: string;
  category: string;
  quantity: string | number | null;
  unit: string | null;
  status: ShoppingListItem["status"];
  source: ShoppingListItem["source"];
  notes: string | null;
  linked_draft_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  purchased_at: Date | string | null;
}

function mapShoppingListRow(row: ShoppingListRow): ShoppingListItem {
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    category: row.category,
    quantity: row.quantity !== null ? toNumber(row.quantity) : null,
    unit: row.unit,
    status: row.status,
    source: row.source,
    notes: row.notes,
    linkedDraftId: row.linked_draft_id,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    purchasedAt: toNullableIsoString(row.purchased_at),
  };
}

export class PgShoppingListRepository implements ShoppingListRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async create(item: ShoppingListItem): Promise<ShoppingListItem> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ShoppingListRow>(
        `INSERT INTO shopping_list_items (
           id, user_id, name, normalized_name, category, quantity, unit,
           status, source, notes, linked_draft_id, created_at, updated_at,
           purchased_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id, user_id, name, normalized_name, category, quantity, unit,
                   status, source, notes, linked_draft_id, created_at, updated_at,
                   purchased_at`,
        [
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
        ],
      );
      return mapShoppingListRow(res.rows[0]!);
    });
  }

  async findById(id: string): Promise<ShoppingListItem | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ShoppingListRow>(
        `SELECT id, user_id, name, normalized_name, category, quantity, unit,
                status, source, notes, linked_draft_id, created_at, updated_at,
                purchased_at
         FROM shopping_list_items
         WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return res.rows[0] ? mapShoppingListRow(res.rows[0]) : null;
    });
  }

  async findPendingByNormalizedName(
    normalizedName: string,
  ): Promise<ShoppingListItem | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ShoppingListRow>(
        `SELECT id, user_id, name, normalized_name, category, quantity, unit,
                status, source, notes, linked_draft_id, created_at, updated_at,
                purchased_at
         FROM shopping_list_items
         WHERE user_id = $1 AND normalized_name = $2 AND status = 'pending'
         LIMIT 1`,
        [this.userId, normalizedName],
      );
      return res.rows[0] ? mapShoppingListRow(res.rows[0]) : null;
    });
  }

  async findByLinkedDraftId(draftId: string): Promise<ShoppingListItem[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ShoppingListRow>(
        `SELECT id, user_id, name, normalized_name, category, quantity, unit,
                status, source, notes, linked_draft_id, created_at, updated_at,
                purchased_at
         FROM shopping_list_items
         WHERE user_id = $1 AND linked_draft_id = $2
         ORDER BY updated_at DESC`,
        [this.userId, draftId],
      );
      return res.rows.map(mapShoppingListRow);
    });
  }

  async list(query?: ListShoppingListQuery): Promise<ShoppingListItem[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const clauses: string[] = ["user_id = $1"];
      const params: unknown[] = [this.userId];

      if (query?.status) {
        params.push(query.status);
        clauses.push(`status = $${params.length}`);
      }
      if (query?.query && query.query.trim()) {
        params.push(`%${query.query.trim()}%`);
        const idx = params.length;
        clauses.push(
          `(name ILIKE $${idx} OR normalized_name ILIKE $${idx} OR COALESCE(notes, '') ILIKE $${idx})`,
        );
      }

      let limitClause = "";
      if (query?.limit !== undefined) {
        params.push(Math.max(1, query.limit));
        limitClause = `LIMIT $${params.length}`;
      }

      const res = await client.query<ShoppingListRow>(
        `SELECT id, user_id, name, normalized_name, category, quantity, unit,
                status, source, notes, linked_draft_id, created_at, updated_at,
                purchased_at
         FROM shopping_list_items
         WHERE ${clauses.join(" AND ")}
         ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'purchased' THEN 1 ELSE 2 END ASC,
                  updated_at DESC
         ${limitClause}`,
        params,
      );
      return res.rows.map(mapShoppingListRow);
    });
  }

  async update(item: ShoppingListItem): Promise<ShoppingListItem> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ShoppingListRow>(
        `UPDATE shopping_list_items
         SET name = $3,
             normalized_name = $4,
             category = $5,
             quantity = $6,
             unit = $7,
             status = $8,
             source = $9,
             notes = $10,
             linked_draft_id = $11,
             updated_at = $12,
             purchased_at = $13
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, name, normalized_name, category, quantity, unit,
                   status, source, notes, linked_draft_id, created_at, updated_at,
                   purchased_at`,
        [
          this.userId,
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
          item.updatedAt,
          item.purchasedAt,
        ],
      );
      if (!res.rows[0]) {
        throw new Error(`Shopping list item not found for update: ${item.id}`);
      }
      return mapShoppingListRow(res.rows[0]);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query(
        `DELETE FROM shopping_list_items WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async deletePurchased(): Promise<number> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query(
        `DELETE FROM shopping_list_items
         WHERE user_id = $1 AND status = 'purchased'`,
        [this.userId],
      );
      return res.rowCount ?? 0;
    });
  }
}
