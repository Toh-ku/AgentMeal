import type {
  IntakeDraft,
  OperatorTrace,
  ReceiptPipelineStage,
  ReceiptPipelineSummary,
  ReceiptSourceType,
  StorageLocation,
} from "@agent-meal/protocol";
import type {
  Clock,
  IntakeDraftRepository,
  ProfileRepository,
  VisionIntakeProvider,
} from "../../ports/index.js";

export interface RawReceiptImageInput {
  bytes: Uint8Array;
  declaredMimeType?: string;
}

export interface PreProcessImage {
  index: number;
  bytes: Uint8Array;
  declaredMimeType?: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | null;
  sha256: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
}

export interface WorkingDraftItem {
  rawText: string;
  name: string;
  canonicalName: string | null;
  category: string;
  quantity: number;
  unit: string;
  location: StorageLocation;
  estimatedShelfLifeDays: number | null;
  expiresAt: string | null;
  confidence: number;
  selected: boolean;
  isFood: boolean;
  allergenWarnings: string[];
  operatorNotes: string[];
}

export interface PipelineOperatorMetrics {
  inputCount: number;
  outputCount: number;
  filteredCount?: number;
  mergedCount?: number;
  modifiedCount?: number;
  status?: OperatorTrace["status"];
  note?: string;
}

export interface OperatorExecutionOutput<TOut> {
  value: TOut;
  metrics: PipelineOperatorMetrics;
}

export interface ReceiptPipelineContext {
  sourceType: ReceiptSourceType;
  nowIso: string;
  signal?: AbortSignal;
  drafts?: IntakeDraftRepository;
  profileRepo?: ProfileRepository;
  visionProvider?: VisionIntakeProvider;
  clock?: Clock;
  /** Mutable state bag carried across stages */
  inputImageCount: number;
  dedupedImageCount: number;
  cacheHit: boolean;
  reusedFromDraftId: string | null;
  duplicateOfDraftId: string | null;
  reusedDraft: IntakeDraft | null;
  purchasedAt: string | null;
  droppedItemCount: number;
  /** Optional explicit allergens override (useful for offline eval without ProfileRepository) */
  allergensOverride?: string[];
}

export interface ReceiptOperator<TIn, TOut> {
  readonly name: string;
  readonly stage: ReceiptPipelineStage;
  readonly version: string;
  execute(
    input: TIn,
    ctx: ReceiptPipelineContext,
  ): Promise<OperatorExecutionOutput<TOut>> | OperatorExecutionOutput<TOut>;
}

export interface Stage2ExtractResult {
  purchasedAt: string | null;
  items: WorkingDraftItem[];
  droppedItemCount: number;
}

export interface ReceiptPipelineResult {
  images: PreProcessImage[];
  purchasedAt: string;
  items: WorkingDraftItem[];
  cacheHit: boolean;
  reusedFromDraftId: string | null;
  duplicateOfDraftId: string | null;
  summary: ReceiptPipelineSummary;
}
