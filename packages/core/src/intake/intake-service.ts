import crypto from "node:crypto";
import {
  ConfirmIntakeDraftInputSchema,
  MAX_RECEIPT_IMAGES_PER_DRAFT,
  PurgeReceiptsInputSchema,
  VlmReceiptExtractionSchema,
  type ConfirmIntakeDraftInput,
  type ConfirmIntakeDraftOutput,
  type IntakeDraft,
  type IntakeDraftItem,
  type InventoryItem,
  type PurgeReceiptsInput,
  type PurgeReceiptsOutput,
  type ReceiptImage,
  type ReceiptSourceType,
  type ReceiptStorageStats,
} from "@agent-meal/protocol";
import { normalizeNullableUtcIso, normalizeUtcIso } from "../date-utils.js";
import { AppError } from "../errors.js";
import { clampQuantity } from "../inventory/inventory-service.js";
import type {
  AuditRepository,
  Clock,
  IdGenerator,
  ImageStore,
  IntakeDraftRepository,
  InventoryRepository,
  TransactionManager,
  VisionIntakeProvider,
} from "../ports/index.js";
import { redact, redactString } from "../security/redact.js";
import type { ShoppingListService } from "../shopping-list/shopping-list-service.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_HOUR = 60 * 60 * 1000;
export const DEFAULT_MAX_USER_RECEIPT_BYTES = 200 * 1024 * 1024; // 200MB

function computeExpiresAt(
  baseIso: string,
  shelfLifeDays: number | null | undefined,
): string | null {
  if (!shelfLifeDays || shelfLifeDays <= 0) {
    return null;
  }
  const baseMs = Date.parse(baseIso);
  if (Number.isNaN(baseMs)) {
    return null;
  }
  return new Date(baseMs + shelfLifeDays * MS_PER_DAY).toISOString();
}

function normalizePurchasedAt(
  rawPurchasedAt: string | null | undefined,
  fallbackIso: string,
): string {
  return normalizeUtcIso(rawPurchasedAt, fallbackIso);
}

export interface IntakeServiceOptions {
  maxUserReceiptBytes?: number;
}

export class IntakeService {
  private readonly maxUserReceiptBytes: number;

  constructor(
    private readonly drafts: IntakeDraftRepository,
    private readonly inventory: InventoryRepository,
    private readonly audit: AuditRepository,
    private readonly tx: TransactionManager,
    private readonly imageStore: ImageStore,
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
  }

  async createDraftFromImage(params: {
    bytes: Uint8Array;
    declaredMimeType?: string;
    sourceType: ReceiptSourceType;
    signal?: AbortSignal;
  }): Promise<IntakeDraft> {
    return this.createDraftFromImages({
      images: [
        {
          bytes: params.bytes,
          declaredMimeType: params.declaredMimeType,
        },
      ],
      sourceType: params.sourceType,
      signal: params.signal,
    });
  }

