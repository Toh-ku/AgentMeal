interface MobileSectionNavProps {
  items: ReadonlyArray<{ id: string; label: string }>;
}

export function MobileSectionNav({ items }: MobileSectionNavProps) {
  return (
    <div className="no-scrollbar sticky top-0 z-20 -mx-4 mb-5 flex items-center gap-1.5 overflow-x-auto border-y border-line bg-canvas/95 px-4 py-2 backdrop-blur-md md:hidden">
      {items.map((nav) => (
        <button
          key={nav.id}
          type="button"
          onClick={() =>
            document
              .getElementById(nav.id)
              ?.scrollIntoView({ behavior: "smooth", block: "start" })
          }
          className="h-8 shrink-0 cursor-pointer rounded-full border border-line bg-subtle px-3 text-xs font-medium text-ink-2 transition-colors active:bg-muted"
        >
          {nav.label}
        </button>
      ))}
    </div>
  );
}
