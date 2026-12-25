import { describe, expect, it } from "vitest";
import type { IntakeDraft, OperatorTrace } from "@agent-meal/protocol";
import {
  deriveReceiptPipelineOverview,
  formatPipelineDurationMs,
  getOperatorStatusClass,
  isNonFoodFilterOperator,
  REPAIRED_MALFORMED_ITEM_NOTE,
} from "../src/lib/receipt-pipeline-ui.js";

function makeOperator(overrides: Partial<OperatorTrace> = {}): OperatorTrace {
  return {
    name: "TestOp",
    stage: "post_process",
    version: "1.0.0",
    durationMs: 2.4,
    inputCount: 3,
    outputCount: 3,
    filteredCount: 0,
    mergedCount: 0,
    modifiedCount: 0,
    status: "ok",
    ...overrides,
  };
}

function makeDraft(
  overrides: Partial<Pick<IntakeDraft, "cacheHit" | "pipelineSummary" | "items">> = {},
): Pick<IntakeDraft, "cacheHit" | "pipelineSummary" | "items"> {
  return {
    cacheHit: false,
    pipelineSummary: null,
    items: [
      {
        id: "item_1",
        rawText: "鲜土鸡蛋 12枚",
        name: "鸡蛋",
        category: "egg",
        quantity: 12,
        unit: "个",
        location: "fridge",
        expiresAt: null,
        confidence: 0.95,
        selected: true,
        isFood: true,
      },
    ],
    ...overrides,
  };
}

describe("receipt-pipeline-ui helpers", () => {
  it("returns null when neither pipelineSummary nor cacheHit is present", () => {
    expect(deriveReceiptPipelineOverview(makeDraft())).toBeNull();
  });

  it("derives cacheHit, non-food filtered, merged overlap, repaired, and dropped counts", () => {
    const overview = deriveReceiptPipelineOverview(
      makeDraft({
        cacheHit: true,
        pipelineSummary: {
          pipelineVersion: "0.6.0",
          totalDurationMs: 142.8,
          cacheHit: true,
          reusedFromDraftId: "draft_prev",
          inputImageCount: 3,
          dedupedImageCount: 2,
          droppedItemCount: 1,
          operators: [
            makeOperator({
              name: "BatchSelfDedupOp",
              stage: "pre_process",
              filteredCount: 1,
              inputCount: 3,
              outputCount: 2,
            }),
            makeOperator({
              name: "NonFoodFilterOp",
              stage: "post_process",
              filteredCount: 2,
              inputCount: 5,
              outputCount: 5,
            }),
            makeOperator({
              name: "CrossImageOverlapDedupOp",
              stage: "post_process",
              mergedCount: 1,
              inputCount: 5,
              outputCount: 4,
            }),
          ],
        },
        items: [
          {
            id: "item_1",
            rawText: "鲜土鸡蛋",
            name: "鸡蛋",
            category: "egg",
            quantity: 1,
            unit: "份",
            location: "fridge",
            expiresAt: null,
            confidence: 0.4,
            selected: true,
            isFood: true,
            operatorNotes: [REPAIRED_MALFORMED_ITEM_NOTE],
          },
          {
            id: "item_2",
            rawText: "花生酱",
            name: "花生酱",
            category: "condiment",
            quantity: 1,
            unit: "瓶",
            location: "pantry",
            expiresAt: null,
            confidence: 0.9,
            selected: true,
            isFood: true,
            allergenWarnings: ["花生"],
          },
        ],
      }),
    );

    expect(overview).not.toBeNull();
    expect(overview!.cacheHit).toBe(true);
    expect(overview!.nonFoodFilteredCount).toBe(2);
    expect(overview!.mergedOverlapCount).toBe(1);
    expect(overview!.repairedItemCount).toBe(1);
    expect(overview!.droppedItemCount).toBe(1);
    expect(overview!.totalDurationMs).toBe(142.8);
    expect(overview!.operators).toHaveLength(3);
    expect(overview!.hasAnyBadge).toBe(true);
  });

  it("sets hasAnyBadge to false when pipelineSummary has only zero-count operators and no cache hit", () => {
    const overview = deriveReceiptPipelineOverview(
      makeDraft({
        pipelineSummary: {
          pipelineVersion: "0.6.0",
          totalDurationMs: 18,
          cacheHit: false,
          reusedFromDraftId: null,
          inputImageCount: 1,
          dedupedImageCount: 1,
          droppedItemCount: 0,
          operators: [makeOperator({ name: "ReceiptPiiScrubOp" })],
        },
      }),
    );

    expect(overview).not.toBeNull();
    expect(overview!.hasAnyBadge).toBe(false);
    expect(overview!.nonFoodFilteredCount).toBe(0);
    expect(overview!.mergedOverlapCount).toBe(0);
    expect(overview!.repairedItemCount).toBe(0);
    expect(overview!.droppedItemCount).toBe(0);
  });

  it("identifies non-food filter operators without counting pre-process image dedup", () => {
    expect(
      isNonFoodFilterOperator(
        makeOperator({ name: "NonFoodFilterOp", stage: "post_process" }),
      ),
    ).toBe(true);
    expect(
      isNonFoodFilterOperator(
        makeOperator({ name: "custom_non_food_guard", stage: "post_process" }),
      ),
    ).toBe(true);
    expect(
      isNonFoodFilterOperator(
        makeOperator({ name: "BatchSelfDedupOp", stage: "pre_process" }),
      ),
    ).toBe(false);
  });

  it("formats pipeline durations cleanly", () => {
    expect(formatPipelineDurationMs(0)).toBe("0 ms");
    expect(formatPipelineDurationMs(0.4)).toBe("< 1 ms");
    expect(formatPipelineDurationMs(42.6)).toBe("43 ms");
    expect(formatPipelineDurationMs(1250)).toBe("1.25 s");
  });

  it("maps operator statuses to restrained status classes", () => {
    expect(getOperatorStatusClass("ok")).toContain("text-ok");
    expect(getOperatorStatusClass("degraded")).toContain("text-warn");
    expect(getOperatorStatusClass("failed")).toContain("text-danger-strong");
    expect(getOperatorStatusClass("skipped")).toContain("text-ink-3");
  });
});
