import {
  cleanDisplayIngredientName,
  normalizeIngredientName,
} from "../../../inventory/ingredient-normalizer.js";
import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";

function appendNote(notes: readonly string[], note: string): string[] {
  return notes.includes(note) ? [...notes] : [...notes, note];
}

export class IngredientCanonicalizeOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "IngredientCanonicalizeOp";
  readonly stage = "post_process" as const;
  readonly version = "1.0.0";

  execute(
    input: WorkingDraftItem[],
    _ctx: ReceiptPipelineContext,
  ): OperatorExecutionOutput<WorkingDraftItem[]> {
    let modifiedCount = 0;

    const output: WorkingDraftItem[] = input.map((item) => {
      if (!item.isFood) {
        return {
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        };
      }

      const originalName = item.name.trim();
      const cleanedDisplay = cleanDisplayIngredientName(originalName);
      const canonicalFromOriginal = normalizeIngredientName(originalName);
      const canonicalFromCleaned = normalizeIngredientName(cleanedDisplay);
      const canonicalName =
        canonicalFromOriginal || canonicalFromCleaned || null;

      // Fall back to canonicalName if cleaning stripped everything meaningful
      const nextName =
        cleanedDisplay && !/^[\d\s.,/·•_-]+$/.test(cleanedDisplay)
          ? cleanedDisplay
          : canonicalName || originalName || item.name;

      const displayChanged = nextName !== item.name;
      if (displayChanged) {
        modifiedCount += 1;
      }

      return {
        ...item,
        name: nextName,
        canonicalName,
        allergenWarnings: [...item.allergenWarnings],
        operatorNotes: displayChanged
          ? appendNote(item.operatorNotes, "canonicalized_name")
          : [...item.operatorNotes],
      };
    });

    return {
      value: output,
      metrics: {
        inputCount: input.length,
        outputCount: output.length,
        modifiedCount,
        status: "ok",
      },
    };
  }
}
