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
  tone: "warm" | "neutral" | "rose" | "emerald";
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
      tone: "warm",
      onRemove: () => onPatch({ mealSlot: "unspecified" }),
    });
  }

  if (workingContext.servings !== null) {
    chips.push({
      key: `servings-${workingContext.servings}`,
      label: `${workingContext.servings} 人份`,
      tone: "warm",
      onRemove: () => onPatch({ servings: null }),
    });
  }

  if (workingContext.maxPrepMinutes !== null) {
    chips.push({
      key: `prep-${workingContext.maxPrepMinutes}`,
      label: `≤ ${workingContext.maxPrepMinutes} 分钟`,
      tone: "warm",
      onRemove: () => onPatch({ maxPrepMinutes: null }),
    });
  }

  for (const item of workingContext.prioritizeIngredients) {
    chips.push({
      key: `prio-${item}`,
      label: `优先：${item}`,
      tone: "emerald",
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
      tone: "neutral",
      onRemove: () => onPatch({ removeCravings: [item] }),
    });
  }

  for (const item of workingContext.exclusions) {
    chips.push({
      key: `excl-${item}`,
      label: `排除：${item}`,
      tone: "rose",
      onRemove: () => onPatch({ removeExclusions: [item] }),
    });
  }

  for (const cand of workingContext.candidates) {
    if (cand.status === "rejected") {
      chips.push({
        key: `cand-rej-${cand.id}`,
        label: `已否决：${cand.title}`,
        tone: "rose",
      });
    } else if (cand.status === "selected") {
      chips.push({
        key: `cand-sel-${cand.id}`,
        label: `已选定：${cand.title}`,
        tone: "emerald",
      });
    }
  }

  if (chips.length === 0) {
    return (
      <div className="flex items-center gap-2 border-b border-stone-200/80 bg-stone-50/70 px-4 py-2 text-xs text-stone-500">
        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-stone-400" />
        <span>当前尚无当餐约束，直接说出人数、耗时或想吃的方向即可自动记录。</span>
      </div>
    );
  }

  const toneStyles: Record<ChipItem["tone"], string> = {
    warm: "border-amber-200 bg-amber-50 text-amber-900",
    neutral: "border-stone-200 bg-white text-stone-700",
    rose: "border-rose-200 bg-rose-50 text-rose-800",
    emerald: "border-emerald-200 bg-emerald-50 text-emerald-800",
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-stone-200/80 bg-stone-50/90 px-4 py-2">
      <span className="mr-1 inline-flex items-center gap-1 text-xs font-medium text-stone-500">
        <SlidersHorizontal className="h-3.5 w-3.5" />
        当餐约束
      </span>
      {chips.map((chip) => (
        <span
          key={chip.key}
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${toneStyles[chip.tone]}`}
        >
          <span>{chip.label}</span>
          {chip.onRemove ? (
            <button
              type="button"
              disabled={busy}
              onClick={chip.onRemove}
              aria-label={`移除约束 ${chip.label}`}
              className="rounded-full p-0.5 transition hover:bg-black/10 disabled:opacity-40"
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
        className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-stone-500 transition hover:bg-stone-200/70 hover:text-stone-800 disabled:opacity-40"
      >
        <Trash2 className="h-3 w-3" />
        清空
      </button>
    </div>
  );
}
