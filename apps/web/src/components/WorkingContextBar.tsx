import { SlidersHorizontal, Trash2, X } from "lucide-react";
import type {
  PatchWorkingContextInput,
  WorkingContext,
} from "@agent-meal/protocol";
import { MEAL_SLOT_LABELS } from "../lib/format";

interface WorkingContextBarProps {
  workingContext: WorkingContext | null;
  busy: boolean;
  onPatch: (patch: PatchWorkingContextInput) => void;
}

interface ChipItem {
  key: string;
  label: string;
  tone: "default" | "accent" | "danger" | "muted";
  onRemove?: () => void;
}

export function WorkingContextBar({
  workingContext,
  busy,
  onPatch,
}: WorkingContextBarProps) {
  if (!workingContext) return null;

  const chips: ChipItem[] = [];

  if (workingContext.mealSlot !== "unspecified") {
    chips.push({
      key: `slot-${workingContext.mealSlot}`,
      label: MEAL_SLOT_LABELS[workingContext.mealSlot],
      tone: "default",
      onRemove: () => onPatch({ mealSlot: "unspecified" }),
    });
  }

  if (workingContext.servings !== null) {
    chips.push({
      key: `servings-${workingContext.servings}`,
      label: `${workingContext.servings} 人份`,
      tone: "default",
      onRemove: () => onPatch({ servings: null }),
    });
  }

  if (workingContext.maxPrepMinutes !== null) {
    chips.push({
      key: `prep-${workingContext.maxPrepMinutes}`,
      label: `≤ ${workingContext.maxPrepMinutes} 分钟`,
      tone: "default",
      onRemove: () => onPatch({ maxPrepMinutes: null }),
    });
  }

  for (const item of workingContext.prioritizeIngredients) {
    chips.push({
      key: `prio-${item}`,
      label: `优先：${item}`,
      tone: "accent",
      onRemove: () =>
        onPatch({
          prioritizeIngredients: workingContext.prioritizeIngredients.filter(
            (v) => v !== item,
          ),
        }),
    });
  }

  for (const item of workingContext.cravings) {
    chips.push({
      key: `craving-${item}`,
      label: `想吃：${item}`,
      tone: "muted",
      onRemove: () => onPatch({ removeCravings: [item] }),
    });
  }

  for (const item of workingContext.exclusions) {
    chips.push({
      key: `excl-${item}`,
      label: `排除：${item}`,
      tone: "danger",
      onRemove: () => onPatch({ removeExclusions: [item] }),
    });
  }

  for (const cand of workingContext.candidates) {
    if (cand.status === "rejected") {
      chips.push({
        key: `cand-rej-${cand.id}`,
        label: `已否决：${cand.title}`,
        tone: "danger",
      });
    } else if (cand.status === "selected") {
      chips.push({
        key: `cand-sel-${cand.id}`,
        label: `已选定：${cand.title}`,
        tone: "accent",
      });
    }
  }

  if (chips.length === 0) {
    return (
      <div className="flex items-center gap-2 border-b border-line bg-subtle px-4 py-2 text-xs text-ink-3 md:px-6">
        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
        <span className="truncate">
          当前尚无当餐约束，直接说出人数、耗时或想吃的方向即可自动记录。
        </span>
      </div>
    );
  }

  const toneStyles: Record<ChipItem["tone"], string> = {
    default: "border-line bg-canvas text-ink",
    muted: "border-line bg-muted text-ink-2",
    danger: "border-danger-strong/20 bg-danger-soft text-danger-strong",
    accent: "border-accent/25 bg-accent-soft text-accent",
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-subtle px-4 py-2 md:px-6">
      <span className="mr-1 inline-flex items-center gap-1 text-xs font-medium text-ink-3">
        <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.75} />
        当餐约束
      </span>
      {chips.map((chip) => (
        <span
          key={chip.key}
          className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-xs font-medium ${toneStyles[chip.tone]}`}
        >
          <span>{chip.label}</span>
          {chip.onRemove ? (
            <button
              type="button"
              disabled={busy}
              onClick={chip.onRemove}
              aria-label={`移除约束 ${chip.label}`}
              className="-mr-1 inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-black/10 disabled:opacity-40"
            >
              <X className="h-3 w-3" />
            </button>
          ) : null}
        </span>
      ))}
      <button
        type="button"
        disabled={busy}
        onClick={() => onPatch({ clearAll: true })}
        className="btn btn-ghost btn-sm ml-auto"
      >
        <Trash2 className="h-3 w-3" />
        清空
      </button>
    </div>
  );
}
