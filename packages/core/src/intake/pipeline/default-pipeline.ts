import { BatchSelfDedupOp } from "./operators/batch-self-dedup-op.js";
import { CrossImageOverlapDedupOp } from "./operators/cross-image-overlap-dedup-op.js";
import { DraftAllergenFlagOp } from "./operators/draft-allergen-flag-op.js";
import {
  ImageQualityGateOp,
  type ImageQualityGateOptions,
} from "./operators/image-quality-gate-op.js";
import { IngredientCanonicalizeOp } from "./operators/ingredient-canonicalize-op.js";
import { NonFoodFilterOp } from "./operators/non-food-filter-op.js";
import { ReceiptCacheLookupOp } from "./operators/receipt-cache-lookup-op.js";
import { ReceiptPiiScrubOp } from "./operators/receipt-pii-scrub-op.js";
import { ShelfLifeAndLocationEnrichOp } from "./operators/shelf-life-location-enrich-op.js";
import { UnitAndQuantityCrossCheckOp } from "./operators/unit-quantity-crosscheck-op.js";
import {
  VlmExtractAndRepairOp,
  type VlmExtractAndRepairOptions,
} from "./operators/vlm-extract-and-repair-op.js";
import { ReceiptPipelineRunner } from "./runner.js";
import type {
  PreProcessImage,
  ReceiptOperator,
  Stage2ExtractResult,
} from "./types.js";

export interface DefaultReceiptPipelineOptions {
  pipelineVersion?: string;
  disabledOperators?: ReadonlySet<string> | readonly string[];
  imageQualityGateOptions?: ImageQualityGateOptions;
  vlmExtractOptions?: VlmExtractAndRepairOptions;
  extractOperator?: ReceiptOperator<PreProcessImage[], Stage2ExtractResult>;
}

/**
 * Builds the default 3-stage, 10-operator ReceiptPipelineRunner defined by ADR 0032.
 */
export function createDefaultReceiptPipeline(
  options?: DefaultReceiptPipelineOptions,
): ReceiptPipelineRunner {
  return new ReceiptPipelineRunner({
    pipelineVersion: options?.pipelineVersion ?? "1.0.0",
    disabledOperators: options?.disabledOperators,
    preProcessOperators: [
      new BatchSelfDedupOp(),
      new ImageQualityGateOp(options?.imageQualityGateOptions),
      new ReceiptCacheLookupOp(),
    ],
    extractOperator:
      options?.extractOperator ??
      new VlmExtractAndRepairOp(options?.vlmExtractOptions),
    postProcessOperators: [
      new ReceiptPiiScrubOp(),
      new NonFoodFilterOp(),
      new IngredientCanonicalizeOp(),
      new UnitAndQuantityCrossCheckOp(),
      new CrossImageOverlapDedupOp(),
      new ShelfLifeAndLocationEnrichOp(),
      new DraftAllergenFlagOp(),
    ],
  });
}