  async createDraftFromImages(params: {
    images: Array<{
      bytes: Uint8Array;
      declaredMimeType?: string;
    }>;
    sourceType: ReceiptSourceType;
    signal?: AbortSignal;
  }): Promise<IntakeDraft> {
    if (params.images.length === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "至少需要上传 1 张小票或订单截图。",
        statusCode: 400,
      });
    }
    if (params.images.length > MAX_RECEIPT_IMAGES_PER_DRAFT) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: `单次最多合并 ${MAX_RECEIPT_IMAGES_PER_DRAFT} 张图片，请分批上传。`,
        statusCode: 400,
      });
    }

    const incomingTotalBytes = params.images.reduce(
      (sum, img) => sum + img.bytes.byteLength,
      0,
    );
    const currentStorage = this.drafts.getReceiptStorageStats();
    if (
      currentStorage.unpurgedBytes + incomingTotalBytes >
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
          incomingBytes: incomingTotalBytes,
          maxUserReceiptBytes: this.maxUserReceiptBytes,
        },
      });
    }

    const now = this.clock.now();
    const nowIso = now.toISOString();

    let duplicateDraftId: string | null = null;
    const savedReceiptImages: ReceiptImage[] = [];
    const savedRelativePaths: string[] = [];
    const visionImages: Array<{
      bytes: Uint8Array;
      mimeType: "image/jpeg" | "image/png" | "image/webp";
    }> = [];

    try {
      for (const item of params.images) {
        const sha256 = crypto
          .createHash("sha256")
          .update(item.bytes)
          .digest("hex");

        if (!duplicateDraftId) {
          const existingImage = this.drafts.findReceiptImageBySha256(sha256);
          const duplicateDraft = existingImage
            ? this.drafts.findLatestDraftByReceiptImageId(existingImage.id)
            : null;
          if (duplicateDraft) {
            duplicateDraftId = duplicateDraft.id;
          }
        }

        const imageId = this.ids.nextId("img");
        const saved = await this.imageStore.saveImage({
          id: imageId,
          bytes: item.bytes,
          declaredMimeType: item.declaredMimeType,
          createdAt: now,
        });
        savedRelativePaths.push(saved.relativePath);

        const receiptImage: ReceiptImage = this.drafts.createReceiptImage({
          id: imageId,
          sha256,
          sourceType: params.sourceType,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
          relativePath: saved.relativePath,
          createdAt: nowIso,
          purgedAt: null,
        });
        savedReceiptImages.push(receiptImage);
        visionImages.push({
          bytes: item.bytes,
          mimeType: saved.mimeType,
        });
      }
    } catch (err) {
      for (const img of savedReceiptImages) {
        try {
          this.drafts.deleteReceiptImage(img.id);
        } catch {
          // Best-effort rollback of partial receipt_images rows
        }
      }
      for (const relPath of savedRelativePaths) {
        try {
          await this.imageStore.purgeImage(relPath);
        } catch {
          // Best-effort rollback of partial disk files
        }
      }
      throw err;
    }

    const primaryImage = savedReceiptImages[0]!;
    const primaryVisionImage = visionImages[0]!;
    const receiptImageIds = savedReceiptImages.map((img) => img.id);
    const draftId = this.ids.nextId("draft");

    let rawExtraction: unknown;
    try {
      rawExtraction = await this.visionProvider.extractReceipt({
        bytes: primaryVisionImage.bytes,
        mimeType: primaryVisionImage.mimeType,
        images: visionImages,
        sourceType: params.sourceType,
        signal: params.signal,
      });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const isTimeout = /timeout|timed out|abort/i.test(rawMessage);
      const summary = redactString(rawMessage).slice(0, 450);

      this.tx.runInTransaction(() => {
        this.drafts.createDraft({
          id: draftId,
          receiptImageId: primaryImage.id,
          receiptImageIds,
          status: "failed",
          duplicateOfDraftId: duplicateDraftId,
          purchasedAt: null,
          errorSummary: summary,
          items: [],
          createdAt: nowIso,
          updatedAt: nowIso,
          confirmedAt: null,
        });
        this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "intake_draft.failed",
          actor: "system",
          entityType: "IntakeDraft",
          entityId: draftId,
          payload: redact({
            reason: isTimeout ? "timeout" : "provider_error",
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
          : "小票识别失败，请重试或转为手动录入。",
        statusCode: 502,
        retryable: true,
        details: { draftId },
      });
    }

    const parsed = VlmReceiptExtractionSchema.safeParse(rawExtraction);
    if (!parsed.success) {
      const summary = redactString(
        `VLM 返回结构校验失败: ${parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      ).slice(0, 450);

      this.tx.runInTransaction(() => {
        this.drafts.createDraft({
          id: draftId,
          receiptImageId: primaryImage.id,
          receiptImageIds,
          status: "failed",
          duplicateOfDraftId: duplicateDraftId,
          purchasedAt: null,
          errorSummary: summary,
          items: [],
          createdAt: nowIso,
          updatedAt: nowIso,
          confirmedAt: null,
        });
        this.audit.append({
          id: this.ids.nextId("aud"),
          eventType: "intake_draft.failed",
          actor: "system",
          entityType: "IntakeDraft",
          entityId: draftId,
          payload: redact({
            reason: "schema_validation_failed",
            imageCount: receiptImageIds.length,
            errorSummary: summary,
          }),
          createdAt: nowIso,
        });
      });

      throw new AppError({
        code: "VLM_EXTRACTION_FAILED",
        message: "小票识别返回格式无效，已安全拦截，请重试或转为手动录入。",
        statusCode: 502,
        retryable: true,
        details: { draftId },
      });
    }

    const purchasedAt = normalizePurchasedAt(parsed.data.purchasedAt, nowIso);
    const draftItems: IntakeDraftItem[] = parsed.data.items.map((item) => ({
      id: this.ids.nextId("ditem"),
      rawText: redactString(item.rawText),
      name: redactString(item.name),
      category: item.category,
      quantity: clampQuantity(item.quantity) || 1,
      unit: item.unit,
      location: item.location,
      expiresAt: computeExpiresAt(purchasedAt, item.estimatedShelfLifeDays),
      confidence: item.confidence,
      selected: item.isFood,
      isFood: item.isFood,
    }));

    return this.tx.runInTransaction(() => {
      const created = this.drafts.createDraft({
        id: draftId,
        receiptImageId: primaryImage.id,
        receiptImageIds,
        status: "pending_review",
        duplicateOfDraftId: duplicateDraftId,
        purchasedAt,
        errorSummary: null,
        items: draftItems,
        createdAt: nowIso,
        updatedAt: nowIso,
        confirmedAt: null,
      });

      this.audit.append({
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
        }),
        createdAt: nowIso,
      });

      return created;
    });
  }

  getDraft(id: string): IntakeDraft {
    const draft = this.drafts.findDraftById(id);
    if (!draft) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `未找到入库草稿: ${id}`,
        statusCode: 404,
      });
    }
    return draft;
  }

  confirmDraft(
    id: string,
    rawInput: ConfirmIntakeDraftInput,
  ): ConfirmIntakeDraftOutput {
    const input = ConfirmIntakeDraftInputSchema.parse(rawInput);

    return this.tx.runInTransaction(() => {
      const existing = this.getDraft(id);

      if (existing.status === "confirmed") {
        const existingItems = this.inventory.findBySourceDraftId(existing.id);
        const reconciledShoppingItems = this.shoppingListService
          ? this.shoppingListService.findByLinkedDraftId(existing.id)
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
      const purchasedAt = normalizePurchasedAt(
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
        };
      });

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
        batchItems.length > 0 ? this.inventory.createMany(batchItems) : [];

      const reconciledShoppingItems = this.shoppingListService
        ? this.shoppingListService.reconcileWithReceiptItems(
            existing.id,
            selectedItems.map((i) => i.name),
            nowIso,
          )
        : [];

      const confirmedDraft = this.drafts.updateDraft({
        ...existing,
        status: "confirmed",
        purchasedAt,
        items: updatedItems,
        updatedAt: nowIso,
        confirmedAt: nowIso,
      });

      this.audit.append({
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

      return {
        draft: confirmedDraft,
        createdItems,
        reconciledShoppingItems,
        alreadyConfirmed: false,
      };
    });
  }

  getReceiptStorageStats(): ReceiptStorageStats {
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

    const candidates = this.drafts.listPurgeableReceiptImages({
      olderThanIso,
      includeFailed: input.includeFailed,
      includeCancelled,
    });

    const purgedImages: ReceiptImage[] = [];
    for (const img of candidates) {
      await this.imageStore.purgeImage(img.relativePath);
      purgedImages.push(img);
    }

    let purgedCount = 0;
    let freedBytes = 0;

    if (purgedImages.length > 0) {
      this.tx.runInTransaction(() => {
        for (const img of purgedImages) {
          this.drafts.markReceiptImagePurged(img.id, nowIso);
          purgedCount += 1;
          freedBytes += img.sizeBytes;
        }
        this.audit.append({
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

    const remainingCount = this.drafts.getReceiptStorageStats().unpurgedCount;

    if (purgedImages.length > 0) {
      await this.imageStore.removeEmptyMonthDirs?.();
    }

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

    const orphans = this.drafts.listOrphanReceiptImages(olderThanIso);
    if (orphans.length === 0) {
      return { purgedCount: 0, freedBytes: 0 };
    }

    for (const img of orphans) {
      await this.imageStore.purgeImage(img.relativePath);
    }

    let purgedCount = 0;
    let freedBytes = 0;
    this.tx.runInTransaction(() => {
      for (const img of orphans) {
        if (this.drafts.deleteReceiptImage(img.id)) {
          purgedCount += 1;
          freedBytes += img.sizeBytes;
        }
      }
      if (purgedCount > 0) {
        this.audit.append({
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

    await this.imageStore.removeEmptyMonthDirs?.();

    return { purgedCount, freedBytes };
  }
}
