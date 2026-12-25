import { checkAllergens } from "../../../security/allergen-guard.js";
import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";

function appendNote(notes: readonly string[], note: string): string[] {
  return notes.includes(note) ? [...notes] : [...notes, note];
}

function formatAllergenWarning(allergen: string, matchedTerm: string): string {
  const trimmedAllergen = allergen.trim();
  const trimmedMatch = matchedTerm.trim();
  if (trimmedAllergen.toLowerCase() === trimmedMatch.toLowerCase()) {
    return trimmedAllergen;
  }
  return `${trimmedAllergen}（${trimmedMatch}）`;
}

export class DraftAllergenFlagOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "DraftAllergenFlagOp";
  readonly stage = "post_process" as const;
  readonly version = "1.0.0";

  async execute(
    input: WorkingDraftItem[],
    ctx: ReceiptPipelineContext,
  ): Promise<OperatorExecutionOutput<WorkingDraftItem[]>> {
    const rawAllergens =
      ctx.allergensOverride ?? (await ctx.profileRepo?.get())?.allergens ?? [];
    const allergens = rawAllergens
      .map((a) => a.trim())
      .filter((a) => a.length > 0);

    if (allergens.length === 0) {
      return {
        value: input.map((item) => ({
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        })),
        metrics: {
          inputCount: input.length,
          outputCount: input.length,
          modifiedCount: 0,
          status: "skipped",
          note: "no_allergens_configured",
        },
      };
    }

    let modifiedCount = 0;

    const output: WorkingDraftItem[] = input.map((item) => {
      if (!item.isFood) {
        return {
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        };
      }

      const check = checkAllergens(allergens, [
        item.name,
        item.canonicalName,
        item.rawText,
      ]);

      if (!check.blocked || check.matches.length === 0) {
        return {
          ...item,
          allergenWarnings: [...item.allergenWarnings],
          operatorNotes: [...item.operatorNotes],
        };
      }

      const warnings = [...item.allergenWarnings];
      const seen = new Set(warnings);
      for (const match of check.matches) {
        const formatted = formatAllergenWarning(
          match.allergen,
          match.matchedTerm,
        );
        if (!seen.has(formatted)) {
          seen.add(formatted);
          warnings.push(formatted);
        }
      }

      modifiedCount += 1;

      // ADR 0032: Attach allergenWarnings for human review highlight; NEVER silently delete or uncheck
      return {
        ...item,
        allergenWarnings: warnings,
        operatorNotes: appendNote(item.operatorNotes, "allergen_flagged"),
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
