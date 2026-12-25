import type {
  OperatorExecutionOutput,
  ReceiptOperator,
  ReceiptPipelineContext,
  WorkingDraftItem,
} from "../types.js";

export type MeasureDimension = "mass" | "volume" | "count" | "other";

export interface ComparableMeasure {
  dimension: MeasureDimension;
  value: number;
  unit: string;
}

interface ParsedRawSpec {
  dimension: "mass" | "volume";
  unitTotal: number;
  multiplier: number;
  total: number;
  canonicalUnit: "g" | "ml";
  hasMultiplier: boolean;
  hasSlashContainer: boolean;
}

const MASS_UNIT_MULTIPLIERS: Readonly<Record<string, number>> = {
  g: 1,
  克: 1,
  gm: 1,
  gr: 1,
  gram: 1,
  grams: 1,
  kg: 1000,
  千克: 1000,
  公斤: 1000,
  kilogram: 1000,
  kilograms: 1000,
  斤: 500,
  市斤: 500,
  两: 50,
  mg: 0.001,
  毫克: 0.001,
};

const VOLUME_UNIT_MULTIPLIERS: Readonly<Record<string, number>> = {
  ml: 1,
  毫升: 1,
  cc: 1,
  l: 1000,
  升: 1000,
  liter: 1000,
  litre: 1000,
  liters: 1000,
  litres: 1000,
};

const COUNT_UNITS: ReadonlySet<string> = new Set([
  "个",
  "枚",
  "颗",
  "只",
  "条",
  "根",
  "把",
  "盒",
  "袋",
  "瓶",
  "罐",
  "听",
  "包",
  "份",
  "片",
  "块",
  "支",
  "杯",
  "提",
  "箱",
  "串",
  "头",
  "瓣",
  "棵",
  "朵",
  "件",
  "桶",
  "组",
  "排",
  "pc",
  "pcs",
  "piece",
  "pieces",
]);

const GENERIC_CONTAINER_UNITS: ReadonlySet<string> = new Set([
  "袋",
  "盒",
  "瓶",
  "罐",
  "听",
  "包",
  "份",
  "桶",
  "支",
  "杯",
  "件",
  "箱",
  "提",
  "组",
  "排",
]);

const SLASH_MULTIPLIABLE_CONTAINERS: ReadonlySet<string> = new Set([
  "袋",
  "盒",
  "瓶",
  "罐",
  "听",
  "包",
  "桶",
  "箱",
  "提",
  "份",
]);

