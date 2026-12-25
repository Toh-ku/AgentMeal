import { describe, expect, it, vi } from "vitest";
import {
  ReceiptJobProgressEventSchema,
  ReceiptPipelineSummarySchema,
  type IntakeDraft,
  type ReceiptJobProgressEvent,
} from "@agent-meal/protocol";
import { AppError } from "../src/errors.js";
import type {
  IntakeDraftRepository,
  VisionIntakeProvider,
} from "../src/ports/index.js";
import { ReceiptPipelineRunner } from "../src/intake/pipeline/runner.js";
import { BatchSelfDedupOp } from "../src/intake/pipeline/operators/batch-self-dedup-op.js";
import { ImageQualityGateOp } from "../src/intake/pipeline/operators/image-quality-gate-op.js";
import { ReceiptCacheLookupOp } from "../src/intake/pipeline/operators/receipt-cache-lookup-op.js";
import { VlmExtractAndRepairOp } from "../src/intake/pipeline/operators/vlm-extract-and-repair-op.js";
import type {
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../src/intake/pipeline/types.js";

function makePng(width: number, height: number, seed = 0): Uint8Array {
  const buf = new Uint8Array(28);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf[11] = 0x0d; // IHDR length = 13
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

const MINIMAL_12B_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

const MINIMAL_16B_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeMockDraftRepo(
  overrides: Partial<IntakeDraftRepository>,
): IntakeDraftRepository {
  return {
    createReceiptImage: vi.fn(),
    findReceiptImageBySha256: vi.fn().mockResolvedValue(null),
    findReceiptImageByObjectKey: vi.fn().mockResolvedValue(null),
    findLatestDraftByReceiptImageId: vi.fn().mockResolvedValue(null),
    findReusableDraftByImageHashes: vi.fn().mockResolvedValue(null),
    deleteReceiptImage: vi.fn().mockResolvedValue(true),
    listOrphanReceiptImages: vi.fn().mockResolvedValue([]),
    markReceiptImagePurged: vi.fn(),
    getReceiptStorageStats: vi.fn().mockResolvedValue({
      unpurgedCount: 0,
      unpurgedBytes: 0,
      purgeableCount: 0,
      purgeableBytes: 0,
      purgedCount: 0,
    }),
    listPurgeableReceiptImages: vi.fn().mockResolvedValue([]),
    createDraft: vi.fn(),
    findDraftById: vi.fn().mockResolvedValue(null),
    updateDraft: vi.fn(),
    ...overrides,
  };
}

describe("ReceiptPipeline Stage 1-2 operators and runner", () => {
  it("BatchSelfDedupOp removes duplicate images in a single batch preserving first-seen order", async () => {
    const imgA = makePng(640, 480, 1);
    const imgB = makePng(640, 480, 2);
    const imgADup = makePng(640, 480, 1);

    const visionProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({
        purchasedAt: "2026-12-25T08:00:00.000Z",
        items: [
          {
            rawText: "有机菠菜 300g",
            name: "菠菜",
            category: "vegetable",
            quantity: 300,
            unit: "g",
            location: "fridge",
            estimatedShelfLifeDays: 3,
            confidence: 0.95,
            isFood: true,
          },
        ],
      }),
    };

    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), new ImageQualityGateOp()],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [],
    });

    const result = await runner.run({
      images: [{ bytes: imgA }, { bytes: imgB }, { bytes: imgADup }],
      sourceType: "receipt_photo",
      nowIso: "2026-12-25T09:00:00.000Z",
      visionProvider,
    });

    expect(result.images).toHaveLength(2);
    expect(result.images[0]?.index).toBe(0);
    expect(result.images[1]?.index).toBe(1);
    expect(result.summary.inputImageCount).toBe(3);
    expect(result.summary.dedupedImageCount).toBe(2);

    const dedupTrace = result.summary.operators.find(
      (op) => op.name === "BatchSelfDedupOp",
    );
    expect(dedupTrace).toMatchObject({
      inputCount: 3,
      outputCount: 2,
      filteredCount: 1,
      status: "ok",
    });

    // VLM received only the 2 unique images
    expect(visionProvider.extractReceipt).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(visionProvider.extractReceipt).mock.calls[0]?.[0];
    expect(callArg?.images).toHaveLength(2);

    // Summary strictly conforms to protocol schema
    expect(() => ReceiptPipelineSummarySchema.parse(result.summary)).not.toThrow();
  });

  it("ImageQualityGateOp rejects empty, too-small, corrupted, and low-resolution images while allowing minimal fixtures", async () => {
    const gate = new ImageQualityGateOp();
    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), gate],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [],
    });
    const visionProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({ purchasedAt: null, items: [] }),
    };

    // Empty bytes rejected
    await expect(
      runner.run({
        images: [{ bytes: new Uint8Array(0) }],
        sourceType: "receipt_photo",
        visionProvider,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    // Too small (< 12 bytes) rejected
    await expect(
      runner.run({
        images: [{ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) }],
        sourceType: "receipt_photo",
        visionProvider,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    // Unsupported magic bytes rejected
    await expect(
      runner.run({
        images: [{ bytes: new TextEncoder().encode("plain text receipt content") }],
        sourceType: "receipt_photo",
        visionProvider,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    // Low resolution PNG (32x32 < 64x64) rejected
    await expect(
      runner.run({
        images: [{ bytes: makePng(32, 32) }],
        sourceType: "receipt_photo",
        visionProvider,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    // Zero VLM calls on any rejected image
    expect(visionProvider.extractReceipt).not.toHaveBeenCalled();

    // Minimal 12-byte JPEG and 16-byte PNG fixtures pass through cleanly
    const res = await runner.run({
      images: [{ bytes: MINIMAL_12B_JPEG }, { bytes: MINIMAL_16B_PNG }],
      sourceType: "receipt_photo",
      nowIso: "2026-12-25T09:00:00.000Z",
      visionProvider,
    });
    expect(res.images).toHaveLength(2);
    expect(res.images[0]?.mimeType).toBe("image/jpeg");
    expect(res.images[0]?.width).toBeNull();
    expect(res.images[1]?.mimeType).toBe("image/png");
    expect(res.images[1]?.height).toBeNull();
  });

  it("ReceiptCacheLookupOp skips VLM and non-allergen Stage 3 ops on cache hit while still running DraftAllergenFlagOp", async () => {
    const reusedDraft: IntakeDraft = {
      id: "draft_cached_01",
      receiptImageId: "img_1",
      receiptImageIds: ["img_1"],
      status: "confirmed",
      duplicateOfDraftId: null,
      purchasedAt: "2026-12-20T10:00:00.000Z",
      errorSummary: null,
      items: [
        {
          id: "item_1",
          rawText: "鲜活基围虾 300g",
          name: "基围虾",
          canonicalName: "基围虾",
          category: "seafood",
          quantity: 300,
          unit: "g",
          location: "fridge",
          expiresAt: "2026-12-22T10:00:00.000Z",
          confidence: 0.95,
          selected: true,
          isFood: true,
          allergenWarnings: [],
          operatorNotes: ["prior_note"],
        },
      ],
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:05:00.000Z",
      confirmedAt: "2026-12-20T10:05:00.000Z",
    };

    const draftsRepo = makeMockDraftRepo({
      findReusableDraftByImageHashes: vi.fn().mockResolvedValue(reusedDraft),
    });
    const visionProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn(),
    };

    const nonAllergenPostOp: ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]> = {
      name: "NonFoodFilterOp",
      stage: "post_process",
      version: "1.0.0",
      execute: vi.fn(),
    };

    const allergenOp: ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]> = {
      name: "DraftAllergenFlagOp",
      stage: "post_process",
      version: "1.0.0",
      execute: vi.fn((items: WorkingDraftItem[], ctx: ReceiptPipelineContext) => ({
        value: items.map((item) => ({
          ...item,
          allergenWarnings: ctx.allergensOverride?.includes("海鲜")
            ? ["海鲜"]
            : [],
        })),
        metrics: {
          inputCount: items.length,
          outputCount: items.length,
          modifiedCount: 1,
        },
      })),
    };

    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [
        new BatchSelfDedupOp(),
        new ImageQualityGateOp(),
        new ReceiptCacheLookupOp(),
      ],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [nonAllergenPostOp, allergenOp],
    });

    const result = await runner.run({
      images: [{ bytes: makePng(800, 600, 9) }],
      sourceType: "receipt_photo",
      nowIso: "2026-12-25T10:00:00.000Z",
      drafts: draftsRepo,
      visionProvider,
      allergensOverride: ["海鲜"],
    });

    expect(result.cacheHit).toBe(true);
    expect(result.reusedFromDraftId).toBe("draft_cached_01");
    expect(result.duplicateOfDraftId).toBe("draft_cached_01");
    expect(result.purchasedAt).toBe("2026-12-20T10:00:00.000Z");
    expect(visionProvider.extractReceipt).not.toHaveBeenCalled();
    expect(nonAllergenPostOp.execute).not.toHaveBeenCalled();
    expect(allergenOp.execute).toHaveBeenCalledTimes(1);
    expect(result.items[0]?.allergenWarnings).toEqual(["海鲜"]);

    const vlmTrace = result.summary.operators.find(
      (t) => t.name === "VlmExtractAndRepairOp",
    );
    expect(vlmTrace).toMatchObject({ status: "skipped", note: "cache_hit" });

    const nonFoodTrace = result.summary.operators.find(
      (t) => t.name === "NonFoodFilterOp",
    );
    expect(nonFoodTrace).toMatchObject({ status: "skipped", note: "cache_hit" });

    const allergenTrace = result.summary.operators.find(
      (t) => t.name === "DraftAllergenFlagOp",
    );
    expect(allergenTrace).toMatchObject({ status: "ok", modifiedCount: 1 });
  });

  it("ReceiptCacheLookupOp preserves single-image duplicateOfDraftId hint on cache miss", async () => {
    const draftsRepo = makeMockDraftRepo({
      findReusableDraftByImageHashes: vi.fn().mockResolvedValue(null),
      findReceiptImageBySha256: vi.fn().mockResolvedValue({
        id: "img_prev",
        sha256: "abc",
        sourceType: "receipt_photo",
        mimeType: "image/png",
        sizeBytes: 28,
        objectKey: "receipts/usr_1/2026-12/img_prev.png",
        createdAt: "2026-12-24T00:00:00.000Z",
        purgedAt: null,
      }),
      findLatestDraftByReceiptImageId: vi.fn().mockResolvedValue({
        id: "draft_failed_prev",
      }),
    });

    const visionProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({ purchasedAt: null, items: [] }),
    };

    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [
        new BatchSelfDedupOp(),
        new ImageQualityGateOp(),
        new ReceiptCacheLookupOp(),
      ],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [],
    });

    const result = await runner.run({
      images: [{ bytes: makePng(200, 200, 3) }],
      sourceType: "receipt_photo",
      drafts: draftsRepo,
      visionProvider,
    });

    expect(result.cacheHit).toBe(false);
    expect(result.reusedFromDraftId).toBeNull();
    expect(result.duplicateOfDraftId).toBe("draft_failed_prev");
    expect(visionProvider.extractReceipt).toHaveBeenCalledTimes(1);
  });

  it("VlmExtractAndRepairOp retries transient 429/503 errors with backoff, skips non-retryable 401, and respects AbortSignal", async () => {
    const sleepCalls: number[] = [];
    const fastSleep = vi.fn(async (ms: number) => {
      sleepCalls.push(ms);
    });

    // 1) Transient 429 succeeds on retry
    const transientProvider: VisionIntakeProvider = {
      extractReceipt: vi
        .fn()
        .mockRejectedValueOnce(new Error("HTTP 429 Too Many Requests"))
        .mockResolvedValueOnce({
          purchasedAt: "2026-12-25T08:00:00.000Z",
          items: [
            {
              rawText: "鲜牛奶 950ml",
              name: "鲜牛奶",
              category: "egg_dairy",
              quantity: 950,
              unit: "ml",
              location: "fridge",
              estimatedShelfLifeDays: 7,
              confidence: 0.96,
              isFood: true,
            },
          ],
        }),
    };

    const runner1 = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), new ImageQualityGateOp()],
      extractOperator: new VlmExtractAndRepairOp({
        maxRetries: 2,
        baseDelayMs: 50,
        sleep: fastSleep,
      }),
      postProcessOperators: [],
    });

    const res1 = await runner1.run({
      images: [{ bytes: makePng(300, 300, 4) }],
      sourceType: "receipt_photo",
      visionProvider: transientProvider,
    });
    expect(res1.items).toHaveLength(1);
    expect(transientProvider.extractReceipt).toHaveBeenCalledTimes(2);
    expect(sleepCalls).toEqual([50]);

    // 2) Non-retryable 401 does not retry
    const authErr = Object.assign(new Error("401 Unauthorized"), { status: 401 });
    const authProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockRejectedValue(authErr),
    };
    const runner2 = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), new ImageQualityGateOp()],
      extractOperator: new VlmExtractAndRepairOp({
        maxRetries: 2,
        baseDelayMs: 50,
        sleep: fastSleep,
      }),
      postProcessOperators: [],
    });
    await expect(
      runner2.run({
        images: [{ bytes: makePng(300, 300, 5) }],
        sourceType: "receipt_photo",
        visionProvider: authProvider,
      }),
    ).rejects.toMatchObject({ code: "VLM_EXTRACTION_FAILED", statusCode: 502 });
    expect(authProvider.extractReceipt).toHaveBeenCalledTimes(1);

    // 3) AbortSignal cancels backoff immediately without retrying
    const controller = new AbortController();
    const abortProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockImplementation(async () => {
        setTimeout(() => controller.abort(), 15);
        throw new Error("503 Service Unavailable");
      }),
    };
    const runner3 = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), new ImageQualityGateOp()],
      extractOperator: new VlmExtractAndRepairOp({
        maxRetries: 2,
        baseDelayMs: 5_000,
      }),
      postProcessOperators: [],
    });
    const start = performance.now();
    await expect(
      runner3.run({
        images: [{ bytes: makePng(300, 300, 6) }],
        sourceType: "receipt_photo",
        visionProvider: abortProvider,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "VLM_TIMEOUT", statusCode: 502 });
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(abortProvider.extractReceipt).toHaveBeenCalledTimes(1);
  });

  it("VlmExtractAndRepairOp performs item-level partial rescue and fail-safe rejection when all items are corrupt", async () => {
    // Mixed valid + rescuable malformed + completely corrupt item
    const mixedProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({
        purchasedAt: "2026-12-25T08:00:00.000Z",
        items: [
          {
            rawText: "五花肉 500g",
            name: "五花肉",
            category: "meat",
            quantity: 500,
            unit: "g",
            location: "fridge",
            estimatedShelfLifeDays: 3,
            confidence: 0.92,
            isFood: true,
          },
          {
            // Missing name, negative quantity, empty unit, over-confident score
            rawText: "手写散称菌菇 200g",
            quantity: -3,
            unit: "",
            location: "invalid_loc",
            confidence: 0.95,
          },
          {
            // Completely corrupt: neither rawText nor name
            quantity: 2,
            unit: "袋",
          },
          null,
        ],
      }),
    };

    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), new ImageQualityGateOp()],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [],
    });

    const result = await runner.run({
      images: [{ bytes: makePng(400, 400, 7) }],
      sourceType: "receipt_photo",
      nowIso: "2026-12-25T09:00:00.000Z",
      visionProvider: mixedProvider,
    });

    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.name).toBe("五花肉");
    expect(result.items[0]?.operatorNotes).toEqual([]);

    const repaired = result.items[1]!;
    expect(repaired.name).toBe("手写散称菌菇 200g");
    expect(repaired.rawText).toBe("手写散称菌菇 200g");
    expect(repaired.quantity).toBe(1);
    expect(repaired.unit).toBe("份");
    expect(repaired.location).toBe("fridge");
    expect(repaired.confidence).toBeLessThanOrEqual(0.4);
    expect(repaired.operatorNotes).toContain("repaired_from_malformed_item");

    expect(result.summary.droppedItemCount).toBe(2);
    const extractTrace = result.summary.operators.find(
      (t) => t.name === "VlmExtractAndRepairOp",
    );
    expect(extractTrace).toMatchObject({
      inputCount: 4,
      outputCount: 2,
      filteredCount: 2,
      modifiedCount: 1,
      status: "degraded",
    });

    // Fail-safe: all items unrecoverable -> throws VLM_EXTRACTION_FAILED
    const allBadProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({
        purchasedAt: null,
        items: [{ quantity: 1 }, "broken", null],
      }),
    };
    await expect(
      runner.run({
        images: [{ bytes: makePng(400, 400, 8) }],
        sourceType: "receipt_photo",
        visionProvider: allBadProvider,
      }),
    ).rejects.toBeInstanceOf(AppError);

    // Fail-safe: missing items array -> throws VLM_EXTRACTION_FAILED
    const badTopLevelProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({ foo: "bar" }),
    };
    await expect(
      runner.run({
        images: [{ bytes: makePng(400, 400, 8) }],
        sourceType: "receipt_photo",
        visionProvider: badTopLevelProvider,
      }),
    ).rejects.toMatchObject({ code: "VLM_EXTRACTION_FAILED", statusCode: 502 });
  });

  it("supports disabledOperators and runPostProcessOnly for ablation and offline evaluation", async () => {
    const tagOp: ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]> = {
      name: "TestTagOp",
      stage: "post_process",
      version: "1.0.0",
      execute: (items) => ({
        value: items.map((item) => ({
          ...item,
          operatorNotes: [...item.operatorNotes, "tagged"],
        })),
        metrics: {
          inputCount: items.length,
          outputCount: items.length,
          modifiedCount: items.length,
        },
      }),
    };

    const disabledOp: ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]> = {
      name: "SkippedOp",
      stage: "post_process",
      version: "1.0.0",
      execute: vi.fn(),
    };

    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [tagOp, disabledOp],
      disabledOperators: ["SkippedOp"],
    });

    const postResult = await runner.runPostProcessOnly({
      nowIso: "2026-12-25T10:00:00.000Z",
      items: [
        {
          rawText: "番茄 500g",
          name: "番茄",
          canonicalName: null,
          category: "vegetable",
          quantity: 500,
          unit: "g",
          location: "fridge",
          estimatedShelfLifeDays: 5,
          expiresAt: "2026-12-30T10:00:00.000Z",
          confidence: 0.9,
          selected: true,
          isFood: true,
          allergenWarnings: [],
          operatorNotes: [],
        },
      ],
    });

    expect(postResult.items[0]?.operatorNotes).toEqual(["tagged"]);
    expect(disabledOp.execute).not.toHaveBeenCalled();
    expect(postResult.summary.operators).toHaveLength(2);
    expect(postResult.summary.operators[1]).toMatchObject({
      name: "SkippedOp",
      status: "skipped",
      note: "disabled",
    });
    expect(() =>
      ReceiptPipelineSummarySchema.parse(postResult.summary),
    ).not.toThrow();
  });

  it("emits operator_progress events via onProgress across pipeline stages", async () => {
    const events: ReceiptJobProgressEvent[] = [];
    const visionProvider: VisionIntakeProvider = {
      extractReceipt: vi.fn().mockResolvedValue({
        purchasedAt: "2026-12-25T08:00:00.000Z",
        items: [
          {
            rawText: "番茄 500g",
            name: "番茄",
            category: "vegetable",
            quantity: 500,
            unit: "g",
            location: "fridge",
            estimatedShelfLifeDays: 5,
            confidence: 0.95,
            isFood: true,
          },
        ],
      }),
    };

    const runner = new ReceiptPipelineRunner({
      preProcessOperators: [new BatchSelfDedupOp(), new ImageQualityGateOp()],
      extractOperator: new VlmExtractAndRepairOp(),
      postProcessOperators: [],
    });

    await runner.run({
      jobId: "rjob_progress_1",
      images: [{ bytes: makePng(320, 240, 1) }],
      sourceType: "receipt_photo",
      visionProvider,
      onProgress: async (event) => {
        events.push(ReceiptJobProgressEventSchema.parse(event));
      },
    });

    expect(events).toEqual([
      {
        type: "operator_progress",
        jobId: "rjob_progress_1",
        stage: "pre_process",
        operator: "BatchSelfDedupOp",
        status: "running",
      },
      {
        type: "operator_progress",
        jobId: "rjob_progress_1",
        stage: "pre_process",
        operator: "BatchSelfDedupOp",
        status: "ok",
      },
      {
        type: "operator_progress",
        jobId: "rjob_progress_1",
        stage: "pre_process",
        operator: "ImageQualityGateOp",
        status: "running",
      },
      {
        type: "operator_progress",
        jobId: "rjob_progress_1",
        stage: "pre_process",
        operator: "ImageQualityGateOp",
        status: "ok",
      },
      {
        type: "operator_progress",
        jobId: "rjob_progress_1",
        stage: "extract",
        operator: "VlmExtractAndRepairOp",
        status: "running",
      },
      {
        type: "operator_progress",
        jobId: "rjob_progress_1",
        stage: "extract",
        operator: "VlmExtractAndRepairOp",
        status: "ok",
      },
    ]);
  });
});
