import { describe, expect, it, vi } from "vitest";
import { DraftCorrectionDiffSchema } from "@agent-meal/protocol";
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
  InMemoryProfileRepository,
  SAMPLE_JPEG_BYTES,
  SequentialIdGenerator,
} from "@agent-meal/fakes";

function makePng(width: number, height: number, seed = 0): Uint8Array {
  const buf = new Uint8Array(28);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf[11] = 0x0d;
  buf.set([0x49, 0x48, 0x44, 0x52], 12);
  buf[16] = (width >>> 24) & 0xff;
  buf[17] = (width >>> 16) & 0xff;
  buf[18] = (width >>> 8) & 0xff;
  buf[19] = width & 0xff;
  buf[20] = (height >>> 24) & 0xff;
  buf[21] = (height >>> 16) & 0xff;
  buf[22] = (height >>> 8) & 0xff;
  buf[23] = height & 0xff;
  buf[24] = seed & 0xff;
  return buf;
}

function createTestHarness(options?: { maxUserReceiptBytes?: number }) {
  const db = new InMemoryDatabase();
  const drafts = new InMemoryIntakeDraftRepository(db);
  const inventory = new InMemoryInventoryRepository(db);
  const audit = new InMemoryAuditRepository(db);
  const profileRepo = new InMemoryProfileRepository(db);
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
    {
      ...options,
      profileRepo,
    },
  );
  return {
    db,
    drafts,
    inventory,
    audit,
    profileRepo,
    imageStore,
    clock,
    vision,
    service,
  };
}

