import type {
  IntakeDraft,
  OperatorTrace,
  OperatorTraceStatus,
  ReceiptPipelineStage,
} from "@agent-meal/protocol";

export const REPAIRED_MALFORMED_ITEM_NOTE = "repaired_from_malformed_item";

export const PIPELINE_STAGE_LABELS: Record<ReceiptPipelineStage, string> = {
  pre_process: "前置",
  extract: "抽取",
  post_process: "后置",
};

export interface ReceiptPipelineOverview {
  cacheHit: boolean;
  nonFoodFilteredCount: number;
  mergedOverlapCount: number;
  repairedItemCount: number;
  droppedItemCount: number;
  totalDurationMs: number;
  operators: OperatorTrace[];
  hasAnyBadge: boolean;
}

export function isNonFoodFilterOperator(op: OperatorTrace): boolean {
  if (op.name === "NonFoodFilterOp") return true;
  if (op.stage !== "post_process") return false;
  const lower = op.name.toLowerCase();
  return (
    lower.includes("nonfood") ||
    lower.includes("non_food") ||
    lower.includes("non-food")
  );
}

export function formatPipelineDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return "0 ms";
  }
  if (durationMs < 1) {
    return "< 1 ms";
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)} ms`;
  }
  return `${(durationMs / 1000).toFixed(2)} s`;
}

export function getOperatorStatusClass(status: OperatorTraceStatus): string {
  switch (status) {
    case "ok":
      return "bg-ok-soft text-ok";
    case "degraded":
      return "bg-warn-soft text-warn";
    case "failed":
      return "bg-danger-soft text-danger-strong";
    case "skipped":
    default:
      return "bg-muted text-ink-3";
  }
}

export function deriveReceiptPipelineOverview(
  draft: Pick<IntakeDraft, "cacheHit" | "pipelineSummary" | "items">,
): ReceiptPipelineOverview | null {
  const summary = draft.pipelineSummary ?? null;
  const cacheHit = Boolean(draft.cacheHit || summary?.cacheHit);

  if (!summary && !cacheHit) {
    return null;
  }

  const operators = summary?.operators ?? [];

  let nonFoodFilteredCount = 0;
  let mergedOverlapCount = 0;
  for (const op of operators) {
    if (isNonFoodFilterOperator(op)) {
      nonFoodFilteredCount += op.filteredCount;
    }
    mergedOverlapCount += op.mergedCount;
  }

  let repairedItemCount = 0;
  for (const item of draft.items) {
    if (item.operatorNotes?.includes(REPAIRED_MALFORMED_ITEM_NOTE)) {
      repairedItemCount += 1;
    }
  }

  const droppedItemCount = Math.max(0, summary?.droppedItemCount ?? 0);
  const totalDurationMs = summary?.totalDurationMs ?? 0;
  const hasAnyBadge =
    cacheHit ||
    nonFoodFilteredCount > 0 ||
    mergedOverlapCount > 0 ||
    repairedItemCount > 0 ||
    droppedItemCount > 0;

  return {
    cacheHit,
    nonFoodFilteredCount,
    mergedOverlapCount,
    repairedItemCount,
    droppedItemCount,
    totalDurationMs,
    operators,
    hasAnyBadge,
  };
}
