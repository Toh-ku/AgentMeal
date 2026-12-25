import type { PoolClient } from "pg";
import type {
  IntakeDraft,
  IntakeDraftItem,
  ReceiptImage,
  ReceiptPipelineSummary,
  ReceiptStorageStats,
} from "@agent-meal/protocol";
import type { IntakeDraftRepository } from "@agent-meal/core";
import {
  parseJsonColumn,
  toInt,
  toIsoString,
  toNullableIsoString,
  toNumber,
} from "./mappers.js";
import { assertSafeUserId } from "./pools.js";
import type { PgTransactionManager } from "./transaction-manager.js";

interface ReceiptImageRow {
  id: string;
  user_id: string;
  sha256: string;
  source_type: ReceiptImage["sourceType"];
  mime_type: ReceiptImage["mimeType"];
  size_bytes: string | number;
  object_key: string;
  created_at: Date | string;
  purged_at: Date | string | null;
}

interface IntakeDraftRow {
  id: string;
  user_id: string;
  receipt_image_id: string;
  status: IntakeDraft["status"];
  duplicate_of_draft_id: string | null;
  cache_hit: boolean;
  pipeline_summary_json: unknown;
  purchased_at: Date | string | null;
  error_summary: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  confirmed_at: Date | string | null;
}

interface IntakeDraftItemRow {
  id: string;
  user_id: string;
  draft_id: string;
  sort_order: number;
  raw_text: string;
  name: string;
  canonical_name: string | null;
  category: string;
  quantity: string | number;
  unit: string;
  location: IntakeDraftItem["location"];
  expires_at: Date | string | null;
  confidence: string | number;
  selected: boolean;
  is_food: boolean;
  allergen_warnings_json: unknown;
  operator_notes_json: unknown;
}

function mapReceiptImage(row: ReceiptImageRow): ReceiptImage {
  return {
    id: row.id,
    sha256: row.sha256,
    sourceType: row.source_type,
    mimeType: row.mime_type,
    sizeBytes: toInt(row.size_bytes),
    objectKey: row.object_key,
    createdAt: toIsoString(row.created_at),
    purgedAt: toNullableIsoString(row.purged_at),
  };
}

function mapIntakeDraftItem(row: IntakeDraftItemRow): IntakeDraftItem {
  const allergenWarnings = parseJsonColumn<string[] | undefined>(
    row.allergen_warnings_json,
    undefined,
  );
  const operatorNotes = parseJsonColumn<string[] | undefined>(
    row.operator_notes_json,
    undefined,
  );

  return {
    id: row.id,
    rawText: row.raw_text,
    name: row.name,
    category: row.category,
    quantity: toNumber(row.quantity),
    unit: row.unit,
    location: row.location,
    expiresAt: toNullableIsoString(row.expires_at),
    confidence: toNumber(row.confidence),
    selected: row.selected,
    isFood: row.is_food,
    ...(row.canonical_name !== null
      ? { canonicalName: row.canonical_name }
      : {}),
    ...(allergenWarnings !== undefined ? { allergenWarnings } : {}),
    ...(operatorNotes !== undefined ? { operatorNotes } : {}),
  };
}

async function hydrateDraft(
  client: PoolClient,
  userId: string,
  row: IntakeDraftRow,
): Promise<IntakeDraft> {
  const [imagesRes, itemsRes] = await Promise.all([
    client.query<{ receipt_image_id: string }>(
      `SELECT receipt_image_id
       FROM intake_draft_images
       WHERE user_id = $1 AND draft_id = $2
       ORDER BY sort_order ASC`,
      [userId, row.id],
    ),
    client.query<IntakeDraftItemRow>(
      `SELECT id, user_id, draft_id, sort_order, raw_text, name, canonical_name,
              category, quantity, unit, location, expires_at, confidence,
              selected, is_food, allergen_warnings_json, operator_notes_json
       FROM intake_draft_items
       WHERE user_id = $1 AND draft_id = $2
       ORDER BY sort_order ASC`,
      [userId, row.id],
    ),
  ]);

  const receiptImageIds =
    imagesRes.rows.length > 0
      ? imagesRes.rows.map((r) => r.receipt_image_id)
      : [row.receipt_image_id];

  const pipelineSummary = parseJsonColumn<ReceiptPipelineSummary | null>(
    row.pipeline_summary_json,
    null,
  );

  return {
    id: row.id,
    receiptImageId: row.receipt_image_id,
    receiptImageIds,
    status: row.status,
    duplicateOfDraftId: row.duplicate_of_draft_id,
    purchasedAt: toNullableIsoString(row.purchased_at),
    errorSummary: row.error_summary,
    items: itemsRes.rows.map(mapIntakeDraftItem),
    cacheHit: row.cache_hit,
    pipelineSummary,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    confirmedAt: toNullableIsoString(row.confirmed_at),
  };
}

