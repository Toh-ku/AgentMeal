import crypto from "node:crypto";
import {
  ConfirmIntakeDraftInputSchema,
  MAX_RECEIPT_IMAGE_BYTES,
  MAX_RECEIPT_IMAGES_PER_DRAFT,
  PurgeReceiptsInputSchema,
  type ConfirmIntakeDraftInput,
  type ConfirmIntakeDraftOutput,
  type IntakeDraft,
  type IntakeDraftItem,
  type InventoryItem,
  type PurgeReceiptsInput,
  type PurgeReceiptsOutput,
  type ReceiptImage,
  type ReceiptJobProgressEvent,
  type ReceiptSourceType,
  type ReceiptStorageStats,
} from "@agent-meal/protocol";
import {
  MS_PER_DAY,
  normalizeNullableUtcIso,
  normalizeUtcIso,
} from "../date-utils.js";
import { AppError } from "../errors.js";
import { clampQuantity } from "../inventory/inventory-service.js";
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  IntakeDraftRepository,
  InventoryRepository,
  ObjectStorage,
  ProfileRepository,
  TransactionManager,
  VisionIntakeProvider,
} from "../ports/index.js";
import { redact, redactString } from "../security/redact.js";
import type { ShoppingListService } from "../shopping-list/shopping-list-service.js";
import { computeDraftCorrectionDiff } from "./correction-diff.js";
import { createDefaultReceiptPipeline } from "./pipeline/default-pipeline.js";
import { detectImageMimeFromMagicBytes } from "./pipeline/image-header.js";
import type { ReceiptPipelineRunner } from "./pipeline/runner.js";

const MS_PER_HOUR = 60 * 60 * 1000;
export const DEFAULT_MAX_USER_RECEIPT_BYTES = 200 * 1024 * 1024; // 200MB

export interface IntakeServiceOptions {
  maxUserReceiptBytes?: number;
  profileRepo?: ProfileRepository;
  pipelineRunner?: ReceiptPipelineRunner;
}

interface ImageToPersist {
  objectKey: string;
  bytes: Uint8Array;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  sha256: string;
}

function deduplicateIncomingImages(
  images: ReadonlyArray<{
    objectKey: string;
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
  }>,
): ImageToPersist[] {
  const seen = new Set<string>();
  const unique: ImageToPersist[] = [];
  for (const img of images) {
    const sha256 = crypto.createHash("sha256").update(img.bytes).digest("hex");
    if (seen.has(sha256)) {
      continue;
    }
    seen.add(sha256);
    unique.push({
      objectKey: img.objectKey,
      bytes: img.bytes,
      mimeType: img.mimeType,
      sha256,
    });
  }
  return unique;
}

export class IntakeService {
  private readonly maxUserReceiptBytes: number;
  private readonly profileRepo?: ProfileRepository;
  private readonly pipelineRunner: ReceiptPipelineRunner;

  constructor(
    private readonly drafts: IntakeDraftRepository,
    private readonly inventory: InventoryRepository,
    private readonly audit: AuditRepository,
    private readonly tx: TransactionManager,
    private readonly objectStorage: ObjectStorage,
    private readonly visionProvider: VisionIntakeProvider,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly shoppingListService?: ShoppingListService,
    options?: IntakeServiceOptions,
  ) {
    const rawLimit = options?.maxUserReceiptBytes;
    this.maxUserReceiptBytes =
      typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.floor(rawLimit)
        : DEFAULT_MAX_USER_RECEIPT_BYTES;
    this.profileRepo = options?.profileRepo;
    this.pipelineRunner =
      options?.pipelineRunner ?? createDefaultReceiptPipeline();
  }

  private async persistReceiptImages(
    images: ReadonlyArray<ImageToPersist>,
    sourceType: ReceiptSourceType,
    nowIso: string,
  ): Promise<ReceiptImage[]> {
    const saved: ReceiptImage[] = [];
    for (const item of images) {
      const imageId = this.ids.nextId("img");
      const record = await this.drafts.createReceiptImage({
        id: imageId,
        sha256: item.sha256,
        sourceType,
        mimeType: item.mimeType,
        sizeBytes: item.bytes.byteLength,
        objectKey: item.objectKey,
        createdAt: nowIso,
        purgedAt: null,
      });
      saved.push(record);
    }
    return saved;
  }

