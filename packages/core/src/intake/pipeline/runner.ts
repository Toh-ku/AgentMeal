import type {
  OperatorTrace,
  ReceiptPipelineSummary,
  ReceiptSourceType,
} from "@agent-meal/protocol";
import { MS_PER_DAY, normalizeUtcIso } from "../../date-utils.js";
import type {
  Clock,
  IntakeDraftRepository,
  ProfileRepository,
  VisionIntakeProvider,
} from "../../ports/index.js";
import type {
  PreProcessImage,
  RawReceiptImageInput,
  ReceiptOperator,
  ReceiptPipelineContext,
  ReceiptPipelineResult,
  Stage2ExtractResult,
  WorkingDraftItem,
} from "./types.js";

export interface ReceiptPipelineRunnerOptions {
  pipelineVersion?: string;
  preProcessOperators: ReceiptOperator<PreProcessImage[], PreProcessImage[]>[];
  extractOperator: ReceiptOperator<PreProcessImage[], Stage2ExtractResult>;
  postProcessOperators: ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>[];
  disabledOperators?: ReadonlySet<string> | readonly string[];
}

export interface RunReceiptPipelineParams {
  images: RawReceiptImageInput[];
  sourceType: ReceiptSourceType;
  nowIso?: string;
  signal?: AbortSignal;
  drafts?: IntakeDraftRepository;
  profileRepo?: ProfileRepository;
  visionProvider?: VisionIntakeProvider;
  clock?: Clock;
  allergensOverride?: string[];
}

export interface RunPostProcessOnlyParams {
  items: WorkingDraftItem[];
  sourceType?: ReceiptSourceType;
  nowIso?: string;
  purchasedAt?: string | null;
  inputImageCount?: number;
  dedupedImageCount?: number;
  droppedItemCount?: number;
  profileRepo?: ProfileRepository;
  allergensOverride?: string[];
  signal?: AbortSignal;
}

const DEFAULT_PIPELINE_VERSION = "1.0.0";
const CACHE_HIT_ACTIVE_POST_PROCESS_OPERATORS = new Set(["DraftAllergenFlagOp"]);

function roundDurationMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) {
    return 0;
  }
  return Math.round(ms * 100) / 100;
}

function buildSkippedTrace(
  op: Pick<ReceiptOperator<unknown, unknown>, "name" | "stage" | "version">,
  inputCount: number,
  outputCount: number,
  note: string,
): OperatorTrace {
  return {
    name: op.name,
    stage: op.stage,
    version: op.version,
    durationMs: 0,
    inputCount,
    outputCount,
    filteredCount: 0,
    mergedCount: 0,
    modifiedCount: 0,
    status: "skipped",
    note,
  };
}

/**
 * Orchestrates the 3-stage receipt intake operator pipeline (pre_process ->
 * extract -> post_process) and collects per-operator execution telemetry.
 */
export class ReceiptPipelineRunner {
  readonly pipelineVersion: string;
  private readonly preProcessOperators: ReceiptOperator<
    PreProcessImage[],
    PreProcessImage[]
  >[];
  private readonly extractOperator: ReceiptOperator<
    PreProcessImage[],
    Stage2ExtractResult
  >;
  private readonly postProcessOperators: ReceiptOperator<
    WorkingDraftItem[],
    WorkingDraftItem[]
  >[];
  private readonly disabledOperators: Set<string>;

  constructor(options: ReceiptPipelineRunnerOptions) {
    this.pipelineVersion = options.pipelineVersion ?? DEFAULT_PIPELINE_VERSION;
    this.preProcessOperators = [...options.preProcessOperators];
    this.extractOperator = options.extractOperator;
    this.postProcessOperators = [...options.postProcessOperators];
    this.disabledOperators = new Set(options.disabledOperators ?? []);
  }

