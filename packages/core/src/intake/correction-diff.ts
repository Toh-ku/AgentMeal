import type {
  DraftCorrectionDiff,
  DraftCorrectionFieldCounts,
  IntakeDraftItem,
} from "@agent-meal/protocol";
import { normalizeNullableUtcIso } from "../date-utils.js";

const QUANTITY_EPSILON = 1e-6;

/**
 * Computes structured correction diff metrics between pipeline-predicted draft
 * items and user-confirmed draft items (ADR 0033).
 */
export function computeDraftCorrectionDiff(
  originalItems: readonly IntakeDraftItem[],
  updatedItems: readonly IntakeDraftItem[],
): DraftCorrectionDiff {
  const originalMap = new Map<string, IntakeDraftItem>();
  for (const item of originalItems) {
    originalMap.set(item.id, item);
  }

  const updatedMap = new Map<string, IntakeDraftItem>();
  let addedItemCount = 0;
  for (const item of updatedItems) {
    updatedMap.set(item.id, item);
    if (!originalMap.has(item.id)) {
      addedItemCount += 1;
    }
  }

  const fieldEdits: DraftCorrectionFieldCounts = {
    name: 0,
    category: 0,
    quantity: 0,
    unit: 0,
    location: 0,
    expiresAt: 0,
  };

  let modifiedItems = 0;
  let unselectedCount = 0;
  let reselectedCount = 0;

  for (const orig of originalItems) {
    const next = updatedMap.get(orig.id);
    if (!next) {
      if (orig.selected) {
        unselectedCount += 1;
        modifiedItems += 1;
      }
      continue;
    }

    const nameChanged = orig.name.trim() !== next.name.trim();
    const categoryChanged = orig.category.trim() !== next.category.trim();
    const quantityChanged =
      Math.abs(orig.quantity - next.quantity) > QUANTITY_EPSILON;
    const unitChanged = orig.unit.trim() !== next.unit.trim();
    const locationChanged = orig.location !== next.location;
    const expiresAtChanged =
      normalizeNullableUtcIso(orig.expiresAt) !==
      normalizeNullableUtcIso(next.expiresAt);
    const selectedChanged = orig.selected !== next.selected;

    if (nameChanged) fieldEdits.name += 1;
    if (categoryChanged) fieldEdits.category += 1;
    if (quantityChanged) fieldEdits.quantity += 1;
    if (unitChanged) fieldEdits.unit += 1;
    if (locationChanged) fieldEdits.location += 1;
    if (expiresAtChanged) fieldEdits.expiresAt += 1;

    if (orig.selected && !next.selected) {
      unselectedCount += 1;
    } else if (!orig.selected && next.selected) {
      reselectedCount += 1;
    }

    if (
      nameChanged ||
      categoryChanged ||
      quantityChanged ||
      unitChanged ||
      locationChanged ||
      expiresAtChanged ||
      selectedChanged
    ) {
      modifiedItems += 1;
    }
  }

  const totalItems = originalItems.length;
  const boundedModified = Math.min(modifiedItems, totalItems);
  const editRate =
    totalItems === 0
      ? 0
      : Math.min(1, Number((boundedModified / totalItems).toFixed(4)));

  return {
    totalItems,
    modifiedItems: boundedModified,
    editRate,
    unselectedCount,
    reselectedCount,
    addedItemCount,
    fieldEdits,
  };
}
