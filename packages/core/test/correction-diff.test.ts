import { describe, expect, it } from "vitest";
import type { IntakeDraftItem } from "@agent-meal/protocol";
import { computeDraftCorrectionDiff } from "../src/intake/correction-diff.js";

function makeDraftItem(
  overrides: Partial<IntakeDraftItem> = {},
): IntakeDraftItem {
  return {
    id: "ditem_1",
    rawText: "西红柿 500g",
    name: "西红柿",
    category: "vegetable",
    quantity: 500,
    unit: "g",
    location: "fridge",
    expiresAt: "2026-12-30T00:00:00.000Z",
    confidence: 0.92,
    selected: true,
    isFood: true,
    ...overrides,
  };
}

describe("computeDraftCorrectionDiff", () => {
  it("computes per-field edits, selection changes, added items, and editRate", () => {
    const orig: IntakeDraftItem[] = [
      makeDraftItem({ id: "ditem_1", name: "西红柿", quantity: 500 }),
      makeDraftItem({
        id: "ditem_2",
        name: "鸡蛋",
        quantity: 12,
        unit: "个",
        selected: true,
      }),
      makeDraftItem({
        id: "ditem_3",
        name: "购物袋",
        category: "non_food",
        quantity: 1,
        unit: "个",
        selected: false,
        isFood: false,
      }),
    ];

    const updated: IntakeDraftItem[] = [
      makeDraftItem({ id: "ditem_1", name: "番茄", quantity: 600 }),
      makeDraftItem({
        id: "ditem_2",
        name: "鸡蛋",
        quantity: 12,
        unit: "个",
        selected: false,
      }),
      makeDraftItem({
        id: "ditem_3",
        name: "购物袋",
        category: "non_food",
        quantity: 1,
        unit: "个",
        selected: true,
        isFood: false,
      }),
      makeDraftItem({ id: "ditem_4", name: "生姜", quantity: 100 }),
    ];

    const diff = computeDraftCorrectionDiff(orig, updated);
    expect(diff.totalItems).toBe(3);
    expect(diff.modifiedItems).toBe(3);
    expect(diff.editRate).toBe(1);
    expect(diff.unselectedCount).toBe(1);
    expect(diff.reselectedCount).toBe(1);
    expect(diff.addedItemCount).toBe(1);
    expect(diff.fieldEdits).toEqual({
      name: 1,
      category: 0,
      quantity: 1,
      unit: 0,
      location: 0,
      expiresAt: 0,
    });
  });
});
