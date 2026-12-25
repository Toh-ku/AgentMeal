import {
  StorageLocationSchema,
  VlmExtractedItemSchema,
} from "@agent-meal/protocol";
import { computeExpiresAt, normalizeNullableUtcIso } from "../../../date-utils.js";
import { AppError } from "../../../errors.js";
import type {
  OperatorExecutionOutput,
  PreProcessImage,
  ReceiptOperator,
  ReceiptPipelineContext,
  Stage2ExtractResult,
  WorkingDraftItem,
} from "../types.js";

export interface VlmExtractAndRepairOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_BASE_DELAY_MS = 200;

const TRANSIENT_ERROR_PATTERN =
  /(?:\b429\b|\b502\b|\b503\b|\b504\b|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|rate[\s_-]*limit|too many requests|temporarily unavailable|bad gateway|service unavailable|gateway timeout)/i;

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
  "UND_ERR_SOCKET",
]);

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return true;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  ) {
    return true;
  }
  return false;
}

function isTransientRetryableError(err: unknown, signal?: AbortSignal): boolean {
  if (isAbortError(err, signal)) {
    return false;
  }

  if (err instanceof AppError) {
    if (!err.retryable) {
      return false;
    }
    if (
      err.statusCode === 429 ||
      err.statusCode === 502 ||
      err.statusCode === 503 ||
      err.statusCode === 504
    ) {
      return true;
    }
    return TRANSIENT_ERROR_PATTERN.test(err.message);
  }

  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : null;
    if (
      status === 429 ||
      status === 502 ||
      status === 503 ||
      status === 504
    ) {
      return true;
    }
    if (status !== null && status >= 400 && status < 500) {
      return false;
    }
    if (typeof rec.code === "string" && TRANSIENT_ERROR_CODES.has(rec.code)) {
      return true;
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return TRANSIENT_ERROR_PATTERN.test(message);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function tryRescueMalformedItem(
  rawItem: unknown,
  effectivePurchasedAt: string,
): WorkingDraftItem | null {
  if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
    return null;
  }
  const rec = rawItem as Record<string, unknown>;
  const rawText =
    typeof rec.rawText === "string" ? rec.rawText.trim().slice(0, 200) : "";
  const rawName =
    typeof rec.name === "string" ? rec.name.trim().slice(0, 120) : "";

  if (!rawText && !rawName) {
    return null;
  }

  const name = rawName || rawText.slice(0, 120);
  const finalRawText = rawText || rawName;

  const category =
    typeof rec.category === "string" && rec.category.trim().length > 0
      ? rec.category.trim().slice(0, 60)
      : "other";

  const parsedQty = Number(rec.quantity);
  const quantity =
    Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;

  const unit =
    typeof rec.unit === "string" && rec.unit.trim().length > 0
      ? rec.unit.trim().slice(0, 32)
      : "份";

  const parsedLocation = StorageLocationSchema.safeParse(rec.location);
  const location = parsedLocation.success ? parsedLocation.data : "fridge";

  let estimatedShelfLifeDays: number | null = null;
  if (
    rec.estimatedShelfLifeDays !== null &&
    rec.estimatedShelfLifeDays !== undefined &&
    rec.estimatedShelfLifeDays !== ""
  ) {
    const n = Number(rec.estimatedShelfLifeDays);
    if (Number.isFinite(n) && n >= 1 && n <= 1095) {
      estimatedShelfLifeDays = Math.round(n);
    }
  }

  const parsedConfRaw =
    rec.confidence !== null &&
    rec.confidence !== undefined &&
    rec.confidence !== ""
      ? Number(rec.confidence)
      : NaN;
  const parsedConf =
    Number.isFinite(parsedConfRaw) && parsedConfRaw >= 0 && parsedConfRaw <= 1
      ? parsedConfRaw
      : null;
  const confidence = Math.min(parsedConf ?? 0.4, 0.4);

  const isFood = typeof rec.isFood === "boolean" ? rec.isFood : true;

  return {
    rawText: finalRawText,
    name,
    canonicalName: null,
    category,
    quantity,
    unit,
    location,
    estimatedShelfLifeDays,
    expiresAt: computeExpiresAt(effectivePurchasedAt, estimatedShelfLifeDays),
    confidence,
    selected: isFood,
    isFood,
    allergenWarnings: [],
    operatorNotes: ["repaired_from_malformed_item"],
  };
}

/**
 * Validates raw VLM receipt extraction output at item granularity, rescuing
 * partially malformed entries and isolating completely corrupt entries.
 */
export function repairAndParseVlmExtraction(
  rawExtraction: unknown,
  fallbackNowIso: string,
): {
  result: Stage2ExtractResult;
  rawItemCount: number;
  repairedCount: number;
  droppedItemCount: number;
} {
  if (
    typeof rawExtraction !== "object" ||
    rawExtraction === null ||
    Array.isArray(rawExtraction)
  ) {
    throw new AppError({
      code: "VLM_EXTRACTION_FAILED",
      message: "VLM 返回结构校验失败：顶层不是有效对象。",
      statusCode: 502,
      retryable: true,
    });
  }

  const rawObj = rawExtraction as Record<string, unknown>;
  if (!Array.isArray(rawObj.items)) {
    throw new AppError({
      code: "VLM_EXTRACTION_FAILED",
      message: "VLM 返回结构校验失败：缺少有效的 items 数组。",
      statusCode: 502,
      retryable: true,
    });
  }

  const rawPurchasedAt =
    typeof rawObj.purchasedAt === "string" ? rawObj.purchasedAt : null;
  const normalizedPurchasedAt = normalizeNullableUtcIso(rawPurchasedAt);
  const effectivePurchasedAt = normalizedPurchasedAt ?? fallbackNowIso;

  const items: WorkingDraftItem[] = [];
  let repairedCount = 0;
  let droppedItemCount = 0;

  for (const rawItem of rawObj.items) {
    const parsed = VlmExtractedItemSchema.safeParse(rawItem);
    if (parsed.success) {
      const item = parsed.data;
      const shelfLifeDays = item.estimatedShelfLifeDays ?? null;
      items.push({
        rawText: item.rawText,
        name: item.name,
        canonicalName: null,
        category: item.category,
        quantity: item.quantity,
        unit: item.unit,
        location: item.location,
        estimatedShelfLifeDays: shelfLifeDays,
        expiresAt: computeExpiresAt(effectivePurchasedAt, shelfLifeDays),
        confidence: item.confidence,
        selected: item.isFood,
        isFood: item.isFood,
        allergenWarnings: [],
        operatorNotes: [],
      });
      continue;
    }

    const rescued = tryRescueMalformedItem(rawItem, effectivePurchasedAt);
    if (rescued) {
      items.push(rescued);
      repairedCount += 1;
    } else {
      droppedItemCount += 1;
    }
  }

  if (rawObj.items.length > 0 && items.length === 0) {
    throw new AppError({
      code: "VLM_EXTRACTION_FAILED",
      message: "VLM 返回结构校验失败：所有商品条目均损坏且无法恢复。",
      statusCode: 502,
      retryable: true,
    });
  }

  return {
    result: {
      purchasedAt: normalizedPurchasedAt,
      items,
      droppedItemCount,
    },
    rawItemCount: rawObj.items.length,
    repairedCount,
    droppedItemCount,
  };
}

/**
 * Stage 2 operator: invokes VisionIntakeProvider with bounded exponential
 * backoff retry on transient upstream errors, then runs item-level validation
 * and partial rescue.
 */
export class VlmExtractAndRepairOp
  implements ReceiptOperator<PreProcessImage[], Stage2ExtractResult>
{
  readonly name = "VlmExtractAndRepairOp";
  readonly stage = "extract" as const;
  readonly version = "1.0.0";

  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options?: VlmExtractAndRepairOptions) {
    this.maxRetries = Math.max(0, options?.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.sleepFn = options?.sleep ?? abortableSleep;
  }

  async execute(
    images: PreProcessImage[],
    ctx: ReceiptPipelineContext,
  ): Promise<OperatorExecutionOutput<Stage2ExtractResult>> {
    if (!ctx.visionProvider) {
      throw new AppError({
        code: "VLM_EXTRACTION_FAILED",
        message: "未配置小票视觉识别提供方。",
        statusCode: 502,
        retryable: false,
      });
    }
    if (images.length === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "至少需要 1 张有效图片才能执行识别。",
        statusCode: 400,
      });
    }

    const visionImages = images.map((img) => ({
      bytes: img.bytes,
      mimeType: img.mimeType ?? ("image/jpeg" as const),
    }));
    const primary = visionImages[0]!;

    let rawExtraction: unknown;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (ctx.signal?.aborted) {
        throw new AppError({
          code: "VLM_TIMEOUT",
          message: "小票识别已取消或超时，请重试或转为手动录入。",
          statusCode: 502,
          retryable: true,
        });
      }

      try {
        rawExtraction = await ctx.visionProvider.extractReceipt({
          bytes: primary.bytes,
          mimeType: primary.mimeType,
          images: visionImages,
          sourceType: ctx.sourceType,
          signal: ctx.signal,
        });
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        const canRetry =
          attempt < this.maxRetries &&
          isTransientRetryableError(err, ctx.signal);
        if (!canRetry) {
          break;
        }
        const delayMs = this.baseDelayMs * Math.pow(2, attempt);
        try {
          await this.sleepFn(delayMs, ctx.signal);
        } catch (sleepErr) {
          lastError = sleepErr;
          break;
        }
      }
    }

    if (lastError !== undefined) {
      if (
        lastError instanceof AppError &&
        (lastError.code === "VLM_TIMEOUT" ||
          lastError.code === "VLM_EXTRACTION_FAILED")
      ) {
        throw lastError;
      }
      const rawMessage =
        lastError instanceof Error ? lastError.message : String(lastError);
      const isTimeout =
        isAbortError(lastError, ctx.signal) ||
        /timeout|timed out|abort/i.test(rawMessage);
      throw new AppError({
        code: isTimeout ? "VLM_TIMEOUT" : "VLM_EXTRACTION_FAILED",
        message: rawMessage || (isTimeout ? "小票识别超时" : "小票识别失败"),
        statusCode: 502,
        retryable: true,
      });
    }

    const { result, rawItemCount, repairedCount, droppedItemCount } =
      repairAndParseVlmExtraction(rawExtraction, ctx.nowIso);

    ctx.purchasedAt = result.purchasedAt;
    ctx.droppedItemCount = droppedItemCount;

    const degraded = droppedItemCount > 0 || repairedCount > 0;
    return {
      value: result,
      metrics: {
        inputCount: rawItemCount,
        outputCount: result.items.length,
        filteredCount: droppedItemCount,
        modifiedCount: repairedCount,
        status: degraded ? "degraded" : "ok",
        note: degraded
          ? `repaired=${repairedCount},dropped=${droppedItemCount}`
          : undefined,
      },
    };
  }
}
