import { normalizeIngredientName } from "../../../inventory/ingredient-normalizer.js";
import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";
import { convertToComparableMeasure } from "./unit-quantity-crosscheck-op.js";

const MEASURE_TOLERANCE_RATIO = 0.05;
const RAW_TEXT_JACCARD_THRESHOLD = 0.55;

function getCanonicalKey(item: WorkingDraftItem): string {
  const base = item.canonicalName?.trim() || normalizeIngredientName(item.name);
  return base.trim().toLowerCase();
}

function normalizeForSimilarity(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s·•,，.。/\\_\-*×x()（）【】\[\]:：]+/g, "");
}

function buildCharacterBigrams(text: string): Set<string> {
  const grams = new Set<string>();
  if (text.length === 0) {
    return grams;
  }
  if (text.length === 1) {
    grams.add(text);
    return grams;
  }
  for (let i = 0; i < text.length - 1; i += 1) {
    grams.add(text.slice(i, i + 2));
  }
  return grams;
}

function computeBigramJaccard(a: string, b: string): number {
  const gramsA = buildCharacterBigrams(a);
  const gramsB = buildCharacterBigrams(b);
  if (gramsA.size === 0 || gramsB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const gram of gramsA) {
    if (gramsB.has(gram)) {
      intersection += 1;
    }
  }
  const union = gramsA.size + gramsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hasHighRawTextSimilarity(a: string, b: string): boolean {
  const normA = normalizeForSimilarity(a);
  const normB = normalizeForSimilarity(b);
  if (!normA || !normB) {
    return false;
  }
  if (normA === normB) {
    return true;
  }
  const shorterLen = Math.min(normA.length, normB.length);
  if (shorterLen >= 2 && (normA.includes(normB) || normB.includes(normA))) {
    return true;
  }
  return computeBigramJaccard(normA, normB) >= RAW_TEXT_JACCARD_THRESHOLD;
}

function hasCompatibleMeasure(
  a: WorkingDraftItem,
  b: WorkingDraftItem,
): boolean {
  const mA = convertToComparableMeasure(a.quantity, a.unit);
  const mB = convertToComparableMeasure(b.quantity, b.unit);
  if (mA.dimension !== mB.dimension) {
    return false;
  }
  if (mA.dimension === "other" && mA.unit !== mB.unit) {
    return false;
  }
  const maxVal = Math.max(Math.abs(mA.value), Math.abs(mB.value));
  if (maxVal === 0) {
    return true;
  }
  return Math.abs(mA.value - mB.value) <= maxVal * MEASURE_TOLERANCE_RATIO + 1e-9;
}

function mergeUniqueStrings(
  first: readonly string[],
  second: readonly string[],
  extra?: string,
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const item of first) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  for (const item of second) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  if (extra && !seen.has(extra)) {
    merged.push(extra);
  }
  return merged;
}

function mergeDuplicateItems(
  earlier: WorkingDraftItem,
  later: WorkingDraftItem,
): WorkingDraftItem {
  // Keep higher confidence item; tie-break keeps earlier item
  const primary = later.confidence > earlier.confidence ? later : earlier;
  const secondary = primary === earlier ? later : earlier;

  return {
    ...primary,
    allergenWarnings: mergeUniqueStrings(
      primary.allergenWarnings,
      secondary.allergenWarnings,
    ),
    operatorNotes: mergeUniqueStrings(
      primary.operatorNotes,
      secondary.operatorNotes,
      "merged_overlap_duplicate",
    ),
  };
}

export class CrossImageOverlapDedupOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "CrossImageOverlapDedupOp";
  readonly stage = "post_process" as const;
  readonly version = "1.0.0";

  execute(
    input: WorkingDraftItem[],
    ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<WorkingDraftItem[]> {
    const isMultiImage = ctx.dedupedImageCount > 1;
    let mergedCount = 0;
    const output: WorkingDraftItem[] = [];

    for (const incoming of input) {
      if (!incoming.isFood) {
        output.push({
          ...incoming,
          allergenWarnings: [...incoming.allergenWarnings],
          operatorNotes: [...incoming.operatorNotes],
        });
        continue;
      }

      const incomingKey = getCanonicalKey(incoming);
      if (!incomingKey) {
        output.push({
          ...incoming,
          allergenWarnings: [...incoming.allergenWarnings],
          operatorNotes: [...incoming.operatorNotes],
        });
        continue;
      }

      let matchedIndex = -1;
      for (let i = 0; i < output.length; i += 1) {
        const candidate = output[i]!;
        if (!candidate.isFood) {
          continue;
        }
        if (getCanonicalKey(candidate) !== incomingKey) {
          continue;
        }
        if (!hasCompatibleMeasure(candidate, incoming)) {
          continue;
        }
        if (
          isMultiImage ||
          hasHighRawTextSimilarity(candidate.rawText, incoming.rawText)
        ) {
          matchedIndex = i;
          break;
        }
      }

      if (matchedIndex !== -1) {
        output[matchedIndex] = mergeDuplicateItems(
          output[matchedIndex]!,
          incoming,
        );
        mergedCount += 1;
      } else {
        output.push({
          ...incoming,
          allergenWarnings: [...incoming.allergenWarnings],
          operatorNotes: [...incoming.operatorNotes],
        });
      }
    }

    return {
      value: output,
      metrics: {
        inputCount: input.length,
        outputCount: output.length,
        mergedCount,
        status: "ok",
      },
    };
  }
}
