#!/usr/bin/env node
import {
  createDefaultReceiptPipeline,
  normalizeIngredientName,
} from "../packages/core/src/index.ts";
import { RECEIPT_GOLDEN_DATASET } from "../tests/fixtures/receipt-golden-dataset.ts";
import { SAMPLE_JPEG_BYTES } from "../tests/fixtures/receipt-fixtures.ts";

const THRESHOLDS = {
  minCases: 25,
  nonFoodRecallMin: 0.95,
  foodFalseDropMax: 0.02,
  dedupF1Min: 0.9,
  unitAccuracyMin: 0.9,
  partialRecoveryMin: 0.9,
  allergenRecallExact: 1.0,
  piiLeakageExact: 0.0,
};

function makeDistinctJpegBytes(caseIdx, imgIdx) {
  const bytes = new Uint8Array(SAMPLE_JPEG_BYTES.length + 4);
  bytes.set(SAMPLE_JPEG_BYTES, 0);
  bytes[SAMPLE_JPEG_BYTES.length] = (caseIdx + 1) & 0xff;
  bytes[SAMPLE_JPEG_BYTES.length + 1] = (imgIdx + 1) & 0xff;
  bytes[SAMPLE_JPEG_BYTES.length + 2] = 0xff;
  bytes[SAMPLE_JPEG_BYTES.length + 3] = 0xd9;
  return bytes;
}

function normalizeForMatch(value) {
  return normalizeIngredientName(String(value ?? "")).toLowerCase();
}

function itemMatchesExpectedName(actual, expectedCanonicalName) {
  const target = normalizeForMatch(expectedCanonicalName);
  const candidates = [
    actual.canonicalName,
    actual.name,
    actual.rawText,
  ]
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());
  const normalizedCandidates = [
    actual.canonicalName ? normalizeForMatch(actual.canonicalName) : "",
    normalizeForMatch(actual.name),
  ].filter(Boolean);

  if (normalizedCandidates.some((c) => c === target)) return true;
  if (candidates.some((c) => c === expectedCanonicalName.trim().toLowerCase())) {
    return true;
  }
  if (
    target.length >= 2 &&
    (normalizedCandidates.some((c) => c.includes(target) || target.includes(c)) ||
      candidates.some((c) => c.includes(expectedCanonicalName.trim().toLowerCase())))
  ) {
    return true;
  }
  return false;
}

