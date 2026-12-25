import type { InventoryItem, ListInventoryQuery } from "@agent-meal/protocol";
import type { InventoryRepository } from "@agent-meal/core";
import { toIsoString, toNullableIsoString, toNumber } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface InventoryRow {
  id: string;
  user_id: string;
  name: string;
  category: string;
  quantity: string | number;
  unit: string;
  location: InventoryItem["location"];
  purchased_at: Date | string;
  expires_at: Date | string | null;
  source_draft_id: string | null;
  status: InventoryItem["status"];
  notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapInventoryRow(row: InventoryRow): InventoryItem {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    quantity: toNumber(row.quantity),
    unit: row.unit,
    location: row.location,
    purchasedAt: toIsoString(row.purchased_at),
    expiresAt: toNullableIsoString(row.expires_at),
    sourceDraftId: row.source_draft_id,
    status: row.status,
    notes: row.notes,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export class PgInventoryRepository implements InventoryRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async create(item: InventoryItem): Promise<InventoryItem> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<InventoryRow>(
        `INSERT INTO inventory_items (
           id, user_id, name, category, quantity, unit, location,
           purchased_at, expires_at, source_draft_id, status, notes,
           created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id, user_id, name, category, quantity, unit, location,
                   purchased_at, expires_at, source_draft_id, status, notes,
                   created_at, updated_at`,
        [
          item.id,
          this.userId,
          item.name,
          item.category,
          item.quantity,
          item.unit,
          item.location,
          item.purchasedAt,
          item.expiresAt,
          item.sourceDraftId,
          item.status,
          item.notes,
          item.createdAt,
          item.updatedAt,
        ],
      );
      return mapInventoryRow(res.rows[0]!);
    });
  }

  async createMany(items: InventoryItem[]): Promise<InventoryItem[]> {
    if (items.length === 0) return [];
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const created: InventoryItem[] = [];
      for (const item of items) {
        const res = await client.query<InventoryRow>(
          `INSERT INTO inventory_items (
             id, user_id, name, category, quantity, unit, location,
             purchased_at, expires_at, source_draft_id, status, notes,
             created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id, user_id, name, category, quantity, unit, location,
                     purchased_at, expires_at, source_draft_id, status, notes,
                     created_at, updated_at`,
          [
            item.id,
            this.userId,
            item.name,
            item.category,
            item.quantity,
            item.unit,
            item.location,
            item.purchasedAt,
            item.expiresAt,
            item.sourceDraftId,
            item.status,
            item.notes,
            item.createdAt,
            item.updatedAt,
          ],
        );
        created.push(mapInventoryRow(res.rows[0]!));
      }
      return created;
    });
  }

  async findById(id: string): Promise<InventoryItem | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<InventoryRow>(
        `SELECT id, user_id, name, category, quantity, unit, location,
                purchased_at, expires_at, source_draft_id, status, notes,
                created_at, updated_at
         FROM inventory_items
         WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return res.rows[0] ? mapInventoryRow(res.rows[0]) : null;
    });
  }

  async findBySourceDraftId(draftId: string): Promise<InventoryItem[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<InventoryRow>(
        `SELECT id, user_id, name, category, quantity, unit, location,
                purchased_at, expires_at, source_draft_id, status, notes,
                created_at, updated_at
         FROM inventory_items
         WHERE user_id = $1 AND source_draft_id = $2
         ORDER BY created_at ASC, id ASC`,
        [this.userId, draftId],
      );
      return res.rows.map(mapInventoryRow);
    });
  }

  async list(query?: ListInventoryQuery): Promise<InventoryItem[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const clauses: string[] = ["user_id = $1"];
      const params: unknown[] = [this.userId];

      if (query?.category) {
        params.push(query.category);
        clauses.push(`category = $${params.length}`);
      }
      if (query?.location) {
        params.push(query.location);
        clauses.push(`location = $${params.length}`);
      }
      if (query?.status) {
        params.push(query.status);
        clauses.push(`status = $${params.length}`);
      }
      if (query?.query && query.query.trim()) {
        const pattern = `%${query.query.trim()}%`;
        params.push(pattern);
        const idx = params.length;
        clauses.push(
          `(name ILIKE $${idx} OR category ILIKE $${idx} OR COALESCE(notes, '') ILIKE $${idx})`,
        );
      }

      const res = await client.query<InventoryRow>(
        `SELECT id, user_id, name, category, quantity, unit, location,
                purchased_at, expires_at, source_draft_id, status, notes,
                created_at, updated_at
         FROM inventory_items
         WHERE ${clauses.join(" AND ")}
         ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC,
                  expires_at ASC,
                  created_at DESC`,
        params,
      );
      return res.rows.map(mapInventoryRow);
    });
  }

  async listExpiring(params: {
    maxExpiresAtIso: string;
    includeExpired: boolean;
    minExpiresAtIso?: string;
    limit: number;
  }): Promise<InventoryItem[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const queryParams: unknown[] = [
        this.userId,
        params.maxExpiresAtIso,
      ];
      let minClause = "";
      if (!params.includeExpired && params.minExpiresAtIso) {
        queryParams.push(params.minExpiresAtIso);
        minClause = `AND expires_at >= $${queryParams.length}`;
      }
      queryParams.push(Math.max(1, params.limit));
      const limitIdx = queryParams.length;

      const res = await client.query<InventoryRow>(
        `SELECT id, user_id, name, category, quantity, unit, location,
                purchased_at, expires_at, source_draft_id, status, notes,
                created_at, updated_at
         FROM inventory_items
         WHERE user_id = $1
           AND status IN ('active', 'low')
           AND expires_at IS NOT NULL
           AND expires_at <= $2
           ${minClause}
         ORDER BY expires_at ASC
         LIMIT $${limitIdx}`,
        queryParams,
      );
      return res.rows.map(mapInventoryRow);
    });
  }

  async update(item: InventoryItem): Promise<InventoryItem> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<InventoryRow>(
        `UPDATE inventory_items
         SET name = $3,
             category = $4,
             quantity = $5,
             unit = $6,
             location = $7,
             purchased_at = $8,
             expires_at = $9,
             source_draft_id = $10,
             status = $11,
             notes = $12,
             updated_at = $13
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, name, category, quantity, unit, location,
                   purchased_at, expires_at, source_draft_id, status, notes,
                   created_at, updated_at`,
        [
          this.userId,
          item.id,
          item.name,
          item.category,
          item.quantity,
          item.unit,
          item.location,
          item.purchasedAt,
          item.expiresAt,
          item.sourceDraftId,
          item.status,
          item.notes,
          item.updatedAt,
        ],
      );
      if (!res.rows[0]) {
        throw new Error(`Inventory item not found for update: ${item.id}`);
      }
      return mapInventoryRow(res.rows[0]);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query(
        `DELETE FROM inventory_items WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }
}
