import type {
  AuditEvent,
  IntakeDraft,
  IntakeDraftItem,
  InventoryItem,
  ListInventoryQuery,
  PantryStaple,
  ReceiptImage,
  UserProfile,
} from "@agent-meal/protocol";
import {
  redact,
  type AuditRepository,
  type IntakeDraftRepository,
  type InventoryRepository,
  type ProfileRepository,
} from "@agent-meal/core";
import type { SqliteDatabase } from "./database.js";

interface InventoryRow {
  id: string;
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
  constructor(private readonly sqlite: SqliteDatabase) {}

  create(item: InventoryItem): InventoryItem {
    this.sqlite.db
      .prepare(
        `INSERT INTO inventory_items (
          id, name, category, quantity, unit, location,
          purchased_at, expires_at, source_draft_id, status, notes,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
    const row = this.sqlite.db
      .prepare("SELECT * FROM inventory_items WHERE id = ?")
      .get(id) as InventoryRow | undefined;
    return row ? mapInventoryRow(row) : null;
  }

  findBySourceDraftId(draftId: string): InventoryItem[] {
    const rows = this.sqlite.db
      .prepare(
        "SELECT * FROM inventory_items WHERE source_draft_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(draftId) as unknown as InventoryRow[];
    return rows.map(mapInventoryRow);
  }

  list(query: ListInventoryQuery = {}): InventoryItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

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

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.sqlite.db
      .prepare(
        `SELECT * FROM inventory_items ${where} ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as unknown as InventoryRow[];

    return rows.map(mapInventoryRow);
  }

  update(item: InventoryItem): InventoryItem {
    this.sqlite.db
      .prepare(
        `UPDATE inventory_items
         SET name = ?, category = ?, quantity = ?, unit = ?, location = ?,
             expires_at = ?, status = ?, notes = ?, updated_at = ?
         WHERE id = ?`,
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
        item.id,
      );
    return structuredClone(item);
  }

  delete(id: string): boolean {
    const res = this.sqlite.db
      .prepare("DELETE FROM inventory_items WHERE id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }
}

interface ReceiptImageRow {
  id: string;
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
  receipt_image_id: string;
  status: IntakeDraft["status"];
  duplicate_of_draft_id: string | null;
  purchased_at: string | null;
  error_summary: string | null;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
}

interface IntakeDraftItemRow {
  id: string;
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
}

function mapReceiptImageRow(row: ReceiptImageRow): ReceiptImage {
  return {
    id: row.id,
    sha256: row.sha256,
    sourceType: row.source_type,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    relativePath: row.relative_path,
    createdAt: row.created_at,
    purgedAt: row.purged_at,
  };
}

function mapDraftItemRow(row: IntakeDraftItemRow): IntakeDraftItem {
  return {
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
}

export class SqliteIntakeDraftRepository implements IntakeDraftRepository {
  constructor(private readonly sqlite: SqliteDatabase) {}

  createReceiptImage(image: ReceiptImage): ReceiptImage {
    this.sqlite.db
      .prepare(
        `INSERT INTO receipt_images (
          id, sha256, source_type, mime_type, size_bytes, relative_path, created_at, purged_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        image.id,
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

  findReceiptImageById(id: string): ReceiptImage | null {
    const row = this.sqlite.db
      .prepare("SELECT * FROM receipt_images WHERE id = ?")
      .get(id) as ReceiptImageRow | undefined;
    return row ? mapReceiptImageRow(row) : null;
  }

  findReceiptImageBySha256(sha256: string): ReceiptImage | null {
    const row = this.sqlite.db
      .prepare(
        "SELECT * FROM receipt_images WHERE sha256 = ? ORDER BY created_at ASC LIMIT 1",
      )
      .get(sha256) as ReceiptImageRow | undefined;
    return row ? mapReceiptImageRow(row) : null;
  }

  listReceiptImages(): ReceiptImage[] {
    const rows = this.sqlite.db
      .prepare("SELECT * FROM receipt_images ORDER BY created_at ASC, id ASC")
      .all() as unknown as ReceiptImageRow[];
    return rows.map(mapReceiptImageRow);
  }

  markReceiptImagePurged(id: string, purgedAt: string): ReceiptImage | null {
    const res = this.sqlite.db
      .prepare("UPDATE receipt_images SET purged_at = ? WHERE id = ?")
      .run(purgedAt, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findReceiptImageById(id);
  }

  findLatestDraftByReceiptImageId(receiptImageId: string): IntakeDraft | null {
    const row = this.sqlite.db
      .prepare(
        `SELECT d.* FROM intake_drafts d
         WHERE d.receipt_image_id = ?
            OR EXISTS (
              SELECT 1 FROM intake_draft_images idi
              WHERE idi.draft_id = d.id AND idi.receipt_image_id = ?
            )
         ORDER BY d.created_at DESC
         LIMIT 1`,
      )
      .get(receiptImageId, receiptImageId) as IntakeDraftRow | undefined;
    return row ? this.hydrateDraft(row) : null;
  }

  createDraft(draft: IntakeDraft): IntakeDraft {
    const imageIds =
      draft.receiptImageIds && draft.receiptImageIds.length > 0
        ? Array.from(new Set(draft.receiptImageIds))
        : [draft.receiptImageId];
    return this.sqlite.runInTransaction(() => {
      this.sqlite.db
        .prepare(
          `INSERT INTO intake_drafts (
            id, receipt_image_id, status, duplicate_of_draft_id,
            purchased_at, error_summary, created_at, updated_at, confirmed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          draft.id,
          draft.receiptImageId,
          draft.status,
          draft.duplicateOfDraftId,
          draft.purchasedAt,
          draft.errorSummary,
          draft.createdAt,
          draft.updatedAt,
          draft.confirmedAt,
        );

      const insertImage = this.sqlite.db.prepare(
        `INSERT OR IGNORE INTO intake_draft_images (
          draft_id, receipt_image_id, sort_order
        ) VALUES (?, ?, ?)`,
      );
      imageIds.forEach((imgId, index) => {
        insertImage.run(draft.id, imgId, index);
      });

      this.replaceItems(draft.id, draft.items);
      return structuredClone({
        ...draft,
        receiptImageIds: imageIds,
      });
    });
  }

  findDraftById(id: string): IntakeDraft | null {
    const row = this.sqlite.db
      .prepare("SELECT * FROM intake_drafts WHERE id = ?")
      .get(id) as IntakeDraftRow | undefined;
    return row ? this.hydrateDraft(row) : null;
  }

  updateDraft(draft: IntakeDraft): IntakeDraft {
    return this.sqlite.runInTransaction(() => {
      this.sqlite.db
        .prepare(
          `UPDATE intake_drafts
           SET status = ?, purchased_at = ?, error_summary = ?, updated_at = ?, confirmed_at = ?
           WHERE id = ?`,
        )
        .run(
          draft.status,
          draft.purchasedAt,
          draft.errorSummary,
          draft.updatedAt,
          draft.confirmedAt,
          draft.id,
        );

      this.replaceItems(draft.id, draft.items);
      return structuredClone(draft);
    });
  }

  private replaceItems(draftId: string, items: IntakeDraftItem[]): void {
    this.sqlite.db
      .prepare("DELETE FROM intake_draft_items WHERE draft_id = ?")
      .run(draftId);

    const insert = this.sqlite.db.prepare(
      `INSERT INTO intake_draft_items (
        id, draft_id, sort_order, raw_text, name, category,
        quantity, unit, location, expires_at, confidence, selected, is_food
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    items.forEach((item, index) => {
      insert.run(
        item.id,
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
      );
    });
  }

  private hydrateDraft(row: IntakeDraftRow): IntakeDraft {
    const itemRows = this.sqlite.db
      .prepare(
        "SELECT * FROM intake_draft_items WHERE draft_id = ? ORDER BY sort_order ASC",
      )
      .all(row.id) as unknown as IntakeDraftItemRow[];
    const imageRows = this.sqlite.db
      .prepare(
        "SELECT receipt_image_id FROM intake_draft_images WHERE draft_id = ? ORDER BY sort_order ASC",
      )
      .all(row.id) as unknown as Array<{ receipt_image_id: string }>;
    const receiptImageIds =
      imageRows.length > 0
        ? imageRows.map((r) => r.receipt_image_id)
        : [row.receipt_image_id];

    return {
      id: row.id,
      receiptImageId: row.receipt_image_id,
      receiptImageIds,
      status: row.status,
      duplicateOfDraftId: row.duplicate_of_draft_id,
      purchasedAt: row.purchased_at,
      errorSummary: row.error_summary,
      items: itemRows.map(mapDraftItemRow),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      confirmedAt: row.confirmed_at,
    };
  }
}

interface ProfileRow {
  id: string;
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
  constructor(private readonly sqlite: SqliteDatabase) {}

  get(): UserProfile | null {
    const row = this.sqlite.db
      .prepare("SELECT * FROM user_profiles LIMIT 1")
      .get() as ProfileRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      allergens: JSON.parse(row.allergens_json) as string[],
      dislikes: JSON.parse(row.dislikes_json) as string[],
      tastes: JSON.parse(row.tastes_json) as string[],
      defaultServings: row.default_servings,
      appliances: JSON.parse(row.appliances_json) as string[],
      pantryStaples: JSON.parse(row.pantry_staples_json) as PantryStaple[],
      defaultMaxPrepMinutes: row.default_max_prep_minutes,
      onboardingCompletedAt: row.onboarding_completed_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  save(profile: UserProfile): UserProfile {
    this.sqlite.db
      .prepare(
        `INSERT INTO user_profiles (
          id, allergens_json, dislikes_json, tastes_json, default_servings,
          appliances_json, pantry_staples_json, default_max_prep_minutes,
          onboarding_completed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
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
        profile.id,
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
    return structuredClone(profile);
  }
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

export class SqliteAuditRepository implements AuditRepository {
  constructor(private readonly sqlite: SqliteDatabase) {}

  append(event: AuditEvent): AuditEvent {
    const safePayload = redact(event.payload);
    this.sqlite.db
      .prepare(
        `INSERT INTO audit_events (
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

  listRecent(limit = 50): AuditEvent[] {
    const rows = this.sqlite.db
      .prepare(
        "SELECT * FROM audit_events ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(limit) as unknown as AuditRow[];

    return rows.map((row) => ({
      id: row.id,
      eventType: row.event_type,
      actor: row.actor,
      entityType: row.entity_type,
      entityId: row.entity_id,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }
}
