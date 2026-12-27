import { useEffect, useRef, useState } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import {
  useThemePreference,
  type ThemePreference,
} from "../lib/theme";

const OPTIONS: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  icon: typeof Sun;
}> = [
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon },
];

interface ThemeToggleProps {
  /** 紧凑图标按钮（点击弹出选择浮层），适合顶栏或侧栏底栏 */
  variant?: "popover" | "segmented";
  align?: "left" | "right";
  direction?: "up" | "down";
}

export function ThemeToggle({
  variant = "popover",
  align = "right",
  direction = "up",
}: ThemeToggleProps) {
  const [pref, setPref] = useThemePreference();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (variant === "segmented") {
    return (
      <div
        role="group"
        aria-label="外观主题"
        className="segmented"
      >
        {OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const active = pref === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              onClick={() => setPref(opt.value)}
              className="segmented-item"
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.8} />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    );
  }

  const current = OPTIONS.find((o) => o.value === pref) ?? OPTIONS[0]!;
  const CurrentIcon = current.icon;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label={`切换主题（当前：${current.label}）`}
        aria-expanded={open}
        aria-haspopup="menu"
        title={`外观：${current.label}`}
        onClick={() => setOpen((v) => !v)}
        className="icon-btn h-8 w-8"
      >
        <CurrentIcon className="h-4 w-4" strokeWidth={1.75} />
      </button>

      {open ? (
        <div
          role="menu"
          aria-label="选择外观主题"
          className={`popover absolute w-36 ${
            direction === "up" ? "bottom-full mb-1.5" : "top-full mt-1.5"
          } ${align === "right" ? "right-0" : "left-0"}`}
        >
          {OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const active = pref === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                onClick={() => {
                  setPref(opt.value);
                  setOpen(false);
                }}
                className="menu-item justify-between"
              >
                <span className="flex items-center gap-2">
                  <Icon className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.75} />
                  <span>{opt.label}</span>
                </span>
                {active ? (
                  <Check className="h-3.5 w-3.5 text-accent" strokeWidth={2} />
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
