import type { MealLog, MealLogUsedItem } from "@agent-meal/protocol";
import type { MealLogRepository } from "@agent-meal/core";
import { parseJsonColumn, toIsoString } from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface MealLogRow {
  id: string;
  user_id: string;
  meal_date: string;
  meal_slot: MealLog["mealSlot"];
  title: string;
  used_items_json: unknown;
  notes: string | null;
  created_at: Date | string;
}

function mapMealLogRow(row: MealLogRow): MealLog {
  return {
    id: row.id,
    mealDate: row.meal_date,
    mealSlot: row.meal_slot,
    title: row.title,
    usedItems: parseJsonColumn<MealLogUsedItem[]>(row.used_items_json, []),
    notes: row.notes,
    createdAt: toIsoString(row.created_at),
  };
}

export class PgMealLogRepository implements MealLogRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async create(log: MealLog): Promise<MealLog> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<MealLogRow>(
        `INSERT INTO meal_logs (
           id, user_id, meal_date, meal_slot, title, used_items_json,
           notes, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         RETURNING id, user_id, meal_date, meal_slot, title, used_items_json,
                   notes, created_at`,
        [
          log.id,
          this.userId,
          log.mealDate,
          log.mealSlot,
          log.title,
          JSON.stringify(log.usedItems),
          log.notes,
          log.createdAt,
        ],
      );
      return mapMealLogRow(res.rows[0]!);
    });
  }

  async findById(id: string): Promise<MealLog | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<MealLogRow>(
        `SELECT id, user_id, meal_date, meal_slot, title, used_items_json,
                notes, created_at
         FROM meal_logs
         WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return res.rows[0] ? mapMealLogRow(res.rows[0]) : null;
    });
  }

  async listRecent(params: {
    sinceIso?: string;
    limit?: number;
  }): Promise<MealLog[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const queryParams: unknown[] = [this.userId];
      let sinceClause = "";
      if (params.sinceIso) {
        queryParams.push(params.sinceIso);
        sinceClause = `AND meal_date >= $${queryParams.length}`;
      }
      queryParams.push(Math.max(1, params.limit ?? 20));
      const limitIdx = queryParams.length;

      const res = await client.query<MealLogRow>(
        `SELECT id, user_id, meal_date, meal_slot, title, used_items_json,
                notes, created_at
         FROM meal_logs
         WHERE user_id = $1
           ${sinceClause}
         ORDER BY meal_date DESC, created_at DESC, id DESC
         LIMIT $${limitIdx}`,
        queryParams,
      );
      return res.rows.map(mapMealLogRow);
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query(
        `DELETE FROM meal_logs WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }
}