  async run(params: RunReceiptPipelineParams): Promise<ReceiptPipelineResult> {
    const startMs = performance.now();
    const nowIso =
      params.nowIso ?? params.clock?.now().toISOString() ?? new Date().toISOString();

    let currentImages: PreProcessImage[] = params.images.map((img, index) => ({
      index,
      bytes: img.bytes,
      declaredMimeType: img.declaredMimeType,
      mimeType: null,
      sha256: "",
      sizeBytes: img.bytes.byteLength,
      width: null,
      height: null,
    }));

    const ctx: ReceiptPipelineContext = {
      sourceType: params.sourceType,
      nowIso,
      signal: params.signal,
      drafts: params.drafts,
      profileRepo: params.profileRepo,
      visionProvider: params.visionProvider,
      clock: params.clock,
      inputImageCount: params.images.length,
      dedupedImageCount: params.images.length,
      cacheHit: false,
      reusedFromDraftId: null,
      duplicateOfDraftId: null,
      reusedDraft: null,
      purchasedAt: null,
      droppedItemCount: 0,
      allergensOverride: params.allergensOverride,
    };

    const traces: OperatorTrace[] = [];

    // Stage 1: pre_process
    for (const op of this.preProcessOperators) {
      if (this.disabledOperators.has(op.name)) {
        traces.push(
          buildSkippedTrace(
            op,
            currentImages.length,
            currentImages.length,
            "disabled",
          ),
        );
        continue;
      }

      const opStart = performance.now();
      try {
        const res = await op.execute(currentImages, ctx);
        currentImages = res.value;
        traces.push({
          name: op.name,
          stage: op.stage,
          version: op.version,
          durationMs: roundDurationMs(performance.now() - opStart),
          inputCount: res.metrics.inputCount,
          outputCount: res.metrics.outputCount,
          filteredCount: res.metrics.filteredCount ?? 0,
          mergedCount: res.metrics.mergedCount ?? 0,
          modifiedCount: res.metrics.modifiedCount ?? 0,
          status: res.metrics.status ?? "ok",
          ...(res.metrics.note !== undefined ? { note: res.metrics.note } : {}),
        });
      } catch (err) {
        traces.push({
          name: op.name,
          stage: op.stage,
          version: op.version,
          durationMs: roundDurationMs(performance.now() - opStart),
          inputCount: currentImages.length,
          outputCount: 0,
          filteredCount: 0,
          mergedCount: 0,
          modifiedCount: 0,
          status: "failed",
          note: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        throw err;
      }
    }

    // Stage 2: extract
    let items: WorkingDraftItem[] = [];
    if (ctx.cacheHit && ctx.reusedDraft) {
      const reusedPurchasedAtMs = ctx.reusedDraft.purchasedAt
        ? Date.parse(ctx.reusedDraft.purchasedAt)
        : NaN;
      items = ctx.reusedDraft.items.map((item) => {
        let estimatedShelfLifeDays: number | null = null;
        if (item.expiresAt && !Number.isNaN(reusedPurchasedAtMs)) {
          const expiresMs = Date.parse(item.expiresAt);
          if (!Number.isNaN(expiresMs) && expiresMs > reusedPurchasedAtMs) {
            estimatedShelfLifeDays = Math.max(
              1,
              Math.round((expiresMs - reusedPurchasedAtMs) / MS_PER_DAY),
            );
          }
        }
        return {
          rawText: item.rawText,
          name: item.name,
          canonicalName: item.canonicalName ?? null,
          category: item.category,
          quantity: item.quantity,
          unit: item.unit,
          location: item.location,
          estimatedShelfLifeDays,
          expiresAt: item.expiresAt,
          confidence: item.confidence,
          selected: item.selected,
          isFood: item.isFood,
          allergenWarnings: [],
          operatorNotes: [...(item.operatorNotes ?? [])],
        };
      });
      traces.push(
        buildSkippedTrace(
          this.extractOperator,
          currentImages.length,
          items.length,
          "cache_hit",
        ),
      );
    } else if (this.disabledOperators.has(this.extractOperator.name)) {
      traces.push(
        buildSkippedTrace(
          this.extractOperator,
          currentImages.length,
          0,
          "disabled",
        ),
      );
    } else {
      const opStart = performance.now();
      try {
        const res = await this.extractOperator.execute(currentImages, ctx);
        items = res.value.items;
        ctx.droppedItemCount = res.value.droppedItemCount;
        if (res.value.purchasedAt) {
          ctx.purchasedAt = res.value.purchasedAt;
        }
        traces.push({
          name: this.extractOperator.name,
          stage: this.extractOperator.stage,
          version: this.extractOperator.version,
          durationMs: roundDurationMs(performance.now() - opStart),
          inputCount: res.metrics.inputCount,
          outputCount: res.metrics.outputCount,
          filteredCount: res.metrics.filteredCount ?? 0,
          mergedCount: res.metrics.mergedCount ?? 0,
          modifiedCount: res.metrics.modifiedCount ?? 0,
          status: res.metrics.status ?? "ok",
          ...(res.metrics.note !== undefined ? { note: res.metrics.note } : {}),
        });
      } catch (err) {
        traces.push({
          name: this.extractOperator.name,
          stage: this.extractOperator.stage,
          version: this.extractOperator.version,
          durationMs: roundDurationMs(performance.now() - opStart),
          inputCount: currentImages.length,
          outputCount: 0,
          filteredCount: 0,
          mergedCount: 0,
          modifiedCount: 0,
          status: "failed",
          note: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        throw err;
      }
    }

    // Stage 3: post_process
    items = await this.executePostProcessStage(items, ctx, traces);

    const summary: ReceiptPipelineSummary = {
      pipelineVersion: this.pipelineVersion,
      totalDurationMs: roundDurationMs(performance.now() - startMs),
      cacheHit: ctx.cacheHit,
      reusedFromDraftId: ctx.reusedFromDraftId,
      inputImageCount: ctx.inputImageCount,
      dedupedImageCount: ctx.dedupedImageCount,
      droppedItemCount: ctx.droppedItemCount,
      operators: traces,
    };

    return {
      images: currentImages,
      purchasedAt: normalizeUtcIso(ctx.purchasedAt, ctx.nowIso),
      items,
      cacheHit: ctx.cacheHit,
      reusedFromDraftId: ctx.reusedFromDraftId,
      duplicateOfDraftId: ctx.duplicateOfDraftId,
      summary,
    };
  }

  /**
   * Executes only Stage 3 post-process operators over pre-populated items.
   * Useful for deterministic unit tests and offline evaluation datasets.
   */
  async runPostProcessOnly(params: RunPostProcessOnlyParams): Promise<{
    items: WorkingDraftItem[];
    purchasedAt: string;
    summary: ReceiptPipelineSummary;
  }> {
    const startMs = performance.now();
    const nowIso = params.nowIso ?? new Date().toISOString();
    const ctx: ReceiptPipelineContext = {
      sourceType: params.sourceType ?? "receipt_photo",
      nowIso,
      signal: params.signal,
      profileRepo: params.profileRepo,
      inputImageCount: params.inputImageCount ?? 1,
      dedupedImageCount: params.dedupedImageCount ?? 1,
      cacheHit: false,
      reusedFromDraftId: null,
      duplicateOfDraftId: null,
      reusedDraft: null,
      purchasedAt: params.purchasedAt ?? null,
      droppedItemCount: params.droppedItemCount ?? 0,
      allergensOverride: params.allergensOverride,
    };

    const traces: OperatorTrace[] = [];
    const items = await this.executePostProcessStage(
      params.items.map((item) => ({
        ...item,
        allergenWarnings: [...item.allergenWarnings],
        operatorNotes: [...item.operatorNotes],
      })),
      ctx,
      traces,
    );

    const summary: ReceiptPipelineSummary = {
      pipelineVersion: this.pipelineVersion,
      totalDurationMs: roundDurationMs(performance.now() - startMs),
      cacheHit: false,
      reusedFromDraftId: null,
      inputImageCount: ctx.inputImageCount,
      dedupedImageCount: ctx.dedupedImageCount,
      droppedItemCount: ctx.droppedItemCount,
      operators: traces,
    };

    return {
      items,
      purchasedAt: normalizeUtcIso(ctx.purchasedAt, ctx.nowIso),
      summary,
    };
  }

  private async executePostProcessStage(
    initialItems: WorkingDraftItem[],
    ctx: ReceiptPipelineContext,
    traces: OperatorTrace[],
  ): Promise<WorkingDraftItem[]> {
    let items = initialItems;

    for (const op of this.postProcessOperators) {
      if (this.disabledOperators.has(op.name)) {
        traces.push(
          buildSkippedTrace(op, items.length, items.length, "disabled"),
        );
        continue;
      }

      if (ctx.cacheHit && !CACHE_HIT_ACTIVE_POST_PROCESS_OPERATORS.has(op.name)) {
        traces.push(
          buildSkippedTrace(op, items.length, items.length, "cache_hit"),
        );
        continue;
      }

      const opStart = performance.now();
      try {
        const res = await op.execute(items, ctx);
        items = res.value;
        traces.push({
          name: op.name,
          stage: op.stage,
          version: op.version,
          durationMs: roundDurationMs(performance.now() - opStart),
          inputCount: res.metrics.inputCount,
          outputCount: res.metrics.outputCount,
          filteredCount: res.metrics.filteredCount ?? 0,
          mergedCount: res.metrics.mergedCount ?? 0,
          modifiedCount: res.metrics.modifiedCount ?? 0,
          status: res.metrics.status ?? "ok",
          ...(res.metrics.note !== undefined ? { note: res.metrics.note } : {}),
        });
      } catch (err) {
        traces.push({
          name: op.name,
          stage: op.stage,
          version: op.version,
          durationMs: roundDurationMs(performance.now() - opStart),
          inputCount: items.length,
          outputCount: 0,
          filteredCount: 0,
          mergedCount: 0,
          modifiedCount: 0,
          status: "failed",
          note: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        throw err;
      }
    }

    return items;
  }
}
