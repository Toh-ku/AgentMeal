import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors.js";
import { IntakeService } from "../src/intake/intake-service.js";
import {
  FakeClock,
  FakeVisionIntakeProvider,
  InMemoryAuditRepository,
  InMemoryDatabase,
  InMemoryImageStore,
  InMemoryIntakeDraftRepository,
  InMemoryInventoryRepository,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

function createTestHarness(options?: { maxUserReceiptBytes?: number }) {
  const db = new InMemoryDatabase();
  const drafts = new InMemoryIntakeDraftRepository(db);
  const inventory = new InMemoryInventoryRepository(db);
  const audit = new InMemoryAuditRepository(db);
  const imageStore = new InMemoryImageStore();
  const clock = new FakeClock("2026-12-06T08:00:00.000Z");
  const vision = new FakeVisionIntakeProvider();
  const service = new IntakeService(
    drafts,
    inventory,
    audit,
    db,
    imageStore,
    vision,
    clock,
    new SequentialIdGenerator(),
    undefined,
    options,
  );
  return { db, drafts, inventory, audit, imageStore, clock, vision, service };
}

describe("IntakeService", () => {
  it("flags duplicate receipt images by SHA-256 and defaults non-food items to unselected", async () => {
    const { service } = createTestHarness();
    const first = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });

    expect(first.status).toBe("pending_review");
    expect(first.duplicateOfDraftId).toBeNull();
    expect(first.items.find((i) => i.name === "购物袋")?.selected).toBe(false);
    expect(first.items.find((i) => i.name === "鸡蛋")?.selected).toBe(true);

    const second = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });
    expect(second.duplicateOfDraftId).toBe(first.id);
  });

  it("fails safely when VLM returns invalid JSON schema and leaves inventory untouched", async () => {
    const { service, vision, drafts, inventory } = createTestHarness();
    vision.setHandler(() => ({ unexpected: "broken" }));

    let caught: unknown;
    try {
      await service.createDraftFromImages({
        images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
        sourceType: "app_order_screenshot",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppError);
    const appErr = caught as AppError;
    expect(appErr.code).toBe("VLM_EXTRACTION_FAILED");
    expect(appErr.retryable).toBe(true);

    const draftId = String(appErr.details?.draftId);
    const persisted = drafts.findDraftById(draftId);
    expect(persisted?.status).toBe("failed");
    expect(inventory.list()).toHaveLength(0);
  });

  it("confirms selected items per batch idempotently", async () => {
    const { service, inventory } = createTestHarness();
    const draft = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });

    const confirmPayload = {
      items: draft.items.map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category,
        quantity: item.name === "鸡蛋" ? 10 : item.quantity,
        unit: item.unit,
        location: item.location,
        expiresAt: item.expiresAt,
        selected: item.isFood,
      })),
    };

    const res1 = service.confirmDraft(draft.id, confirmPayload);
    expect(res1.alreadyConfirmed).toBe(false);
    expect(res1.createdItems).toHaveLength(2);
    expect(res1.createdItems.find((i) => i.name === "鸡蛋")?.quantity).toBe(10);

    const res2 = service.confirmDraft(draft.id, confirmPayload);
    expect(res2.alreadyConfirmed).toBe(true);
    expect(res2.createdItems).toHaveLength(2);
    expect(inventory.list()).toHaveLength(2);
  });

  it("rolls back already-saved images immediately when a later image in a multi-image batch fails", async () => {
    const { service, db, imageStore } = createTestHarness();

    await expect(
      service.createDraftFromImages({
        images: [
          { bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" },
          { bytes: new Uint8Array(0), declaredMimeType: "image/jpeg" },
        ],
        sourceType: "receipt_photo",
      }),
    ).rejects.toThrow(/上传的图片文件为空/);

    expect(imageStore.files.size).toBe(0);
    expect(db.receiptImages.size).toBe(0);
  });

  it("enforces per-user maxUserReceiptBytes quota and allows uploads again after purging", async () => {
    const { service } = createTestHarness({
      maxUserReceiptBytes: SAMPLE_JPEG_BYTES.byteLength + 5,
    });

    const draft = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });

    await expect(
      service.createDraftFromImages({
        images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
        sourceType: "receipt_photo",
      }),
    ).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 413,
    });

    service.confirmDraft(draft.id, {
      items: draft.items.map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category,
        quantity: item.quantity,
        unit: item.unit,
        location: item.location,
        expiresAt: item.expiresAt,
        selected: item.isFood,
      })),
    });
    const purged = await service.purgeReceiptImages();
    expect(purged.purgedCount).toBe(1);

    const nextDraft = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });
    expect(nextDraft.status).toBe("pending_review");
  });

  it("purges only orphan receipt images older than 24h grace window", async () => {
    const { service, db, drafts, imageStore, clock } = createTestHarness();

    // Old orphan (created 25h before sweep)
    const oldSaved = await imageStore.saveImage({
      id: "img_old_orphan",
      bytes: SAMPLE_JPEG_BYTES,
      declaredMimeType: "image/jpeg",
      createdAt: clock.now(),
    });
    drafts.createReceiptImage({
      id: "img_old_orphan",
      sha256: "a".repeat(64),
      sourceType: "receipt_photo",
      mimeType: oldSaved.mimeType,
      sizeBytes: oldSaved.sizeBytes,
      relativePath: oldSaved.relativePath,
      createdAt: "2026-12-05T06:00:00.000Z",
      purgedAt: null,
    });

    // Fresh orphan (only 2h old -> MUST be protected)
    const freshSaved = await imageStore.saveImage({
      id: "img_fresh_orphan",
      bytes: SAMPLE_JPEG_BYTES,
      declaredMimeType: "image/jpeg",
      createdAt: clock.now(),
    });
    drafts.createReceiptImage({
      id: "img_fresh_orphan",
      sha256: "b".repeat(64),
      sourceType: "receipt_photo",
      mimeType: freshSaved.mimeType,
      sizeBytes: freshSaved.sizeBytes,
      relativePath: freshSaved.relativePath,
      createdAt: "2026-12-06T06:00:00.000Z",
      purgedAt: null,
    });

    const result = await service.purgeOrphanReceiptImages(24);
    expect(result.purgedCount).toBe(1);
    expect(db.receiptImages.get("img_old_orphan")).toBeUndefined();
    expect(db.receiptImages.get("img_fresh_orphan")).toBeDefined();
    expect(imageStore.files.has(oldSaved.relativePath)).toBe(false);
    expect(imageStore.files.has(freshSaved.relativePath)).toBe(true);
  });
});