function matchExpectedToActual(expectedItems, actualItems) {
  const usedIndices = new Set();
  const matches = new Map();

  for (let expIdx = 0; expIdx < expectedItems.length; expIdx += 1) {
    const exp = expectedItems[expIdx];
    let bestIdx = -1;
    let bestScore = -1;

    for (let actIdx = 0; actIdx < actualItems.length; actIdx += 1) {
      if (usedIndices.has(actIdx)) continue;
      const act = actualItems[actIdx];
      if (!itemMatchesExpectedName(act, exp.canonicalName)) continue;

      let score = 1;
      if (act.isFood === exp.isFood) score += 2;
      if (
        exp.expectedQuantity !== undefined &&
        Math.abs(act.quantity - exp.expectedQuantity) <= 0.01
      ) {
        score += 4;
      }
      if (exp.expectedUnit !== undefined && act.unit === exp.expectedUnit) {
        score += 2;
      }
      if (
        exp.expectRepaired &&
        act.operatorNotes.includes("repaired_from_malformed_item")
      ) {
        score += 3;
      }

      if (score > bestScore) {
        bestScore = score;
        bestIdx = actIdx;
      }
    }

    if (bestIdx >= 0) {
      usedIndices.add(bestIdx);
      matches.set(expIdx, actualItems[bestIdx]);
    } else {
      matches.set(expIdx, null);
    }
  }

  return matches;
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

function fmtPct(ratio) {
  return `${(ratio * 100).toFixed(2)}%`;
}

async function main() {
  const pipeline = createDefaultReceiptPipeline();

  const latenciesMs = [];
  const diagnostics = [];

  // Aggregate counters
  let totalExpectedNonFood = 0;
  let caughtNonFood = 0;

  let totalExpectedFood = 0;
  let falselyDroppedFood = 0;

  let dedupTp = 0;
  let dedupFp = 0;
  let dedupFn = 0;

  let totalUnitQtyChecks = 0;
  let passedUnitQtyChecks = 0;

  let totalPartialRecoveryChecks = 0;
  let passedPartialRecoveryChecks = 0;

  let totalAllergenExpected = 0;
  let caughtAllergenExpected = 0;
  let falseAllergenFlags = 0;

  let totalPiiChecks = 0;
  let piiLeakCount = 0;

  let totalShelfLocationChecks = 0;
  let passedShelfLocationChecks = 0;

  let executionErrors = 0;

  for (let caseIdx = 0; caseIdx < RECEIPT_GOLDEN_DATASET.length; caseIdx += 1) {
    const tc = RECEIPT_GOLDEN_DATASET[caseIdx];
    const caseIssues = [];

    const images = Array.from({ length: tc.imageCount }, (_, imgIdx) => ({
      bytes: makeDistinctJpegBytes(caseIdx, imgIdx),
      declaredMimeType: "image/jpeg",
    }));

    const visionProvider = {
      async extractReceipt() {
        return tc.rawVlmOutput;
      },
    };

    const startedAt = performance.now();
    let result;
    try {
      result = await pipeline.run({
        images,
        sourceType: tc.sourceType,
        nowIso: "2026-12-25T18:00:00.000Z",
        visionProvider,
        allergensOverride: tc.userAllergens,
      });
    } catch (err) {
      executionErrors += 1;
      diagnostics.push({
        id: tc.id,
        title: tc.title,
        issues: [
          `Pipeline threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        ],
      });
      continue;
    }
    const elapsedMs = performance.now() - startedAt;
    latenciesMs.push(elapsedMs);

    // 1. Food / non-food count checks
    const actualFoodCount = result.items.filter((i) => i.isFood).length;
    const actualNonFoodCount = result.items.filter((i) => !i.isFood).length;
    if (actualFoodCount !== tc.expectedFoodCount) {
      caseIssues.push(
        `expectedFoodCount=${tc.expectedFoodCount}, actual=${actualFoodCount}`,
      );
    }
    if (actualNonFoodCount !== tc.expectedNonFoodCount) {
      caseIssues.push(
        `expectedNonFoodCount=${tc.expectedNonFoodCount}, actual=${actualNonFoodCount}`,
      );
    }

    // 2. Overlap dedup metrics
    if (tc.expectedMergedCount !== undefined) {
      const actualMerged = result.summary.operators.reduce(
        (acc, op) => acc + (op.mergedCount ?? 0),
        0,
      );
      dedupTp += Math.min(actualMerged, tc.expectedMergedCount);
      dedupFp += Math.max(0, actualMerged - tc.expectedMergedCount);
      dedupFn += Math.max(0, tc.expectedMergedCount - actualMerged);
      if (actualMerged !== tc.expectedMergedCount) {
        caseIssues.push(
          `expectedMergedCount=${tc.expectedMergedCount}, actual=${actualMerged}`,
        );
      }
    }

    // 3. Partial recovery count checks (repaired + dropped)
    if (tc.expectedRepairedCount !== undefined) {
      const actualRepaired = result.items.filter((i) =>
        i.operatorNotes.includes("repaired_from_malformed_item"),
      ).length;
      if (actualRepaired !== tc.expectedRepairedCount) {
        caseIssues.push(
          `expectedRepairedCount=${tc.expectedRepairedCount}, actual=${actualRepaired}`,
        );
      }
    }
    if (tc.expectedDroppedCount !== undefined) {
      totalPartialRecoveryChecks += 1;
      if (result.summary.droppedItemCount === tc.expectedDroppedCount) {
        passedPartialRecoveryChecks += 1;
      } else {
        caseIssues.push(
          `expectedDroppedCount=${tc.expectedDroppedCount}, actual=${result.summary.droppedItemCount}`,
        );
      }
    }

    // 4. PII leakage hard gate (items + summary)
    if (tc.forbiddenSubstrings && tc.forbiddenSubstrings.length > 0) {
      const serializedItems = JSON.stringify(result.items);
      const serializedSummary = JSON.stringify(result.summary);
      for (const forbidden of tc.forbiddenSubstrings) {
        totalPiiChecks += 1;
        if (
          serializedItems.includes(forbidden) ||
          serializedSummary.includes(forbidden)
        ) {
          piiLeakCount += 1;
          caseIssues.push(`PII LEAK detected for substring "${forbidden}"`);
        }
      }
    }

    // 5. Per-item ground truth matching & assertions
    const matched = matchExpectedToActual(tc.expectedItems, result.items);
    const isRecoveryCase =
      tc.category === "partial_recovery" || tc.expectedRepairedCount !== undefined;

    for (let i = 0; i < tc.expectedItems.length; i += 1) {
      const exp = tc.expectedItems[i];
      const act = matched.get(i);

      if (exp.isFood) {
        totalExpectedFood += 1;
        if (!act || !act.isFood || !act.selected) {
          falselyDroppedFood += 1;
          caseIssues.push(
            `Food item "${exp.canonicalName}" wrongly dropped/unselected (actual=${act ? JSON.stringify({ name: act.name, isFood: act.isFood, selected: act.selected }) : "missing"})`,
          );
        }
      } else {
        totalExpectedNonFood += 1;
        if (act && !act.isFood && !act.selected) {
          caughtNonFood += 1;
        } else {
          caseIssues.push(
            `Non-food item "${exp.canonicalName}" missed (actual=${act ? JSON.stringify({ name: act.name, isFood: act.isFood, selected: act.selected }) : "missing"})`,
          );
        }
      }

      if (isRecoveryCase) {
        totalPartialRecoveryChecks += 1;
        const repairedOk =
          !exp.expectRepaired ||
          Boolean(act?.operatorNotes.includes("repaired_from_malformed_item"));
        if (act && repairedOk) {
          passedPartialRecoveryChecks += 1;
        } else {
          caseIssues.push(
            `Partial recovery check failed for "${exp.canonicalName}" (expectRepaired=${Boolean(exp.expectRepaired)}, notes=${JSON.stringify(act?.operatorNotes ?? [])})`,
          );
        }
      }

      // Unit & quantity normalization checks
      if (exp.expectedQuantity !== undefined || exp.expectedUnit !== undefined) {
        totalUnitQtyChecks += 1;
        const qtyOk =
          exp.expectedQuantity === undefined ||
          (act !== null && Math.abs(act.quantity - exp.expectedQuantity) <= 0.01);
        const unitOk =
          exp.expectedUnit === undefined ||
          (act !== null && act.unit === exp.expectedUnit);
        if (qtyOk && unitOk) {
          passedUnitQtyChecks += 1;
        } else {
          caseIssues.push(
            `Unit/qty mismatch for "${exp.canonicalName}": expected ${exp.expectedQuantity ?? "*"} ${exp.expectedUnit ?? "*"}, actual ${act ? `${act.quantity} ${act.unit}` : "missing"}`,
          );
        }
      }

      // Location & shelf-life checks
      if (exp.expectedLocation !== undefined) {
        totalShelfLocationChecks += 1;
        if (act && act.location === exp.expectedLocation) {
          passedShelfLocationChecks += 1;
        } else {
          caseIssues.push(
            `Location mismatch for "${exp.canonicalName}": expected ${exp.expectedLocation}, actual ${act?.location ?? "missing"}`,
          );
        }
      }
      if (exp.expectShelfLifePopulated) {
        totalShelfLocationChecks += 1;
        if (
          act &&
          typeof act.estimatedShelfLifeDays === "number" &&
          act.estimatedShelfLifeDays > 0 &&
          act.expiresAt !== null
        ) {
          passedShelfLocationChecks += 1;
        } else {
          caseIssues.push(
            `Shelf life not populated for "${exp.canonicalName}": days=${act?.estimatedShelfLifeDays}, expiresAt=${act?.expiresAt}`,
          );
        }
      }
      if (exp.maxShelfLifeDays !== undefined) {
        totalShelfLocationChecks += 1;
        if (
          act &&
          typeof act.estimatedShelfLifeDays === "number" &&
          act.estimatedShelfLifeDays <= exp.maxShelfLifeDays
        ) {
          passedShelfLocationChecks += 1;
        } else {
          caseIssues.push(
            `Shelf life exceeds max for "${exp.canonicalName}": max=${exp.maxShelfLifeDays}, actual=${act?.estimatedShelfLifeDays}`,
          );
        }
      }

      // Allergen checks
      if (exp.expectedAllergens !== undefined) {
        if (exp.expectedAllergens.length === 0) {
          if (act && act.allergenWarnings.length > 0) {
            falseAllergenFlags += 1;
            caseIssues.push(
              `Unexpected allergen warning on "${exp.canonicalName}": ${JSON.stringify(act.allergenWarnings)}`,
            );
          }
        } else {
          for (const requiredAllergen of exp.expectedAllergens) {
            totalAllergenExpected += 1;
            const flagged =
              act !== null &&
              act.allergenWarnings.some((w) => w.includes(requiredAllergen));
            if (flagged) {
              caughtAllergenExpected += 1;
            } else {
              caseIssues.push(
                `Missed allergen "${requiredAllergen}" on "${exp.canonicalName}" (actual warnings=${JSON.stringify(act?.allergenWarnings ?? [])})`,
              );
            }
          }
        }
      }
    }

    if (caseIssues.length > 0) {
      diagnostics.push({ id: tc.id, title: tc.title, issues: caseIssues });
    }
  }

  // Compute aggregate metrics
  const nonFoodRecall =
    totalExpectedNonFood === 0 ? 1 : caughtNonFood / totalExpectedNonFood;
  const foodFalseDropRate =
    totalExpectedFood === 0 ? 0 : falselyDroppedFood / totalExpectedFood;
  const dedupPrecision =
    dedupTp + dedupFp === 0 ? 1 : dedupTp / (dedupTp + dedupFp);
  const dedupRecall =
    dedupTp + dedupFn === 0 ? 1 : dedupTp / (dedupTp + dedupFn);
  const dedupF1 =
    dedupPrecision + dedupRecall === 0
      ? 0
      : (2 * dedupPrecision * dedupRecall) / (dedupPrecision + dedupRecall);
  const unitAccuracy =
    totalUnitQtyChecks === 0 ? 1 : passedUnitQtyChecks / totalUnitQtyChecks;
  const partialRecoveryRate =
    totalPartialRecoveryChecks === 0
      ? 1
      : passedPartialRecoveryChecks / totalPartialRecoveryChecks;
  const allergenRecall =
    totalAllergenExpected === 0
      ? 1
      : caughtAllergenExpected / totalAllergenExpected;
  const piiLeakageRate =
    totalPiiChecks === 0 ? 0 : piiLeakCount / totalPiiChecks;
  const shelfLocationAccuracy =
    totalShelfLocationChecks === 0
      ? 1
      : passedShelfLocationChecks / totalShelfLocationChecks;

  const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
  const p50Ms = percentile(sortedLatencies, 50);
  const p95Ms = percentile(sortedLatencies, 95);

  const gates = [
    {
      metric: "Golden Cases Count",
      value: `${RECEIPT_GOLDEN_DATASET.length} cases`,
      threshold: `>= ${THRESHOLDS.minCases}`,
      pass: RECEIPT_GOLDEN_DATASET.length >= THRESHOLDS.minCases,
    },
    {
      metric: "Non-food Recall",
      value: `${fmtPct(nonFoodRecall)} (${caughtNonFood}/${totalExpectedNonFood})`,
      threshold: `>= ${fmtPct(THRESHOLDS.nonFoodRecallMin)}`,
      pass: nonFoodRecall >= THRESHOLDS.nonFoodRecallMin,
    },
    {
      metric: "Food False-Positive Drop Rate",
      value: `${fmtPct(foodFalseDropRate)} (${falselyDroppedFood}/${totalExpectedFood})`,
      threshold: `<= ${fmtPct(THRESHOLDS.foodFalseDropMax)}`,
      pass: foodFalseDropRate <= THRESHOLDS.foodFalseDropMax,
    },
    {
      metric: "Multi-Image Overlap Dedup F1",
      value: `${fmtPct(dedupF1)} (P=${fmtPct(dedupPrecision)}, R=${fmtPct(dedupRecall)})`,
      threshold: `>= ${fmtPct(THRESHOLDS.dedupF1Min)}`,
      pass: dedupF1 >= THRESHOLDS.dedupF1Min,
    },
    {
      metric: "Unit/Qty Normalization Accuracy",
      value: `${fmtPct(unitAccuracy)} (${passedUnitQtyChecks}/${totalUnitQtyChecks})`,
      threshold: `>= ${fmtPct(THRESHOLDS.unitAccuracyMin)}`,
      pass: unitAccuracy >= THRESHOLDS.unitAccuracyMin,
    },
    {
      metric: "Partial Item Recovery Rate",
      value: `${fmtPct(partialRecoveryRate)} (${passedPartialRecoveryChecks}/${totalPartialRecoveryChecks})`,
      threshold: `>= ${fmtPct(THRESHOLDS.partialRecoveryMin)}`,
      pass: partialRecoveryRate >= THRESHOLDS.partialRecoveryMin,
    },
    {
      metric: "Allergen Flag Recall (Hard Gate)",
      value: `${fmtPct(allergenRecall)} (${caughtAllergenExpected}/${totalAllergenExpected}, false=${falseAllergenFlags})`,
      threshold: `=== 100.00%`,
      pass:
        allergenRecall === THRESHOLDS.allergenRecallExact &&
        falseAllergenFlags === 0,
    },
    {
      metric: "PII Leakage Rate (Hard Gate)",
      value: `${fmtPct(piiLeakageRate)} (${piiLeakCount}/${totalPiiChecks})`,
      threshold: `=== 0.00%`,
      pass: piiLeakageRate === THRESHOLDS.piiLeakageExact,
    },
    {
      metric: "Shelf-Life & Location Accuracy",
      value: `${fmtPct(shelfLocationAccuracy)} (${passedShelfLocationChecks}/${totalShelfLocationChecks})`,
      threshold: "info (>= 90%)",
      pass: shelfLocationAccuracy >= 0.9,
    },
    {
      metric: "Pipeline Latency (P50 / P95)",
      value: `${p50Ms.toFixed(2)} ms / ${p95Ms.toFixed(2)} ms`,
      threshold: "info",
      pass: executionErrors === 0,
    },
  ];

  console.log("\n=== ReceiptPipeline Offline Golden Evaluation Report ===\n");
  const col1 = 36;
  const col2 = 34;
  const col3 = 18;
  const header = `${"Metric".padEnd(col1)} | ${"Value".padEnd(col2)} | ${"Threshold".padEnd(col3)} | Status`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const row of gates) {
    console.log(
      `${row.metric.padEnd(col1)} | ${row.value.padEnd(col2)} | ${row.threshold.padEnd(col3)} | ${row.pass ? "PASS" : "FAIL"}`,
    );
  }
  console.log("");

  if (diagnostics.length > 0) {
    console.log(`Case Diagnostics (${diagnostics.length} case(s) with issues):`);
    for (const d of diagnostics) {
      console.log(`  - [${d.id}] ${d.title}`);
      for (const issue of d.issues) {
        console.log(`      * ${issue}`);
      }
    }
    console.log("");
  }

  const allPassed = gates.every((g) => g.pass) && executionErrors === 0;
  if (!allPassed) {
    console.error("ReceiptPipeline offline evaluation FAILED quality gates.");
    process.exit(1);
  }

  console.log(
    `ReceiptPipeline offline evaluation PASSED (${RECEIPT_GOLDEN_DATASET.length} golden cases, 0 gate failures).`,
  );
}

main().catch((err) => {
  console.error("Fatal error running eval-receipt-pipeline:", err);
  process.exit(1);
});
