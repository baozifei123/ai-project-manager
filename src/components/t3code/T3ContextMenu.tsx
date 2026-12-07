import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  divider?: boolean;
  hint?: string;
  onClick?: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  header?: string;
  items: ContextMenuItem[];
}

export function T3ContextMenu({
  menu,
  onClose,
}: {
  menu: ContextMenuState | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: menu?.x ?? 0,
    top: menu?.y ?? 0,
  });

  useLayoutEffect(() => {
    if (!menu) return;
    let left = menu.x;
    let top = menu.y;
    const el = ref.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (left + rect.width > vw - 10) {
        left = Math.max(8, vw - rect.width - 10);
      }
      if (top + rect.height > vh - 10) {
        top = Math.max(8, vh - rect.height - 10);
      }
    }
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onPointer = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onScroll = () => onClose();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointer);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointer);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return (
    <div
      ref={ref}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 min-w-[210px] max-w-[280px] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 shadow-2xl backdrop-blur-md"
    >
      {menu.header && (
        <div className="truncate border-b border-[var(--border-hairline)] px-3 py-1.5 text-[10px] font-semibold tracking-wide text-[var(--text-muted)]">
          {menu.header}
        </div>
      )}
      {menu.items.map((item) => {
        if (item.divider) {
          return (
            <div
              key={item.id}
              className="my-1 border-t border-[var(--border-hairline)]"
            />
          );
        }
        return (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onClick?.();
            }}
            className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-40 ${
              item.danger
                ? "text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                : "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              {item.icon && <span className="shrink-0 opacity-80">{item.icon}</span>}
              <span className="truncate">{item.label}</span>
            </span>
            {item.hint && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {item.hint}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
