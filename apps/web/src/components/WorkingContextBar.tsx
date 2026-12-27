import { SlidersHorizontal, X } from "lucide-react";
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
    return null;
  }

  const toneStyles: Record<ChipItem["tone"], string> = {
    default: "bg-surface text-ink",
    muted: "bg-subtle text-ink-2",
    danger: "bg-danger-soft text-danger-strong",
    accent: "bg-accent-soft text-accent",
  };

  return (
    <div className="shrink-0 px-3 pt-1 pb-1.5 md:px-6">
      <div className="mx-auto flex max-w-[48rem] items-center gap-2">
        <div className="no-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto">
          <span className="hidden shrink-0 items-center gap-1 pr-0.5 text-[11.5px] font-medium text-ink-3 md:inline-flex">
            <SlidersHorizontal className="h-3 w-3" strokeWidth={1.8} />
            当餐
          </span>
          {chips.map((chip) => (
            <span
              key={chip.key}
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs font-medium whitespace-nowrap transition-colors md:h-6 ${toneStyles[chip.tone]}`}
            >
              <span>{chip.label}</span>
              {chip.onRemove ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={chip.onRemove}
                  aria-label={`移除约束 ${chip.label}`}
                  className="-mr-1 inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-ink/10 disabled:opacity-40"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : null}
            </span>
          ))}
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => onPatch({ clearAll: true })}
          className="shrink-0 cursor-pointer rounded-full px-2 py-1 text-xs font-medium text-ink-3 transition-colors hover:bg-surface hover:text-ink disabled:opacity-40"
        >
          清空
        </button>
      </div>
    </div>
  );
}
