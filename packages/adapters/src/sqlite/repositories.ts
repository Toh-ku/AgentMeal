import type {
  AuditEvent,
  IntakeDraft,
  IntakeDraftItem,
  InventoryItem,
  ListInventoryQuery,
  PantryStaple,
  ReceiptImage,
  ReceiptPipelineSummary,
  ReceiptStorageStats,
  UserProfile,
} from "@agent-meal/protocol";
import {
  redact,
  type AuditRepository,
  type IntakeDraftRepository,
  type InventoryRepository,
  type ProfileRepository,
} from "@agent-meal/core";
import {
  assertSafeUserId,
  parseJsonColumn,
  type SqliteDatabase,
} from "./database.js";

interface InventoryRow {
  id: string;
  user_id: string;
  name: string;
  category: string;
  quantity: number;
  unit: string;
  location: InventoryItem["location"];
  purchased_at: string;
  expires_at: string | null;
  source_draft_id: string | null;
  status: InventoryItem["status"];
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function mapInventoryRow(row: InventoryRow): InventoryItem {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    quantity: row.quantity,
    unit: row.unit,
    location: row.location,
    purchasedAt: row.purchased_at,
    expiresAt: row.expires_at,
    sourceDraftId: row.source_draft_id,
    status: row.status,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SqliteInventoryRepository implements InventoryRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  create(item: InventoryItem): InventoryItem {
    this.sqlite
      .prepareCached(
        `INSERT INTO inventory_items (
          id, user_id, name, category, quantity, unit, location,
          purchased_at, expires_at, source_draft_id, status, notes,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
    return structuredClone(item);
  }

  createMany(items: InventoryItem[]): InventoryItem[] {
    return this.sqlite.runInTransaction(() =>
      items.map((item) => this.create(item)),
    );
  }

  findById(id: string): InventoryItem | null {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM inventory_items WHERE user_id = ? AND id = ?",
      )
      .get(this.userId, id) as InventoryRow | undefined;
    return row ? mapInventoryRow(row) : null;
  }

  findBySourceDraftId(draftId: string): InventoryItem[] {
    const rows = this.sqlite
      .prepareCached(
        "SELECT * FROM inventory_items WHERE user_id = ? AND source_draft_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(this.userId, draftId) as unknown as InventoryRow[];
    return rows.map(mapInventoryRow);
  }

  list(query: ListInventoryQuery = {}): InventoryItem[] {
    const clauses: string[] = ["user_id = ?"];
    const params: Array<string | number> = [this.userId];

    if (query.query) {
      clauses.push("LOWER(name) LIKE ?");
      params.push(`%${query.query.toLowerCase()}%`);
    }
    if (query.category) {
      clauses.push("category = ?");
      params.push(query.category);
    }
    if (query.location) {
      clauses.push("location = ?");
      params.push(query.location);
    }
    if (query.status) {
      clauses.push("status = ?");
      params.push(query.status);
    }

    const where = `WHERE ${clauses.join(" AND ")}`;
    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM inventory_items ${where} ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as unknown as InventoryRow[];

    return rows.map(mapInventoryRow);
  }

  listExpiring(params: {
    maxExpiresAtIso: string;
    includeExpired: boolean;
    minExpiresAtIso?: string;
    limit: number;
  }): InventoryItem[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(params.limit)));
    if (!params.includeExpired && params.minExpiresAtIso) {
      const rows = this.sqlite
        .prepareCached(
          `SELECT * FROM inventory_items
           WHERE user_id = ?
             AND status IN ('active', 'low')
             AND expires_at IS NOT NULL
             AND expires_at >= ?
             AND expires_at <= ?
           ORDER BY expires_at ASC, id ASC
           LIMIT ?`,
        )
        .all(
          this.userId,
          params.minExpiresAtIso,
          params.maxExpiresAtIso,
          safeLimit,
        ) as unknown as InventoryRow[];
      return rows.map(mapInventoryRow);
    }

    const rows = this.sqlite
      .prepareCached(
        `SELECT * FROM inventory_items
         WHERE user_id = ?
           AND status IN ('active', 'low')
           AND expires_at IS NOT NULL
           AND expires_at <= ?
         ORDER BY expires_at ASC, id ASC
         LIMIT ?`,
      )
      .all(
        this.userId,
        params.maxExpiresAtIso,
        safeLimit,
      ) as unknown as InventoryRow[];
    return rows.map(mapInventoryRow);
  }

  update(item: InventoryItem): InventoryItem {
    this.sqlite
      .prepareCached(
        `UPDATE inventory_items
         SET name = ?, category = ?, quantity = ?, unit = ?, location = ?,
             expires_at = ?, status = ?, notes = ?, updated_at = ?
         WHERE user_id = ? AND id = ?`,
      )
      .run(
        item.name,
        item.category,
        item.quantity,
        item.unit,
        item.location,
        item.expiresAt,
        item.status,
        item.notes,
        item.updatedAt,
        this.userId,
        item.id,
      );
    return structuredClone(item);
  }

  delete(id: string): boolean {
    const res = this.sqlite
      .prepareCached("DELETE FROM inventory_items WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(res.changes) > 0;
  }
}

interface ReceiptImageRow {
  id: string;
  user_id: string;
  sha256: string;
  source_type: ReceiptImage["sourceType"];
  mime_type: ReceiptImage["mimeType"];
  size_bytes: number;
  relative_path: string;
  created_at: string;
  purged_at: string | null;
}

interface IntakeDraftRow {
  id: string;
  user_id: string;
  receipt_image_id: string;
  status: IntakeDraft["status"];
  duplicate_of_draft_id: string | null;
  purchased_at: string | null;
  error_summary: string | null;
  cache_hit: number;
  pipeline_summary_json: string | null;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
}

interface IntakeDraftItemRow {
  id: string;
  user_id: string;
  draft_id: string;
  sort_order: number;
  raw_text: string;
  name: string;
  category: string;
  quantity: number;
  unit: string;
  location: IntakeDraftItem["location"];
  expires_at: string | null;
  confidence: number;
  selected: number;
  is_food: number;
  canonical_name: string | null;
  allergen_warnings_json: string | null;
  operator_notes_json: string | null;
}

interface ReceiptStatsRow {
  unpurged_count: number;
  unpurged_bytes: number;
  purged_count: number;
  purgeable_count: number;
  purgeable_bytes: number;
}

function mapReceiptImageRow(row: ReceiptImageRow): ReceiptImage {
  return {
    id: row.id,
    sha256: row.sha256,
    sourceType: row.source_type,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    relativePath: row.relative_path,
    createdAt: row.created_at,
    purgedAt: row.purged_at,
  };
}

function mapDraftItemRow(row: IntakeDraftItemRow): IntakeDraftItem {
  const item: IntakeDraftItem = {
    id: row.id,
    rawText: row.raw_text,
    name: row.name,
    category: row.category,
    quantity: row.quantity,
    unit: row.unit,
    location: row.location,
    expiresAt: row.expires_at,
    confidence: row.confidence,
    selected: row.selected === 1,
    isFood: row.is_food === 1,
  };
  if (row.canonical_name !== null && row.canonical_name !== undefined) {
    item.canonicalName = row.canonical_name;
  }
  if (
    row.allergen_warnings_json !== null &&
    row.allergen_warnings_json !== undefined
  ) {
    const warnings = parseJsonColumn<string[] | null>(
      row.allergen_warnings_json,
      null,
    );
    if (Array.isArray(warnings)) {
      item.allergenWarnings = warnings;
    }
  }
  if (
    row.operator_notes_json !== null &&
    row.operator_notes_json !== undefined
  ) {
    const notes = parseJsonColumn<string[] | null>(
      row.operator_notes_json,
      null,
    );
    if (Array.isArray(notes)) {
      item.operatorNotes = notes;
    }
  }
  return item;
}

export class SqliteIntakeDraftRepository implements IntakeDraftRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  createReceiptImage(image: ReceiptImage): ReceiptImage {
    this.sqlite
      .prepareCached(
        `INSERT INTO receipt_images (
          id, user_id, sha256, source_type, mime_type, size_bytes, relative_path, created_at, purged_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        image.id,
        this.userId,
        image.sha256,
        image.sourceType,
        image.mimeType,
        image.sizeBytes,
        image.relativePath,
        image.createdAt,
        image.purgedAt,
      );
    return structuredClone(image);
  }

  private findReceiptImageById(id: string): ReceiptImage | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM receipt_images WHERE user_id = ? AND id = ?")
      .get(this.userId, id) as ReceiptImageRow | undefined;
    return row ? mapReceiptImageRow(row) : null;
  }

  findReceiptImageBySha256(sha256: string): ReceiptImage | null {
    const row = this.sqlite
      .prepareCached(
        "SELECT * FROM receipt_images WHERE user_id = ? AND sha256 = ? ORDER BY created_at ASC, id ASC LIMIT 1",
      )
      .get(this.userId, sha256) as ReceiptImageRow | undefined;
    return row ? mapReceiptImageRow(row) : null;
  }

  private static readonly LATEST_DRAFT_STATUS_SUBQUERY = `(
    SELECT d.status
    FROM intake_drafts d
    WHERE d.user_id = ri.user_id
      AND (
        d.receipt_image_id = ri.id
        OR EXISTS (
          SELECT 1 FROM intake_draft_images idi
          WHERE idi.user_id = ri.user_id
            AND idi.draft_id = d.id
            AND idi.receipt_image_id = ri.id
        )
      )
    ORDER BY d.created_at DESC, d.rowid DESC
    LIMIT 1
  )`;

  getReceiptStorageStats(): ReceiptStorageStats {
    const row = this.sqlite
      .prepareCached(
        `WITH latest_draft AS (
          SELECT
            ri.id AS image_id,
            ri.size_bytes AS size_bytes,
            ri.purged_at AS purged_at,
            ${SqliteIntakeDraftRepository.LATEST_DRAFT_STATUS_SUBQUERY} AS latest_status
          FROM receipt_images ri
          WHERE ri.user_id = ?
        )
        SELECT
          COALESCE(SUM(CASE WHEN purged_at IS NULL THEN 1 ELSE 0 END), 0) AS unpurged_count,
          COALESCE(SUM(CASE WHEN purged_at IS NULL THEN size_bytes ELSE 0 END), 0) AS unpurged_bytes,
          COALESCE(SUM(CASE WHEN purged_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS purged_count,
          COALESCE(SUM(CASE WHEN purged_at IS NULL AND latest_status IS NOT NULL AND latest_status != 'pending_review' THEN 1 ELSE 0 END), 0) AS purgeable_count,
          COALESCE(SUM(CASE WHEN purged_at IS NULL AND latest_status IS NOT NULL AND latest_status != 'pending_review' THEN size_bytes ELSE 0 END), 0) AS purgeable_bytes
        FROM latest_draft`,
      )
      .get(this.userId) as ReceiptStatsRow | undefined;

    return {
      unpurgedCount: Number(row?.unpurged_count ?? 0),
      unpurgedBytes: Number(row?.unpurged_bytes ?? 0),
      purgedCount: Number(row?.purged_count ?? 0),
      purgeableCount: Number(row?.purgeable_count ?? 0),
      purgeableBytes: Number(row?.purgeable_bytes ?? 0),
    };
  }

  listPurgeableReceiptImages(params: {
    olderThanIso?: string;
    includeFailed: boolean;
    includeCancelled: boolean;
  }): ReceiptImage[] {
    const rows = this.sqlite
      .prepareCached(
        `SELECT ri.*
         FROM (
           SELECT
             ri.*,
             ${SqliteIntakeDraftRepository.LATEST_DRAFT_STATUS_SUBQUERY} AS latest_status
           FROM receipt_images ri
           WHERE ri.user_id = ?
             AND ri.purged_at IS NULL
             AND (? IS NULL OR ri.created_at <= ?)
         ) ri
         WHERE ri.latest_status IS NOT NULL
           AND ri.latest_status != 'pending_review'
           AND (ri.latest_status != 'failed' OR ? = 1)
           AND (ri.latest_status != 'cancelled' OR ? = 1)
         ORDER BY ri.created_at ASC, ri.id ASC`,
      )
      .all(
        this.userId,
        params.olderThanIso ?? null,
        params.olderThanIso ?? null,
        params.includeFailed ? 1 : 0,
        params.includeCancelled ? 1 : 0,
      ) as unknown as ReceiptImageRow[];
    return rows.map(mapReceiptImageRow);
  }

  markReceiptImagePurged(id: string, purgedAt: string): ReceiptImage | null {
    const res = this.sqlite
      .prepareCached(
        "UPDATE receipt_images SET purged_at = ? WHERE user_id = ? AND id = ?",
      )
      .run(purgedAt, this.userId, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findReceiptImageById(id);
  }

  deleteReceiptImage(id: string): boolean {
    const res = this.sqlite
      .prepareCached("DELETE FROM receipt_images WHERE user_id = ? AND id = ?")
      .run(this.userId, id);
    return Number(res.changes) > 0;
  }

  listOrphanReceiptImages(olderThanIso: string): ReceiptImage[] {
    const rows = this.sqlite
      .prepareCached(
        `SELECT ri.*
         FROM receipt_images ri
         WHERE ri.user_id = ?
           AND ri.purged_at IS NULL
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
         ORDER BY ri.created_at ASC, ri.id ASC`,
      )
      .all(this.userId, olderThanIso) as unknown as ReceiptImageRow[];
    return rows.map(mapReceiptImageRow);
  }

  findLatestDraftByReceiptImageId(receiptImageId: string): IntakeDraft | null {
    const row = this.sqlite
      .prepareCached(
        `SELECT d.* FROM intake_drafts d
         WHERE d.user_id = ?
           AND (
             d.receipt_image_id = ?
             OR EXISTS (
               SELECT 1 FROM intake_draft_images idi
               WHERE idi.user_id = d.user_id
                 AND idi.draft_id = d.id
                 AND idi.receipt_image_id = ?
             )
           )
         ORDER BY d.created_at DESC, d.rowid DESC
         LIMIT 1`,
      )
      .get(this.userId, receiptImageId, receiptImageId) as
      | IntakeDraftRow
      | undefined;
    return row ? this.hydrateDraft(row) : null;
  }

  findReusableDraftByImageHashes(sha256List: string[]): IntakeDraft | null {
    if (sha256List.length === 0) return null;
    const firstHash = sha256List[0]!;
    const candidates = this.sqlite
      .prepareCached(
        `SELECT d.* FROM intake_drafts d
         WHERE d.user_id = ?
           AND d.status IN ('pending_review', 'confirmed')
           AND (
             EXISTS (
               SELECT 1
               FROM intake_draft_images idi
               JOIN receipt_images ri
                 ON ri.user_id = idi.user_id AND ri.id = idi.receipt_image_id
               WHERE idi.user_id = d.user_id
                 AND idi.draft_id = d.id
                 AND ri.sha256 = ?
             )
             OR (
               NOT EXISTS (
                 SELECT 1 FROM intake_draft_images idi
                 WHERE idi.user_id = d.user_id AND idi.draft_id = d.id
               )
               AND EXISTS (
                 SELECT 1 FROM receipt_images ri
                 WHERE ri.user_id = d.user_id
                   AND ri.id = d.receipt_image_id
                   AND ri.sha256 = ?
               )
             )
           )
         ORDER BY d.created_at DESC, d.rowid DESC`,
      )
      .all(this.userId, firstHash, firstHash) as unknown as IntakeDraftRow[];

    const getOrderedHashesStmt = this.sqlite.prepareCached(
      `SELECT ri.sha256
       FROM intake_draft_images idi
       JOIN receipt_images ri
         ON ri.user_id = idi.user_id AND ri.id = idi.receipt_image_id
       WHERE idi.user_id = ? AND idi.draft_id = ?
       ORDER BY idi.sort_order ASC`,
    );
    const getPrimaryHashStmt = this.sqlite.prepareCached(
      `SELECT ri.sha256
       FROM receipt_images ri
       WHERE ri.user_id = ? AND ri.id = ?`,
    );

    for (const candidate of candidates) {
      const joinedRows = getOrderedHashesStmt.all(
        this.userId,
        candidate.id,
      ) as unknown as Array<{ sha256: string }>;
      let hashes: string[];
      if (joinedRows.length > 0) {
        hashes = joinedRows.map((r) => r.sha256);
      } else {
        const primaryRow = getPrimaryHashStmt.get(
          this.userId,
          candidate.receipt_image_id,
        ) as { sha256: string } | undefined;
        hashes = primaryRow ? [primaryRow.sha256] : [];
      }

      if (
        hashes.length === sha256List.length &&
        hashes.every((h, idx) => h === sha256List[idx])
      ) {
        return this.hydrateDraft(candidate);
      }
    }

    return null;
  }

  createDraft(draft: IntakeDraft): IntakeDraft {
    const imageIds =
      draft.receiptImageIds && draft.receiptImageIds.length > 0
        ? Array.from(new Set(draft.receiptImageIds))
        : [draft.receiptImageId];
    return this.sqlite.runInTransaction(() => {
      this.sqlite
        .prepareCached(
          `INSERT INTO intake_drafts (
            id, user_id, receipt_image_id, status, duplicate_of_draft_id,
            purchased_at, error_summary, cache_hit, pipeline_summary_json,
            created_at, updated_at, confirmed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          draft.id,
          this.userId,
          draft.receiptImageId,
          draft.status,
          draft.duplicateOfDraftId,
          draft.purchasedAt,
          draft.errorSummary,
          draft.cacheHit ? 1 : 0,
          draft.pipelineSummary ? JSON.stringify(draft.pipelineSummary) : null,
          draft.createdAt,
          draft.updatedAt,
          draft.confirmedAt,
        );

      const insertImage = this.sqlite.prepareCached(
        `INSERT OR IGNORE INTO intake_draft_images (
          user_id, draft_id, receipt_image_id, sort_order
        ) VALUES (?, ?, ?, ?)`,
      );
      imageIds.forEach((imgId, index) => {
        insertImage.run(this.userId, draft.id, imgId, index);
      });

      this.replaceItems(draft.id, draft.items);
      return structuredClone({
        ...draft,
        receiptImageIds: imageIds,
      });
    });
  }

  findDraftById(id: string): IntakeDraft | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM intake_drafts WHERE user_id = ? AND id = ?")
      .get(this.userId, id) as IntakeDraftRow | undefined;
    return row ? this.hydrateDraft(row) : null;
  }

  updateDraft(draft: IntakeDraft): IntakeDraft {
    return this.sqlite.runInTransaction(() => {
      const res = this.sqlite
        .prepareCached(
          `UPDATE intake_drafts
           SET status = ?, purchased_at = ?, error_summary = ?,
               cache_hit = ?, pipeline_summary_json = ?,
               updated_at = ?, confirmed_at = ?
           WHERE user_id = ? AND id = ?`,
        )
        .run(
          draft.status,
          draft.purchasedAt,
          draft.errorSummary,
          draft.cacheHit ? 1 : 0,
          draft.pipelineSummary ? JSON.stringify(draft.pipelineSummary) : null,
          draft.updatedAt,
          draft.confirmedAt,
          this.userId,
          draft.id,
        );

      if (Number(res.changes) > 0) {
        this.replaceItems(draft.id, draft.items);
      }
      return structuredClone(draft);
    });
  }

  private replaceItems(draftId: string, items: IntakeDraftItem[]): void {
    this.sqlite
      .prepareCached(
        "DELETE FROM intake_draft_items WHERE user_id = ? AND draft_id = ?",
      )
      .run(this.userId, draftId);

    const insert = this.sqlite.prepareCached(
      `INSERT INTO intake_draft_items (
        id, user_id, draft_id, sort_order, raw_text, name, category,
        quantity, unit, location, expires_at, confidence, selected, is_food,
        canonical_name, allergen_warnings_json, operator_notes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    items.forEach((item, index) => {
      insert.run(
        item.id,
        this.userId,
        draftId,
        index,
        item.rawText,
        item.name,
        item.category,
        item.quantity,
        item.unit,
        item.location,
        item.expiresAt,
        item.confidence,
        item.selected ? 1 : 0,
        item.isFood ? 1 : 0,
        item.canonicalName ?? null,
        item.allergenWarnings !== undefined
          ? JSON.stringify(item.allergenWarnings)
          : null,
        item.operatorNotes !== undefined
          ? JSON.stringify(item.operatorNotes)
          : null,
      );
    });
  }

  private hydrateDraft(row: IntakeDraftRow): IntakeDraft {
    const itemRows = this.sqlite
      .prepareCached(
        "SELECT * FROM intake_draft_items WHERE user_id = ? AND draft_id = ? ORDER BY sort_order ASC",
      )
      .all(this.userId, row.id) as unknown as IntakeDraftItemRow[];
    const imageRows = this.sqlite
      .prepareCached(
        "SELECT receipt_image_id FROM intake_draft_images WHERE user_id = ? AND draft_id = ? ORDER BY sort_order ASC",
      )
      .all(this.userId, row.id) as unknown as Array<{
      receipt_image_id: string;
    }>;
    const receiptImageIds =
      imageRows.length > 0
        ? imageRows.map((r) => r.receipt_image_id)
        : [row.receipt_image_id];

    const pipelineSummary =
      row.pipeline_summary_json !== null &&
      row.pipeline_summary_json !== undefined
        ? parseJsonColumn<ReceiptPipelineSummary | null>(
            row.pipeline_summary_json,
            null,
          )
        : null;

    return {
      id: row.id,
      receiptImageId: row.receipt_image_id,
      receiptImageIds,
      status: row.status,
      duplicateOfDraftId: row.duplicate_of_draft_id,
      purchasedAt: row.purchased_at,
      errorSummary: row.error_summary,
      items: itemRows.map(mapDraftItemRow),
      cacheHit: Boolean(row.cache_hit),
      pipelineSummary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      confirmedAt: row.confirmed_at,
    };
  }
}

interface ProfileRow {
  user_id: string;
  allergens_json: string;
  dislikes_json: string;
  tastes_json: string;
  default_servings: number;
  appliances_json: string;
  pantry_staples_json: string;
  default_max_prep_minutes: number | null;
  onboarding_completed_at: string | null;
  updated_at: string;
}

export class SqliteProfileRepository implements ProfileRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  get(): UserProfile | null {
    const row = this.sqlite
      .prepareCached("SELECT * FROM user_profiles WHERE user_id = ?")
      .get(this.userId) as ProfileRow | undefined;
    if (!row) return null;
    return {
      id: "default",
      allergens: parseJsonColumn<string[]>(row.allergens_json, []),
      dislikes: parseJsonColumn<string[]>(row.dislikes_json, []),
      tastes: parseJsonColumn<string[]>(row.tastes_json, []),
      defaultServings: row.default_servings,
      appliances: parseJsonColumn<string[]>(row.appliances_json, []),
      pantryStaples: parseJsonColumn<PantryStaple[]>(
        row.pantry_staples_json,
        [],
      ),
      defaultMaxPrepMinutes: row.default_max_prep_minutes,
      onboardingCompletedAt: row.onboarding_completed_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  save(profile: UserProfile): UserProfile {
    this.sqlite
      .prepareCached(
        `INSERT INTO user_profiles (
          user_id, allergens_json, dislikes_json, tastes_json, default_servings,
          appliances_json, pantry_staples_json, default_max_prep_minutes,
          onboarding_completed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          allergens_json = excluded.allergens_json,
          dislikes_json = excluded.dislikes_json,
          tastes_json = excluded.tastes_json,
          default_servings = excluded.default_servings,
          appliances_json = excluded.appliances_json,
          pantry_staples_json = excluded.pantry_staples_json,
          default_max_prep_minutes = excluded.default_max_prep_minutes,
          onboarding_completed_at = excluded.onboarding_completed_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        this.userId,
        JSON.stringify(profile.allergens),
        JSON.stringify(profile.dislikes),
        JSON.stringify(profile.tastes),
        profile.defaultServings,
        JSON.stringify(profile.appliances),
        JSON.stringify(profile.pantryStaples),
        profile.defaultMaxPrepMinutes,
        profile.onboardingCompletedAt ?? null,
        profile.updatedAt,
      );
    return structuredClone({ ...profile, id: "default" });
  }
}

interface AuditRow {
  id: string;
  user_id: string;
  event_type: string;
  actor: AuditEvent["actor"];
  entity_type: string | null;
  entity_id: string | null;
  payload_json: string;
  created_at: string;
}

export class SqliteAuditRepository implements AuditRepository {
  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly userId: string,
  ) {
    assertSafeUserId(userId);
  }

  append(event: AuditEvent): AuditEvent {
    const safePayload = redact(event.payload);
    this.sqlite
      .prepareCached(
        `INSERT INTO audit_events (
          id, user_id, event_type, actor, entity_type, entity_id, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        this.userId,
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

  listRecent(limit = 50): AuditEvent[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.sqlite
      .prepareCached(
        "SELECT * FROM audit_events WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(this.userId, safeLimit) as unknown as AuditRow[];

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
}