// Forward spec with multiplier: e.g. "950ml*2", "950ml×2盒", "500g/袋*3", "250ml x 6"
const FORWARD_MULTIPLIER_SPEC_REGEX =
  /(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s*(kg|千克|公斤|g|克|斤|两|ml|毫升|l|升)(?![A-Za-z])(\s*\/\s*(?:袋|盒|瓶|罐|听|包|份|桶|支|杯|箱|件))?\s*[*xX×]\s*(\d+(?:\.\d+)?)/i;

// Reverse multiplier with spec: e.g. "2*500g", "3×250ml", "2盒*500g"
const REVERSE_MULTIPLIER_SPEC_REGEX =
  /(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s*(?:袋|盒|瓶|罐|听|包|份|桶|支|杯|个|件)?\s*[*xX×]\s*(\d+(?:\.\d+)?)\s*(kg|千克|公斤|g|克|斤|两|ml|毫升|l|升)(?![A-Za-z])/i;

// Single mass/volume spec: e.g. "500g/袋", "1.5kg", "2斤", "5两", "320g", "950ml"
const SINGLE_SPEC_REGEX =
  /(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s*(kg|千克|公斤|g|克|斤|两|ml|毫升|l|升)(?![A-Za-z])(\s*\/\s*(?:袋|盒|瓶|罐|听|包|份|桶|支|杯|箱|件))?/i;

function roundMeasure(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.round(value * 1000) / 1000;
}

function appendNote(notes: readonly string[], note: string): string[] {
  return notes.includes(note) ? [...notes] : [...notes, note];
}

/**
 * Converts a `(quantity, unit)` pair into a standardized comparable measure.
 * Mass units convert to `"g"`, volume units to `"ml"`, count units to `"个"`.
 */
export function convertToComparableMeasure(
  quantity: number,
  unit: string,
): ComparableMeasure {
  const trimmed = unit.trim();
  const lower = trimmed.toLowerCase();

  const massFactor = MASS_UNIT_MULTIPLIERS[lower];
  if (massFactor !== undefined) {
    return {
      dimension: "mass",
      value: roundMeasure(quantity * massFactor),
      unit: "g",
    };
  }

  const volumeFactor = VOLUME_UNIT_MULTIPLIERS[lower];
  if (volumeFactor !== undefined) {
    return {
      dimension: "volume",
      value: roundMeasure(quantity * volumeFactor),
      unit: "ml",
    };
  }

  if (lower === "打") {
    return {
      dimension: "count",
      value: roundMeasure(quantity * 12),
      unit: "个",
    };
  }

  if (COUNT_UNITS.has(lower)) {
    return {
      dimension: "count",
      value: roundMeasure(quantity),
      unit: "个",
    };
  }

  return {
    dimension: "other",
    value: roundMeasure(quantity),
    unit: trimmed,
  };
}

function normalizeFoodUnit(
  quantity: number,
  unit: string,
): { quantity: number; unit: string; normalized: boolean } {
  const trimmed = unit.trim();
  const lower = trimmed.toLowerCase();

  const massFactor = MASS_UNIT_MULTIPLIERS[lower];
  if (massFactor !== undefined) {
    const nextQty = roundMeasure(quantity * massFactor);
    const nextUnit = "g";
    const changed = nextQty !== quantity || nextUnit !== trimmed;
    return { quantity: nextQty, unit: nextUnit, normalized: changed };
  }

  const volumeFactor = VOLUME_UNIT_MULTIPLIERS[lower];
  if (volumeFactor !== undefined) {
    const nextQty = roundMeasure(quantity * volumeFactor);
    const nextUnit = "ml";
    const changed = nextQty !== quantity || nextUnit !== trimmed;
    return { quantity: nextQty, unit: nextUnit, normalized: changed };
  }

  return { quantity, unit: trimmed || unit, normalized: false };
}

function parseRawTextSpec(rawText: string): ParsedRawSpec | null {
  const forward = FORWARD_MULTIPLIER_SPEC_REGEX.exec(rawText);
  if (forward) {
    const baseQty = Number(forward[1]);
    const rawUnit = forward[2]!;
    const hasSlashContainer = Boolean(forward[3]);
    const multiplier = Number(forward[4]);
    const measure = convertToComparableMeasure(baseQty, rawUnit);
    if (
      (measure.dimension === "mass" || measure.dimension === "volume") &&
      Number.isFinite(multiplier) &&
      multiplier > 0 &&
      measure.value > 0
    ) {
      return {
        dimension: measure.dimension,
        unitTotal: measure.value,
        multiplier,
        total: roundMeasure(measure.value * multiplier),
        canonicalUnit: measure.unit as "g" | "ml",
        hasMultiplier: true,
        hasSlashContainer,
      };
    }
  }

  const reverse = REVERSE_MULTIPLIER_SPEC_REGEX.exec(rawText);
  if (reverse) {
    const multiplier = Number(reverse[1]);
    const baseQty = Number(reverse[2]);
    const rawUnit = reverse[3]!;
    const measure = convertToComparableMeasure(baseQty, rawUnit);
    if (
      (measure.dimension === "mass" || measure.dimension === "volume") &&
      Number.isFinite(multiplier) &&
      multiplier > 0 &&
      measure.value > 0
    ) {
      return {
        dimension: measure.dimension,
        unitTotal: measure.value,
        multiplier,
        total: roundMeasure(measure.value * multiplier),
        canonicalUnit: measure.unit as "g" | "ml",
        hasMultiplier: true,
        hasSlashContainer: false,
      };
    }
  }

  const single = SINGLE_SPEC_REGEX.exec(rawText);
  if (single) {
    const baseQty = Number(single[1]);
    const rawUnit = single[2]!;
    const hasSlashContainer = Boolean(single[3]);
    const measure = convertToComparableMeasure(baseQty, rawUnit);
    if (
      (measure.dimension === "mass" || measure.dimension === "volume") &&
      measure.value > 0
    ) {
      return {
        dimension: measure.dimension,
        unitTotal: measure.value,
        multiplier: 1,
        total: measure.value,
        canonicalUnit: measure.unit as "g" | "ml",
        hasMultiplier: false,
        hasSlashContainer,
      };
    }
  }

  return null;
}

function relativeDiff(a: number, b: number): number {
  const denom = Math.max(Math.abs(a), Math.abs(b), 1e-9);
  return Math.abs(a - b) / denom;
}

export class UnitAndQuantityCrossCheckOp
  implements ReceiptOperator<WorkingDraftItem[], WorkingDraftItem[]>
{
  readonly name = "UnitAndQuantityCrossCheckOp";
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

      const normalized = normalizeFoodUnit(item.quantity, item.unit);
      let nextQty = normalized.quantity;
      let nextUnit = normalized.unit;
      let nextConfidence = item.confidence;
      let nextNotes = [...item.operatorNotes];
      let changed = normalized.normalized;

      if (normalized.normalized) {
        nextNotes = appendNote(nextNotes, "unit_normalized");
      }

      const spec = parseRawTextSpec(item.rawText);
      if (spec) {
        const vlmMeasure = convertToComparableMeasure(nextQty, nextUnit);

        if (vlmMeasure.dimension === spec.dimension) {
          const totalDiff = relativeDiff(vlmMeasure.value, spec.total);
          if (totalDiff <= 0.05) {
            // VLM and rawText agree within 5%: keep normalized VLM value
          } else if (
            spec.hasMultiplier &&
            spec.multiplier > 1 &&
            relativeDiff(vlmMeasure.value, spec.unitTotal) <= 0.05
          ) {
            // VLM missed the explicit multiplier (e.g. 950ml*2 extracted as 950ml)
            nextQty = spec.total;
            nextUnit = spec.canonicalUnit;
            nextNotes = appendNote(nextNotes, "unit_quantity_crosscheck_adjusted");
            changed = true;
          } else if (totalDiff > 0.2) {
            // Strong disagreement without a clear multiplier explanation
            nextConfidence = Math.min(nextConfidence, 0.65);
            nextNotes = appendNote(nextNotes, "unit_quantity_conflict");
            changed = true;
          }
        } else if (GENERIC_CONTAINER_UNITS.has(nextUnit)) {
          if (spec.hasMultiplier) {
            // e.g. "950ml*2" with VLM "2 瓶" / "1 袋" / "1 盒" / "1 份" -> 1900 ml
            nextQty = spec.total;
            nextUnit = spec.canonicalUnit;
            nextNotes = appendNote(nextNotes, "unit_quantity_crosscheck_adjusted");
            changed = true;
          } else if (nextQty === 1) {
            // e.g. "500g/袋" with VLM "1 袋" / "1 盒" / "1 份" -> 500 g
            nextQty = spec.total;
            nextUnit = spec.canonicalUnit;
            nextNotes = appendNote(nextNotes, "unit_quantity_crosscheck_adjusted");
            changed = true;
          } else if (
            spec.hasSlashContainer &&
            SLASH_MULTIPLIABLE_CONTAINERS.has(nextUnit) &&
            Number.isInteger(nextQty) &&
            nextQty > 1 &&
            nextQty <= 20
          ) {
            // e.g. "500g/袋" with VLM "2 袋" -> 1000 g
            nextQty = roundMeasure(spec.total * nextQty);
            nextUnit = spec.canonicalUnit;
            nextNotes = appendNote(nextNotes, "unit_quantity_crosscheck_adjusted");
            changed = true;
          }
        } else if (
          (vlmMeasure.dimension === "mass" && spec.dimension === "volume") ||
          (vlmMeasure.dimension === "volume" && spec.dimension === "mass")
        ) {
          // Physical dimension conflict (e.g. ml vs g)
          nextConfidence = Math.min(nextConfidence, 0.65);
          nextNotes = appendNote(nextNotes, "unit_quantity_conflict");
          changed = true;
        }
      }

      if (changed) {
        modifiedCount += 1;
      }

      return {
        ...item,
        quantity: nextQty,
        unit: nextUnit,
        confidence: nextConfidence,
        allergenWarnings: [...item.allergenWarnings],
        operatorNotes: nextNotes,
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