export class PgIntakeDraftRepository implements IntakeDraftRepository {
  private readonly userId: string;

  constructor(
    private readonly txManager: PgTransactionManager,
    userId: string,
  ) {
    this.userId = assertSafeUserId(userId);
  }

  async createReceiptImage(image: ReceiptImage): Promise<ReceiptImage> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ReceiptImageRow>(
        `INSERT INTO receipt_images (
           id, user_id, sha256, source_type, mime_type, size_bytes,
           object_key, created_at, purged_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, user_id, sha256, source_type, mime_type, size_bytes,
                   object_key, created_at, purged_at`,
        [
          image.id,
          this.userId,
          image.sha256,
          image.sourceType,
          image.mimeType,
          image.sizeBytes,
          image.objectKey,
          image.createdAt,
          image.purgedAt,
        ],
      );
      return mapReceiptImage(res.rows[0]!);
    });
  }

  async findReceiptImageBySha256(
    sha256: string,
  ): Promise<ReceiptImage | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ReceiptImageRow>(
        `SELECT id, user_id, sha256, source_type, mime_type, size_bytes,
                object_key, created_at, purged_at
         FROM receipt_images
         WHERE user_id = $1 AND sha256 = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [this.userId, sha256],
      );
      return res.rows[0] ? mapReceiptImage(res.rows[0]) : null;
    });
  }

  async findReceiptImageByObjectKey(
    objectKey: string,
  ): Promise<ReceiptImage | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ReceiptImageRow>(
        `SELECT id, user_id, sha256, source_type, mime_type, size_bytes,
                object_key, created_at, purged_at
         FROM receipt_images
         WHERE user_id = $1 AND object_key = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [this.userId, objectKey],
      );
      return res.rows[0] ? mapReceiptImage(res.rows[0]) : null;
    });
  }

  async getReceiptStorageStats(): Promise<ReceiptStorageStats> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const totalsRes = await client.query<{
        unpurged_count: string;
        unpurged_bytes: string;
        purged_count: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE purged_at IS NULL) AS unpurged_count,
           COALESCE(SUM(size_bytes) FILTER (WHERE purged_at IS NULL), 0) AS unpurged_bytes,
           COUNT(*) FILTER (WHERE purged_at IS NOT NULL) AS purged_count
         FROM receipt_images
         WHERE user_id = $1`,
        [this.userId],
      );

      const purgeableRes = await client.query<{
        purgeable_count: string;
        purgeable_bytes: string;
      }>(
        `SELECT
           COUNT(*) AS purgeable_count,
           COALESCE(SUM(ri.size_bytes), 0) AS purgeable_bytes
         FROM receipt_images ri
         WHERE ri.user_id = $1
           AND ri.purged_at IS NULL
           AND EXISTS (
             SELECT 1
             FROM intake_drafts d
             LEFT JOIN intake_draft_images idi
               ON idi.user_id = d.user_id AND idi.draft_id = d.id
             WHERE d.user_id = ri.user_id
               AND (d.receipt_image_id = ri.id OR idi.receipt_image_id = ri.id)
               AND d.status IN ('confirmed', 'failed', 'cancelled')
           )
           AND NOT EXISTS (
             SELECT 1
             FROM intake_drafts d
             LEFT JOIN intake_draft_images idi
               ON idi.user_id = d.user_id AND idi.draft_id = d.id
             WHERE d.user_id = ri.user_id
               AND (d.receipt_image_id = ri.id OR idi.receipt_image_id = ri.id)
               AND d.status = 'pending_review'
           )`,
        [this.userId],
      );

      const totals = totalsRes.rows[0]!;
      const purgeable = purgeableRes.rows[0]!;
      return {
        unpurgedCount: toInt(totals.unpurged_count),
        unpurgedBytes: toInt(totals.unpurged_bytes),
        purgedCount: toInt(totals.purged_count),
        purgeableCount: toInt(purgeable.purgeable_count),
        purgeableBytes: toInt(purgeable.purgeable_bytes),
      };
    });
  }

  async listPurgeableReceiptImages(params: {
    olderThanIso?: string;
    includeFailed: boolean;
    includeCancelled: boolean;
  }): Promise<ReceiptImage[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const allowedStatuses = ["confirmed"];
      if (params.includeFailed) allowedStatuses.push("failed");
      if (params.includeCancelled) allowedStatuses.push("cancelled");

      const queryParams: unknown[] = [this.userId, allowedStatuses];
      let olderClause = "";
      if (params.olderThanIso) {
        queryParams.push(params.olderThanIso);
        olderClause = `AND ri.created_at <= $${queryParams.length}`;
      }

      const res = await client.query<ReceiptImageRow>(
        `SELECT ri.id, ri.user_id, ri.sha256, ri.source_type, ri.mime_type,
                ri.size_bytes, ri.object_key, ri.created_at, ri.purged_at
         FROM receipt_images ri
         WHERE ri.user_id = $1
           AND ri.purged_at IS NULL
           ${olderClause}
           AND EXISTS (
             SELECT 1
             FROM intake_drafts d
             LEFT JOIN intake_draft_images idi
               ON idi.user_id = d.user_id AND idi.draft_id = d.id
             WHERE d.user_id = ri.user_id
               AND (d.receipt_image_id = ri.id OR idi.receipt_image_id = ri.id)
               AND d.status = ANY($2::text[])
           )
           AND NOT EXISTS (
             SELECT 1
             FROM intake_drafts d
             LEFT JOIN intake_draft_images idi
               ON idi.user_id = d.user_id AND idi.draft_id = d.id
             WHERE d.user_id = ri.user_id
               AND (d.receipt_image_id = ri.id OR idi.receipt_image_id = ri.id)
               AND d.status = 'pending_review'
           )
         ORDER BY ri.created_at ASC`,
        queryParams,
      );
      return res.rows.map(mapReceiptImage);
    });
  }

  async markReceiptImagePurged(
    id: string,
    purgedAt: string,
  ): Promise<ReceiptImage | null> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<ReceiptImageRow>(
        `UPDATE receipt_images
         SET purged_at = $3
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, sha256, source_type, mime_type, size_bytes,
                   object_key, created_at, purged_at`,
        [this.userId, id, purgedAt],
      );
      return res.rows[0] ? mapReceiptImage(res.rows[0]) : null;
    });
  }

  async deleteReceiptImage(id: string): Promise<boolean> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query(
        `DELETE FROM receipt_images WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async listOrphanReceiptImages(olderThanIso: string): Promise<ReceiptImage[]> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<ReceiptImageRow>(
        `SELECT ri.id, ri.user_id, ri.sha256, ri.source_type, ri.mime_type,
                ri.size_bytes, ri.object_key, ri.created_at, ri.purged_at
         FROM receipt_images ri
         WHERE ri.user_id = $1
           AND ri.created_at <= $2
           AND NOT EXISTS (
             SELECT 1 FROM intake_drafts d
             WHERE d.user_id = ri.user_id AND d.receipt_image_id = ri.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM intake_draft_images idi
             WHERE idi.user_id = ri.user_id AND idi.receipt_image_id = ri.id
           )
         ORDER BY ri.created_at ASC`,
        [this.userId, olderThanIso],
      );
      return res.rows.map(mapReceiptImage);
    });
  }

  async findLatestDraftByReceiptImageId(
    receiptImageId: string,
  ): Promise<IntakeDraft | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<IntakeDraftRow>(
        `SELECT d.id, d.user_id, d.receipt_image_id, d.status,
                d.duplicate_of_draft_id, d.cache_hit, d.pipeline_summary_json,
                d.purchased_at, d.error_summary, d.created_at, d.updated_at,
                d.confirmed_at
         FROM intake_drafts d
         WHERE d.user_id = $1
           AND (
             d.receipt_image_id = $2
             OR EXISTS (
               SELECT 1 FROM intake_draft_images idi
               WHERE idi.user_id = d.user_id
                 AND idi.draft_id = d.id
                 AND idi.receipt_image_id = $2
             )
           )
         ORDER BY d.created_at DESC
         LIMIT 1`,
        [this.userId, receiptImageId],
      );
      if (!res.rows[0]) return null;
      return hydrateDraft(client, this.userId, res.rows[0]);
    });
  }

  async findReusableDraftByImageHashes(
    sha256List: string[],
  ): Promise<IntakeDraft | null> {
    if (sha256List.length === 0) return null;

    return this.txManager.withTenantRead(this.userId, async (client) => {
      const candidatesRes = await client.query<
        IntakeDraftRow & { hashes: string[] }
      >(
        `SELECT d.id, d.user_id, d.receipt_image_id, d.status,
                d.duplicate_of_draft_id, d.cache_hit, d.pipeline_summary_json,
                d.purchased_at, d.error_summary, d.created_at, d.updated_at,
                d.confirmed_at,
                COALESCE(
                  (
                    SELECT ARRAY_AGG(ri.sha256 ORDER BY idi.sort_order ASC)
                    FROM intake_draft_images idi
                    JOIN receipt_images ri
                      ON ri.user_id = idi.user_id AND ri.id = idi.receipt_image_id
                    WHERE idi.user_id = d.user_id AND idi.draft_id = d.id
                  ),
                  ARRAY(
                    SELECT ri2.sha256
                    FROM receipt_images ri2
                    WHERE ri2.user_id = d.user_id AND ri2.id = d.receipt_image_id
                  )
                ) AS hashes
         FROM intake_drafts d
         WHERE d.user_id = $1
           AND d.status IN ('pending_review', 'confirmed')
         ORDER BY d.created_at DESC`,
        [this.userId],
      );

      for (const row of candidatesRes.rows) {
        if (
          row.hashes.length === sha256List.length &&
          row.hashes.every((h, idx) => h === sha256List[idx])
        ) {
          return hydrateDraft(client, this.userId, row);
        }
      }
      return null;
    });
  }

  async createDraft(draft: IntakeDraft): Promise<IntakeDraft> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<IntakeDraftRow>(
        `INSERT INTO intake_drafts (
           id, user_id, receipt_image_id, status, duplicate_of_draft_id,
           cache_hit, pipeline_summary_json, purchased_at, error_summary,
           created_at, updated_at, confirmed_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12)
         RETURNING id, user_id, receipt_image_id, status, duplicate_of_draft_id,
                   cache_hit, pipeline_summary_json, purchased_at, error_summary,
                   created_at, updated_at, confirmed_at`,
        [
          draft.id,
          this.userId,
          draft.receiptImageId,
          draft.status,
          draft.duplicateOfDraftId,
          draft.cacheHit ?? false,
          draft.pipelineSummary ? JSON.stringify(draft.pipelineSummary) : null,
          draft.purchasedAt,
          draft.errorSummary,
          draft.createdAt,
          draft.updatedAt,
          draft.confirmedAt,
        ],
      );

      const imageIds =
        draft.receiptImageIds && draft.receiptImageIds.length > 0
          ? draft.receiptImageIds
          : [draft.receiptImageId];
      for (let i = 0; i < imageIds.length; i += 1) {
        await client.query(
          `INSERT INTO intake_draft_images (
             user_id, draft_id, receipt_image_id, sort_order
           )
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, draft_id, receipt_image_id) DO UPDATE
             SET sort_order = EXCLUDED.sort_order`,
          [this.userId, draft.id, imageIds[i], i],
        );
      }

      for (let i = 0; i < draft.items.length; i += 1) {
        const item = draft.items[i]!;
        await client.query(
          `INSERT INTO intake_draft_items (
             id, user_id, draft_id, sort_order, raw_text, name, canonical_name,
             category, quantity, unit, location, expires_at, confidence,
             selected, is_food, allergen_warnings_json, operator_notes_json
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb)`,
          [
            item.id,
            this.userId,
            draft.id,
            i,
            item.rawText,
            item.name,
            item.canonicalName ?? null,
            item.category,
            item.quantity,
            item.unit,
            item.location,
            item.expiresAt,
            item.confidence,
            item.selected,
            item.isFood,
            item.allergenWarnings !== undefined
              ? JSON.stringify(item.allergenWarnings)
              : null,
            item.operatorNotes !== undefined
              ? JSON.stringify(item.operatorNotes)
              : null,
          ],
        );
      }

      return hydrateDraft(client, this.userId, res.rows[0]!);
    });
  }

  async findDraftById(id: string): Promise<IntakeDraft | null> {
    return this.txManager.withTenantRead(this.userId, async (client) => {
      const res = await client.query<IntakeDraftRow>(
        `SELECT id, user_id, receipt_image_id, status, duplicate_of_draft_id,
                cache_hit, pipeline_summary_json, purchased_at, error_summary,
                created_at, updated_at, confirmed_at
         FROM intake_drafts
         WHERE user_id = $1 AND id = $2`,
        [this.userId, id],
      );
      if (!res.rows[0]) return null;
      return hydrateDraft(client, this.userId, res.rows[0]);
    });
  }

  async updateDraft(draft: IntakeDraft): Promise<IntakeDraft> {
    return this.txManager.withTenantWrite(this.userId, async (client) => {
      const res = await client.query<IntakeDraftRow>(
        `UPDATE intake_drafts
         SET status = $3,
             duplicate_of_draft_id = $4,
             cache_hit = $5,
             pipeline_summary_json = $6::jsonb,
             purchased_at = $7,
             error_summary = $8,
             updated_at = $9,
             confirmed_at = $10
         WHERE user_id = $1 AND id = $2
         RETURNING id, user_id, receipt_image_id, status, duplicate_of_draft_id,
                   cache_hit, pipeline_summary_json, purchased_at, error_summary,
                   created_at, updated_at, confirmed_at`,
        [
          this.userId,
          draft.id,
          draft.status,
          draft.duplicateOfDraftId,
          draft.cacheHit ?? false,
          draft.pipelineSummary ? JSON.stringify(draft.pipelineSummary) : null,
          draft.purchasedAt,
          draft.errorSummary,
          draft.updatedAt,
          draft.confirmedAt,
        ],
      );
      if (!res.rows[0]) {
        throw new Error(`IntakeDraft not found for update: ${draft.id}`);
      }

      await client.query(
        `DELETE FROM intake_draft_items WHERE user_id = $1 AND draft_id = $2`,
        [this.userId, draft.id],
      );

      for (let i = 0; i < draft.items.length; i += 1) {
        const item = draft.items[i]!;
        await client.query(
          `INSERT INTO intake_draft_items (
             id, user_id, draft_id, sort_order, raw_text, name, canonical_name,
             category, quantity, unit, location, expires_at, confidence,
             selected, is_food, allergen_warnings_json, operator_notes_json
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb)`,
          [
            item.id,
            this.userId,
            draft.id,
            i,
            item.rawText,
            item.name,
            item.canonicalName ?? null,
            item.category,
            item.quantity,
            item.unit,
            item.location,
            item.expiresAt,
            item.confidence,
            item.selected,
            item.isFood,
            item.allergenWarnings !== undefined
              ? JSON.stringify(item.allergenWarnings)
              : null,
            item.operatorNotes !== undefined
              ? JSON.stringify(item.operatorNotes)
              : null,
          ],
        );
      }

      return hydrateDraft(client, this.userId, res.rows[0]);
    });
  }
}