  private async findDuplicateDraftHint(
    images: ReadonlyArray<ImageToPersist>,
  ): Promise<string | null> {
    for (const img of images) {
      const existingImage = await this.drafts.findReceiptImageBySha256(
        img.sha256,
      );
      if (!existingImage) continue;
      const duplicateDraft = await this.drafts.findLatestDraftByReceiptImageId(
        existingImage.id,
      );
      if (duplicateDraft) {
        return duplicateDraft.id;
      }
    }
    return null;
  }

  async createDraftFromObjectKeys(params: {
    objectKeys: string[];
    sourceType: ReceiptSourceType;
    jobId?: string;
    signal?: AbortSignal;
    onProgress?: (event: ReceiptJobProgressEvent) => Promise<void> | void;
  }): Promise<IntakeDraft> {
    if (params.objectKeys.length === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "至少需要上传 1 张小票或订单截图。",
        statusCode: 400,
      });
    }
    if (params.objectKeys.length > MAX_RECEIPT_IMAGES_PER_DRAFT) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: `单次最多合并 ${MAX_RECEIPT_IMAGES_PER_DRAFT} 张图片，请分批上传。`,
        statusCode: 400,
      });
    }

    const loadedImages: Array<{
      objectKey: string;
      bytes: Uint8Array;
      mimeType: "image/jpeg" | "image/png" | "image/webp";
    }> = [];

    for (const objectKey of params.objectKeys) {
      const bytes = await this.objectStorage.getObjectBytes(
        objectKey,
        MAX_RECEIPT_IMAGE_BYTES,
      );
      const mimeType = detectImageMimeFromMagicBytes(bytes);
      if (!mimeType) {
        throw new AppError({
          code: "UNSUPPORTED_MEDIA_TYPE",
          message: "不支持的图片格式或文件已损坏，仅支持 JPEG、PNG、WebP。",
          statusCode: 415,
        });
      }
      loadedImages.push({ objectKey, bytes, mimeType });
    }

    const uniqueIncoming = deduplicateIncomingImages(loadedImages);
    const incomingUniqueBytes = uniqueIncoming.reduce(
      (sum, img) => sum + img.bytes.byteLength,
      0,
    );
    const currentStorage = await this.drafts.getReceiptStorageStats();
    if (
      currentStorage.unpurgedBytes + incomingUniqueBytes >
      this.maxUserReceiptBytes
    ) {
      throw new AppError({
        code: "PAYLOAD_TOO_LARGE",
        message:
          "小票原图存储已达配额上限，请先前往「画像与设置」一键清理已确认或失败原图后再上传。",
        statusCode: 413,
        retryable: false,
        details: {
          unpurgedBytes: currentStorage.unpurgedBytes,
          incomingBytes: incomingUniqueBytes,
          maxUserReceiptBytes: this.maxUserReceiptBytes,
        },
      });
    }

    const now = this.clock.now();
    const nowIso = now.toISOString();

    let pipelineResult;
    try {
      pipelineResult = await this.pipelineRunner.run({
        images: loadedImages.map((img) => ({
          bytes: img.bytes,
          declaredMimeType: img.mimeType,
        })),
        sourceType: params.sourceType,
        jobId: params.jobId,
        nowIso,
        signal: params.signal,
        onProgress: params.onProgress,
        drafts: this.drafts,
        profileRepo: this.profileRepo,
        visionProvider: this.visionProvider,
        clock: this.clock,
      });
    } catch (err) {
      // Pre-process validation/quota errors fail fast without creating a failed draft
      if (
        err instanceof AppError &&
        (err.code === "VALIDATION_ERROR" ||
          err.code === "PAYLOAD_TOO_LARGE" ||
          err.code === "UNSUPPORTED_MEDIA_TYPE" ||
          err.code === "PATH_TRAVERSAL_BLOCKED")
      ) {
        throw err;
      }

      const rawMessage = err instanceof Error ? err.message : String(err);
      const isTimeout =
        (err instanceof AppError && err.code === "VLM_TIMEOUT") ||
        /timeout|timed out|abort/i.test(rawMessage);
      const isSchemaFailure = /结构校验失败|items/i.test(rawMessage);
      const summary = redactString(rawMessage).slice(0, 450);

      const duplicateDraftId = await this.findDuplicateDraftHint(uniqueIncoming);
      const draftId = this.ids.nextId("draft");

      await this.tx.runInTransaction(async () => {
        const savedReceiptImages = await this.persistReceiptImages(
          uniqueIncoming,
          params.sourceType,
          nowIso,
        );
        const primaryImage = savedReceiptImages[0]!;
        const receiptImageIds = savedReceiptImages.map((img) => img.id);

        await this.drafts.createDraft({
          id: draftId,
          receiptImageId: primaryImage.id,
          receiptImageIds,
          status: "failed",
          duplicateOfDraftId: duplicateDraftId,
          purchasedAt: null,
          errorSummary: summary,
          items: [],
          cacheHit: false,
          pipelineSummary: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          confirmedAt: null,
        });
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "intake_draft.failed",
          actor: "system",
          entityType: "IntakeDraft",
          entityId: draftId,
          payload: redact({
            reason: isTimeout
              ? "timeout"
              : isSchemaFailure
                ? "schema_validation_failed"
                : "provider_error",
            imageCount: receiptImageIds.length,
            errorSummary: summary,
          }),
          createdAt: nowIso,
        });
      });

      throw new AppError({
        code: isTimeout ? "VLM_TIMEOUT" : "VLM_EXTRACTION_FAILED",
        message: isTimeout
          ? "小票识别超时，请重试或转为手动录入。"
          : isSchemaFailure
            ? "小票识别返回格式无效，已安全拦截，请重试或转为手动录入。"
            : "小票识别失败，请重试或转为手动录入。",
        statusCode: 502,
        retryable: true,
        details: { draftId },
      });
    }

    const imagesToSave: ImageToPersist[] = pipelineResult.images.map((img) => {
      const source = loadedImages[img.index];
      const mimeType =
        img.mimeType ??
        source?.mimeType ??
        detectImageMimeFromMagicBytes(img.bytes) ??
        "image/jpeg";
      return {
        objectKey: source?.objectKey ?? params.objectKeys[0]!,
        bytes: img.bytes,
        mimeType,
        sha256:
          img.sha256 ||
          crypto.createHash("sha256").update(img.bytes).digest("hex"),
      };
    });

    const draftId = this.ids.nextId("draft");
    const draftItems: IntakeDraftItem[] = pipelineResult.items.map((item) => ({
      id: this.ids.nextId("ditem"),
      rawText: redactString(item.rawText),
      name: redactString(item.name),
      canonicalName: item.canonicalName,
      category: item.category,
      quantity: clampQuantity(item.quantity) || 1,
      unit: item.unit,
      location: item.location,
      expiresAt: normalizeNullableUtcIso(item.expiresAt),
      confidence: item.confidence,
      selected: item.selected,
      isFood: item.isFood,
      allergenWarnings: [...item.allergenWarnings],
      operatorNotes: [...item.operatorNotes],
    }));

    return this.tx.runInTransaction(async () => {
      const savedReceiptImages = await this.persistReceiptImages(
        imagesToSave,
        params.sourceType,
        nowIso,
      );
      const primaryImage = savedReceiptImages[0]!;
      const receiptImageIds = savedReceiptImages.map((img) => img.id);

      const created = await this.drafts.createDraft({
        id: draftId,
        receiptImageId: primaryImage.id,
        receiptImageIds,
        status: "pending_review",
        duplicateOfDraftId: pipelineResult.duplicateOfDraftId,
        purchasedAt: pipelineResult.purchasedAt,
        errorSummary: null,
        items: draftItems,
        cacheHit: pipelineResult.cacheHit,
        pipelineSummary: pipelineResult.summary,
        createdAt: nowIso,
        updatedAt: nowIso,
        confirmedAt: null,
      });

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "intake_draft.created",
        actor: "user",
        entityType: "IntakeDraft",
        entityId: created.id,
        payload: redact({
          receiptImageId: primaryImage.id,
          receiptImageIds,
          imageCount: receiptImageIds.length,
          itemCount: created.items.length,
          duplicateOfDraftId: created.duplicateOfDraftId,
          cacheHit: pipelineResult.cacheHit,
          reusedFromDraftId: pipelineResult.reusedFromDraftId,
        }),
        createdAt: nowIso,
      });

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "intake_draft.pipeline_executed",
        actor: "system",
        entityType: "IntakeDraft",
        entityId: created.id,
        payload: redact({
          draftId: created.id,
          pipelineSummary: pipelineResult.summary,
        }),
        createdAt: nowIso,
      });

      return created;
    });
  }

  async getDraft(id: string): Promise<IntakeDraft> {
    const draft = await this.drafts.findDraftById(id);
    if (!draft) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到入库草稿: ${id}`,
        statusCode: 404,
      });
    }
    return draft;
  }

  async confirmDraft(
    id: string,
    rawInput: ConfirmIntakeDraftInput,
  ): Promise<ConfirmIntakeDraftOutput> {
    const input = ConfirmIntakeDraftInputSchema.parse(rawInput);

    return this.tx.runInTransaction(async () => {
      const existing = await this.getDraft(id);

      if (existing.status === "confirmed") {
        const existingItems = await this.inventory.findBySourceDraftId(
          existing.id,
        );
        const reconciledShoppingItems = this.shoppingListService
          ? await this.shoppingListService.findByLinkedDraftId(existing.id)
          : [];
        return {
          draft: existing,
          createdItems: existingItems,
          reconciledShoppingItems,
          alreadyConfirmed: true,
        };
      }

      if (existing.status !== "pending_review") {
        throw new AppError({
          code: "CONFLICT",
          message: `当前草稿状态为 ${existing.status}，无法确认入库。`,
          statusCode: 409,
        });
      }

      const nowIso = this.clock.now().toISOString();
      const purchasedAt = normalizeUtcIso(
        input.purchasedAt ?? existing.purchasedAt,
        nowIso,
      );

      const originalMap = new Map(existing.items.map((i) => [i.id, i]));
      const updatedItems: IntakeDraftItem[] = input.items.map((item) => {
        const original = originalMap.get(item.id);
        return {
          id: item.id,
          rawText: original?.rawText ?? item.name,
          name: item.name,
          category: item.category,
          quantity: clampQuantity(item.quantity),
          unit: item.unit,
          location: item.location,
          expiresAt: normalizeNullableUtcIso(item.expiresAt),
          confidence: original?.confidence ?? 1,
          selected: item.selected,
          isFood: original?.isFood ?? true,
          ...(original?.canonicalName !== undefined
            ? { canonicalName: original.canonicalName }
            : {}),
          ...(original?.allergenWarnings !== undefined
            ? { allergenWarnings: original.allergenWarnings }
            : {}),
          ...(original?.operatorNotes !== undefined
            ? { operatorNotes: original.operatorNotes }
            : {}),
        };
      });

      const correctionDiff = computeDraftCorrectionDiff(
        existing.items,
        updatedItems,
      );

      const selectedItems = updatedItems.filter(
        (item) => item.selected && item.quantity > 0,
      );

      const batchItems: InventoryItem[] = selectedItems.map((item) => ({
        id: this.ids.nextId("inv"),
        name: item.name,
        category: item.category,
        quantity: item.quantity,
        unit: item.unit,
        location: item.location,
        purchasedAt,
        expiresAt: item.expiresAt,
        sourceDraftId: existing.id,
        status: "active",
        notes: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }));

      const createdItems =
        batchItems.length > 0 ? await this.inventory.createMany(batchItems) : [];

      const reconciledShoppingItems = this.shoppingListService
        ? await this.shoppingListService.reconcileWithReceiptItems(
            existing.id,
            selectedItems.map((i) => i.name),
            nowIso,
          )
        : [];

      const confirmedDraft = await this.drafts.updateDraft({
        ...existing,
        status: "confirmed",
        purchasedAt,
        items: updatedItems,
        updatedAt: nowIso,
        confirmedAt: nowIso,
      });

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "intake_draft.confirmed",
        actor: "user",
        entityType: "IntakeDraft",
        entityId: confirmedDraft.id,
        payload: redact({
          createdItemIds: createdItems.map((i) => i.id),
          createdCount: createdItems.length,
          reconciledShoppingItemIds: reconciledShoppingItems.map((i) => i.id),
          reconciledShoppingCount: reconciledShoppingItems.length,
        }),
        createdAt: nowIso,
      });

      await this.audit.append({
        id: this.ids.nextId("aud"),
        eventType: "intake_draft.user_corrections",
        actor: "user",
        entityType: "IntakeDraft",
        entityId: confirmedDraft.id,
        payload: redact({
          draftId: confirmedDraft.id,
          ...correctionDiff,
        }),
        createdAt: nowIso,
      });

      return {
        draft: confirmedDraft,
        createdItems,
        reconciledShoppingItems,
        alreadyConfirmed: false,
      };
    });
  }

  async getReceiptStorageStats(): Promise<ReceiptStorageStats> {
    return this.drafts.getReceiptStorageStats();
  }

  async purgeReceiptImages(
    rawInput: Partial<PurgeReceiptsInput> = {},
    options?: { actor?: "user" | "system"; includeCancelled?: boolean },
  ): Promise<PurgeReceiptsOutput> {
    const input = PurgeReceiptsInputSchema.parse(rawInput);
    const actor = options?.actor ?? "user";
    const includeCancelled = options?.includeCancelled ?? input.includeFailed;
    const now = this.clock.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const olderThanIso =
      input.olderThanDays !== undefined
        ? new Date(nowMs - input.olderThanDays * MS_PER_DAY).toISOString()
        : undefined;

    const candidates = await this.drafts.listPurgeableReceiptImages({
      olderThanIso,
      includeFailed: input.includeFailed,
      includeCancelled,
    });

    const purgedImages: ReceiptImage[] = [];
    for (const img of candidates) {
      await this.objectStorage.deleteObject(img.objectKey);
      purgedImages.push(img);
    }

    let purgedCount = 0;
    let freedBytes = 0;

    if (purgedImages.length > 0) {
      await this.tx.runInTransaction(async () => {
        for (const img of purgedImages) {
          await this.drafts.markReceiptImagePurged(img.id, nowIso);
          purgedCount += 1;
          freedBytes += img.sizeBytes;
        }
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "receipt_images.purged",
          actor,
          entityType: "ReceiptImage",
          entityId: null,
          payload: redact({
            purgedCount,
            freedBytes,
            olderThanDays: input.olderThanDays ?? null,
            includeFailed: input.includeFailed,
            includeCancelled,
          }),
          createdAt: nowIso,
        });
      });
    }

    const remainingCount = (await this.drafts.getReceiptStorageStats())
      .unpurgedCount;

    return {
      purgedCount,
      freedBytes,
      remainingCount,
    };
  }

  async purgeOrphanReceiptImages(
    graceHours = 24,
  ): Promise<{ purgedCount: number; freedBytes: number }> {
    const safeGraceHours = Math.max(1, graceHours);
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const olderThanIso = new Date(
      now.getTime() - safeGraceHours * MS_PER_HOUR,
    ).toISOString();

    const orphans = await this.drafts.listOrphanReceiptImages(olderThanIso);
    if (orphans.length === 0) {
      return { purgedCount: 0, freedBytes: 0 };
    }

    for (const img of orphans) {
      await this.objectStorage.deleteObject(img.objectKey);
    }

    let purgedCount = 0;
    let freedBytes = 0;
    await this.tx.runInTransaction(async () => {
      for (const img of orphans) {
        if (await this.drafts.deleteReceiptImage(img.id)) {
          purgedCount += 1;
          freedBytes += img.sizeBytes;
        }
      }
      if (purgedCount > 0) {
        await this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "receipt_images.orphans_purged",
          actor: "system",
          entityType: "ReceiptImage",
          entityId: null,
          payload: redact({
            purgedCount,
            freedBytes,
            graceHours: safeGraceHours,
          }),
          createdAt: nowIso,
        });
      }
    });

    return { purgedCount, freedBytes };
  }
}
