import { useEffect, useRef, type RefObject } from "react";

export interface SectionNavItem {
  id: string;
  label: string;
}

interface MobileSectionNavProps {
  items: ReadonlyArray<SectionNavItem>;
  activeId?: string;
  onSelect?: (id: string) => void;
  /** 外层垂直滚动容器；传入后可精确计算吸顶偏移，避免被横向滚动打断 */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** 设为 true 时桌面与移动端均展示（用于单栏设置页吸顶分区快跳） */
  alwaysVisible?: boolean;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let curr = el?.parentElement ?? null;
  while (curr) {
    const style = window.getComputedStyle(curr);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      curr.scrollHeight > curr.clientHeight
    ) {
      return curr;
    }
    curr = curr.parentElement;
  }
  return null;
}

export function MobileSectionNav({
  items,
  activeId,
  onSelect,
  scrollContainerRef,
  alwaysVisible = false,
}: MobileSectionNavProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  // 仅横向滚动导航条自身，绝不调用 scrollIntoView() 以免取消外层容器的垂直平滑滚动
  useEffect(() => {
    const nav = navRef.current;
    const btn = activeRef.current;
    if (!nav || !btn) return;
    const targetLeft =
      btn.offsetLeft - nav.clientWidth / 2 + btn.clientWidth / 2;
    nav.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: "smooth",
    });
  }, [activeId]);

  function handleJump(id: string) {
    onSelect?.(id);
    const target = document.getElementById(id);
    if (!target) return;

    const container = scrollContainerRef?.current ?? findScrollParent(target);
    const navHeight = navRef.current?.getBoundingClientRect().height ?? 56;
    const extraGap = 16;

    if (container) {
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const nextTop =
        container.scrollTop +
        (targetRect.top - containerRect.top) -
        navHeight -
        extraGap;
      container.scrollTo({
        top: Math.max(0, nextTop),
        behavior: "smooth",
      });
    } else {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  return (
    <nav
      ref={navRef}
      aria-label="页面分区导航"
      className={`no-scrollbar sticky top-0 z-20 -mx-4 mb-6 flex items-center gap-1.5 overflow-x-auto bg-canvas/90 px-4 py-2.5 backdrop-blur-md ${
        alwaysVisible ? "md:-mx-8 md:px-8" : "md:hidden"
      }`}
    >
      {items.map((nav) => {
        const isActive = activeId === nav.id;
        return (
          <button
            key={nav.id}
            ref={isActive ? activeRef : undefined}
            type="button"
            aria-current={isActive ? "true" : undefined}
            data-active={isActive ? "true" : undefined}
            onClick={() => handleJump(nav.id)}
            className="pill h-9 px-3.5 md:h-8"
          >
            {nav.label}
          </button>
        );
      })}
    </nav>
  );
}
