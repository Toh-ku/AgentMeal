import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { HelpCircle } from "lucide-react";

interface InfoTipProps {
  text: string;
  align?: "left" | "center" | "right";
}

interface TooltipCoords {
  top: number;
  left: number;
  placement: "top" | "bottom";
}

/**
 * 轻量「?」悬浮提示组件（Portal 定位，不被 overflow-hidden 容器裁切）：
 * - 桌面端鼠标悬停或键盘聚焦即显示简洁说明；
 * - 触屏/移动端点击可展开或收起，避免页面堆叠大段说明文字。
 */
export function InfoTip({ text, align = "center" }: InfoTipProps) {
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const tooltipId = useId();
  const open = pinned || hovered;

  useLayoutEffect(() => {
    if (!open || !btnRef.current) {
      setCoords(null);
      return;
    }
    const updatePosition = () => {
      const btn = btnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const tipWidth = 240;
      const margin = 12;

      let left =
        align === "left"
          ? rect.left
          : align === "right"
            ? rect.right - tipWidth
            : rect.left + rect.width / 2 - tipWidth / 2;

      left = Math.max(
        margin,
        Math.min(left, window.innerWidth - tipWidth - margin),
      );

      const preferTop = rect.top > 96;
      setCoords({
        top: preferTop ? rect.top - 8 : rect.bottom + 8,
        left,
        placement: preferTop ? "top" : "bottom",
      });
    };

    updatePosition();
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, align]);

  useEffect(() => {
    if (!pinned) return;
    function onPointerDown(e: MouseEvent) {
      if (btnRef.current && !btnRef.current.contains(e.target as Node)) {
        setPinned(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setPinned(false);
        setHovered(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pinned]);

  return (
    <span className="inline-flex items-center align-middle">
      <button
        ref={btnRef}
        type="button"
        aria-label={text}
        aria-describedby={open ? tooltipId : undefined}
        aria-expanded={open}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        onClick={(e) => {
          e.stopPropagation();
          setPinned((v) => !v);
        }}
        className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink-2 focus-visible:ring-2 focus-visible:ring-ink/20 focus-visible:outline-none"
      >
        <HelpCircle
          className="h-3.5 w-3.5"
          strokeWidth={1.8}
          aria-hidden="true"
        />
      </button>

      {open && coords && typeof document !== "undefined"
        ? createPortal(
            <span
              id={tooltipId}
              role="tooltip"
              style={{
                position: "fixed",
                top: coords.top,
                left: coords.left,
                transform:
                  coords.placement === "top" ? "translateY(-100%)" : undefined,
              }}
              className="pointer-events-none z-50 w-60 rounded-xl border border-line/80 bg-elevated px-3 py-2 text-left text-xs leading-relaxed font-normal text-ink-2 shadow-pop animate-fade-in"
            >
              {text}
            </span>,
            document.body,
          )
        : null}
    </span>
  );
}
