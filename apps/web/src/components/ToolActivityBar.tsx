import { useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
} from "lucide-react";
import {
  getToolLabel,
  getToolLiveLabel,
  summarizeToolTraces,
} from "../lib/format";

export interface ToolActivityTrace {
  toolCallId: string;
  toolName: string;
  status: "running" | "done" | "error";
}

export interface ToolActivityBarProps {
  traces: ToolActivityTrace[];
}

export function ToolActivityBar({ traces }: ToolActivityBarProps) {
  const [expanded, setExpanded] = useState(false);

  if (traces.length === 0) {
    return null;
  }

  const runningTrace = [...traces]
    .reverse()
    .find((t) => t.status === "running");
  const hasError = traces.some((t) => t.status === "error");
  const isRunning = Boolean(runningTrace);

  const summaryText = isRunning
    ? getToolLiveLabel(runningTrace!.toolName)
    : summarizeToolTraces(traces.map((t) => t.toolName));

  return (
    <div className="mb-2.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line/80 bg-subtle px-2.5 py-1 text-xs font-medium text-ink-2 transition-colors hover:border-line-strong hover:bg-muted hover:text-ink"
      >
        {isRunning ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" />
        ) : hasError ? (
          <AlertTriangle className="h-3 w-3 shrink-0 text-danger" />
        ) : (
          <Check className="h-3 w-3 shrink-0 text-accent" />
        )}
        <span>{summaryText}</span>
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-ink-3" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-ink-3" />
        )}
      </button>

      {expanded ? (
        <div className="mt-2 ml-2 border-l border-line-strong pl-3 animate-fade-in">
          <ul className="space-y-1.5 py-0.5 text-xs text-ink-2">
            {traces.map((trace) => (
              <li key={trace.toolCallId} className="flex items-center gap-2">
                {trace.status === "running" ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-warn" />
                ) : trace.status === "error" ? (
                  <AlertTriangle className="h-3 w-3 shrink-0 text-danger" />
                ) : (
                  <Check className="h-3 w-3 shrink-0 text-accent" />
                )}
                <span>{getToolLabel(trace.toolName)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