describe("IntakeService", () => {
  it("flags duplicate receipt images by SHA-256, reuses cache with 0 VLM calls, and defaults non-food items to unselected", async () => {
    const { service, vision, audit } = createTestHarness();
    const extractSpy = vi.spyOn(vision, "extractReceipt");

    const first = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });

    expect(first.status).toBe("pending_review");
    expect(first.duplicateOfDraftId).toBeNull();
    expect(first.cacheHit).toBe(false);
    expect(first.pipelineSummary).toBeTruthy();
    expect(first.items.find((i) => i.name === "购物袋")?.selected).toBe(false);
    expect(first.items.find((i) => i.name === "鸡蛋")?.selected).toBe(true);
    expect(extractSpy).toHaveBeenCalledTimes(1);

    const second = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });
    expect(second.duplicateOfDraftId).toBe(first.id);
    expect(second.cacheHit).toBe(true);
    expect(second.pipelineSummary?.cacheHit).toBe(true);
    expect(second.pipelineSummary?.reusedFromDraftId).toBe(first.id);
    // Cache hit MUST skip external VLM call
    expect(extractSpy).toHaveBeenCalledTimes(1);

    const pipelineAudits = audit
      .listRecent(20)
      .filter((e) => e.eventType === "intake_draft.pipeline_executed");
    expect(pipelineAudits).toHaveLength(2);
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

  it("confirms selected items per batch idempotently and records user_corrections diff once", async () => {
    const { service, inventory, audit } = createTestHarness();
    const draft = await service.createDraftFromImages({
      images: [{ bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" }],
      sourceType: "receipt_photo",
    });

    const confirmPayload = {
      items: draft.items.map((item) => ({
        id: item.id,
        name: item.name === "西红柿" || item.name === "番茄" ? "大番茄" : item.name,
        category: item.category,
        quantity: item.name === "鸡蛋" ? 10 : item.quantity,
        unit: item.unit,
        location: item.location,
        expiresAt: item.expiresAt,
        selected: item.name === "鸡蛋" ? false : item.isFood,
      })),
    };

    const res1 = service.confirmDraft(draft.id, confirmPayload);
    expect(res1.alreadyConfirmed).toBe(false);
    expect(res1.createdItems).toHaveLength(1);

    const correctionEventsAfterFirst = audit
      .listRecent(20)
      .filter((e) => e.eventType === "intake_draft.user_corrections");
    expect(correctionEventsAfterFirst).toHaveLength(1);
    const payload = correctionEventsAfterFirst[0]!.payload as Record<
      string,
      unknown
    >;
    const parsedDiff = DraftCorrectionDiffSchema.parse(payload);
    expect(parsedDiff.totalItems).toBe(draft.items.length);
    expect(parsedDiff.modifiedItems).toBe(2);
    expect(parsedDiff.unselectedCount).toBe(1);
    expect(parsedDiff.fieldEdits.quantity).toBe(1);
    expect(parsedDiff.fieldEdits.name).toBe(1);
    expect(parsedDiff.editRate).toBe(
      Number((2 / draft.items.length).toFixed(4)),
    );

    // Idempotent second confirm MUST NOT emit another user_corrections audit event
    const res2 = service.confirmDraft(draft.id, confirmPayload);
    expect(res2.alreadyConfirmed).toBe(true);
    expect(res2.createdItems).toHaveLength(1);
    expect(inventory.list()).toHaveLength(1);
    const correctionEventsAfterSecond = audit
      .listRecent(20)
      .filter((e) => e.eventType === "intake_draft.user_corrections");
    expect(correctionEventsAfterSecond).toHaveLength(1);
  });

  it("rejects empty and low-resolution (<64px) images before touching disk or VLM", async () => {
    const { service, db, imageStore, vision } = createTestHarness();
    const extractSpy = vi.spyOn(vision, "extractReceipt");

    await expect(
      service.createDraftFromImages({
        images: [
          { bytes: SAMPLE_JPEG_BYTES, declaredMimeType: "image/jpeg" },
          { bytes: new Uint8Array(0), declaredMimeType: "image/jpeg" },
        ],
        sourceType: "receipt_photo",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    await expect(
      service.createDraftFromImages({
        images: [{ bytes: makePng(32, 32), declaredMimeType: "image/png" }],
        sourceType: "receipt_photo",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    expect(imageStore.files.size).toBe(0);
    expect(db.receiptImages.size).toBe(0);
    expect(extractSpy).not.toHaveBeenCalled();
  });

  it("rolls back already-saved images immediately when imageStore.saveImage fails on a later image", async () => {
    const { service, db, imageStore } = createTestHarness();
    const origSave = imageStore.saveImage.bind(imageStore);
    let calls = 0;
    vi.spyOn(imageStore, "saveImage").mockImplementation(async (input) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("Simulated disk write failure");
      }
      return origSave(input);
    });

    await expect(
      service.createDraftFromImages({
        images: [
          { bytes: makePng(200, 200, 1), declaredMimeType: "image/png" },
          { bytes: makePng(200, 200, 2), declaredMimeType: "image/png" },
        ],
        sourceType: "receipt_photo",
      }),
    ).rejects.toThrow(/Simulated disk write failure/);

    expect(imageStore.files.size).toBe(0);
    expect(db.receiptImages.size).toBe(0);
  });

  it("deduplicates identical images within a single batch so only 1 image is saved and sent to VLM", async () => {
    const { service, vision, imageStore, db } = createTestHarness();
    const extractSpy = vi.spyOn(vision, "extractReceipt");
    const validPng = makePng(400, 400, 42);

    const draft = await service.createDraftFromImages({
      images: [
        { bytes: validPng, declaredMimeType: "image/png" },
        { bytes: new Uint8Array(validPng), declaredMimeType: "image/png" },
      ],
      sourceType: "receipt_photo",
    });

    expect(draft.receiptImageIds).toHaveLength(1);
    expect(draft.pipelineSummary?.inputImageCount).toBe(2);
    expect(draft.pipelineSummary?.dedupedImageCount).toBe(1);
    expect(imageStore.files.size).toBe(1);
    expect(db.receiptImages.size).toBe(1);
    expect(extractSpy).toHaveBeenCalledTimes(1);
    expect(extractSpy.mock.calls[0]?.[0]?.images).toHaveLength(1);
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
