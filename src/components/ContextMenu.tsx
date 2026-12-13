import { Check, ChevronRight } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export type ContextMenuTone = "default" | "accent" | "indigo" | "warning" | "danger";

export type ContextMenuEntry =
  | { type: "separator" }
  | { type: "header"; label: string; badge?: string }
  | {
      type: "item";
      id?: string;
      label: string;
      icon?: ReactNode;
      shortcut?: string;
      badge?: string;
      tone?: ContextMenuTone;
      disabled?: boolean;
      checked?: boolean;
      onSelect: () => void;
    }
  | {
      type: "submenu";
      id?: string;
      label: string;
      icon?: ReactNode;
      badge?: string;
      tone?: ContextMenuTone;
      disabled?: boolean;
      items: ContextMenuEntry[];
    };

export interface ContextMenuState<T = unknown> {
  x: number;
  y: number;
  data: T;
}

export function useContextMenu<T = unknown>() {
  const [state, setState] = useState<ContextMenuState<T> | null>(null);

  const open = useCallback((e: ReactMouseEvent, data: T) => {
    e.preventDefault();
    e.stopPropagation();
    setState({ x: e.clientX, y: e.clientY, data });
  }, []);

  const close = useCallback(() => {
    setState(null);
  }, []);

  return { state, open, close };
}

function toneClass(tone: ContextMenuTone | undefined, active: boolean): string {
  switch (tone) {
    case "accent":
      return active
        ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
        : "text-sky-700 hover:bg-sky-500/12 dark:text-sky-300";
    case "indigo":
      return active
        ? "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300"
        : "text-indigo-700 hover:bg-indigo-500/12 dark:text-indigo-300";
    case "warning":
      return active
        ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
        : "text-amber-700 hover:bg-amber-500/12 dark:text-amber-300";
    case "danger":
      return active
        ? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
        : "text-rose-600 hover:bg-rose-500/12 dark:text-rose-400";
    default:
      return active
        ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]"
        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]";
  }
}

function isFocusableEntry(entry: ContextMenuEntry): boolean {
  return (entry.type === "item" || entry.type === "submenu") && !entry.disabled;
}

function SubMenuPanel({
  anchorRect,
  items,
  onCloseAll,
  onCloseSelf,
}: {
  anchorRect: DOMRect;
  items: ContextMenuEntry[];
  onCloseAll: () => void;
  onCloseSelf: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: anchorRect.right + 4,
    top: anchorRect.top - 4,
  });
  const [focusedIndex, setFocusedIndex] = useState<number>(() =>
    items.findIndex(isFocusableEntry)
  );

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = anchorRect.right + 4;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, anchorRect.left - rect.width - 4);
    }
    let top = anchorRect.top - 4;
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - rect.height - pad);
    }
    setPos({ left, top });
  }, [anchorRect, items]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const focusable = items
        .map((it, idx) => (isFocusableEntry(it) ? idx : -1))
        .filter((idx) => idx >= 0);
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        onCloseSelf();
        return;
      }
      if (focusable.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        const curPos = focusable.indexOf(focusedIndex);
        setFocusedIndex(focusable[(curPos + 1) % focusable.length]);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const curPos = focusable.indexOf(focusedIndex);
        setFocusedIndex(
          focusable[(curPos <= 0 ? focusable.length : curPos) - 1]
        );
      } else if (e.key === "Enter") {
        const entry = items[focusedIndex];
        if (entry && entry.type === "item" && !entry.disabled) {
          e.preventDefault();
          e.stopPropagation();
          onCloseAll();
          entry.onSelect();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [items, focusedIndex, onCloseAll, onCloseSelf]);

  return (
    <div
      ref={ref}
      role="menu"
      data-testid="context-submenu"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[101] min-w-[184px] max-w-[260px] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1 text-xs shadow-2xl backdrop-blur-md"
    >
      {items.map((entry, idx) => {
        if (entry.type === "separator") {
          return (
            <div
              key={`sep-${idx}`}
              className="my-1 border-t border-[var(--border-hairline)]"
            />
          );
        }
        if (entry.type === "header") {
          return (
            <div
              key={`hdr-${idx}`}
              className="flex items-center justify-between px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]"
            >
              <span className="truncate">{entry.label}</span>
              {entry.badge && (
                <span className="ml-2 font-mono text-[10px] opacity-80">
                  {entry.badge}
                </span>
              )}
            </div>
          );
        }
        if (entry.type === "submenu") return null;
        const active = idx === focusedIndex;
        return (
          <button
            key={entry.id ?? `${entry.label}-${idx}`}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            onMouseEnter={() => setFocusedIndex(idx)}
            onClick={() => {
              if (entry.disabled) return;
              onCloseAll();
              entry.onSelect();
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-40 ${toneClass(
              entry.tone,
              active
            )}`}
          >
            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
              {entry.checked ? <Check className="h-3.5 w-3.5" /> : entry.icon}
            </span>
            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            {entry.badge && (
              <span className="shrink-0 rounded bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                {entry.badge}
              </span>
            )}
            {entry.shortcut && (
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {entry.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: ContextMenuEntry[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [openSubIndex, setOpenSubIndex] = useState<number | null>(null);
  const [subAnchorRect, setSubAnchorRect] = useState<DOMRect | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const subCloseTimerRef = useRef<number | null>(null);

  // Prune redundant leading/trailing/consecutive separators
  const cleanItems = useMemo(() => {
    const out: ContextMenuEntry[] = [];
    for (const entry of items) {
      if (entry.type === "separator") {
        if (out.length === 0 || out[out.length - 1].type === "separator") continue;
      }
      out.push(entry);
    }
    while (out.length > 0 && out[out.length - 1].type === "separator") {
      out.pop();
    }
    return out;
  }, [items]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [x, y, cleanItems]);

  const openSubmenuAt = useCallback((idx: number) => {
    if (subCloseTimerRef.current !== null) {
      window.clearTimeout(subCloseTimerRef.current);
      subCloseTimerRef.current = null;
    }
    const btn = itemRefs.current.get(idx);
    if (btn) {
      setSubAnchorRect(btn.getBoundingClientRect());
      setOpenSubIndex(idx);
    }
  }, []);

  const scheduleCloseSubmenu = useCallback(() => {
    if (subCloseTimerRef.current !== null) {
      window.clearTimeout(subCloseTimerRef.current);
    }
    subCloseTimerRef.current = window.setTimeout(() => {
      setOpenSubIndex(null);
      setSubAnchorRect(null);
    }, 140);
  }, []);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      onClose();
    };
    const onResizeOrScroll = () => onClose();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (openSubIndex !== null) return; // SubMenuPanel handles keys while open
      const focusable = cleanItems
        .map((it, idx) => (isFocusableEntry(it) ? idx : -1))
        .filter((idx) => idx >= 0);
      if (focusable.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const curPos = focusable.indexOf(focusedIndex);
        setFocusedIndex(focusable[(curPos + 1) % focusable.length]);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const curPos = focusable.indexOf(focusedIndex);
        setFocusedIndex(
          focusable[(curPos <= 0 ? focusable.length : curPos) - 1]
        );
      } else if (e.key === "ArrowRight") {
        const entry = cleanItems[focusedIndex];
        if (entry && entry.type === "submenu" && !entry.disabled) {
          e.preventDefault();
          openSubmenuAt(focusedIndex);
        }
      } else if (e.key === "Enter") {
        const entry = cleanItems[focusedIndex];
        if (!entry || entry.type === "separator" || entry.type === "header") return;
        e.preventDefault();
        if (entry.type === "submenu") {
          openSubmenuAt(focusedIndex);
        } else if (!entry.disabled) {
          onClose();
          entry.onSelect();
        }
      }
    };

    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("blur", onResizeOrScroll);
    window.addEventListener("keydown", onKey);
    return () => {
      if (subCloseTimerRef.current !== null) {
        window.clearTimeout(subCloseTimerRef.current);
      }
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("blur", onResizeOrScroll);
      window.removeEventListener("keydown", onKey);
    };
  }, [cleanItems, focusedIndex, openSubIndex, onClose, openSubmenuAt]);

  if (cleanItems.length === 0) return null;

  const activeSubEntry =
    openSubIndex !== null ? cleanItems[openSubIndex] : null;

  return createPortal(
    <>
      <div
        ref={menuRef}
        role="menu"
        data-testid="unified-context-menu"
        style={{ left: pos.left, top: pos.top }}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
        className="fixed z-[100] min-w-[208px] max-w-[280px] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1 text-xs shadow-2xl backdrop-blur-md"
      >
        {cleanItems.map((entry, idx) => {
          if (entry.type === "separator") {
            return (
              <div
                key={`sep-${idx}`}
                className="my-1 border-t border-[var(--border-hairline)]"
              />
            );
          }
          if (entry.type === "header") {
            return (
              <div
                key={`hdr-${idx}`}
                className="flex items-center justify-between gap-2 px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]"
              >
                <span className="truncate">{entry.label}</span>
                {entry.badge && (
                  <span className="shrink-0 font-mono text-[10px] opacity-80">
                    {entry.badge}
                  </span>
                )}
              </div>
            );
          }
          if (entry.type === "submenu") {
            const active = idx === focusedIndex || idx === openSubIndex;
            return (
              <button
                key={entry.id ?? `sub-${entry.label}-${idx}`}
                ref={(el) => {
                  if (el) itemRefs.current.set(idx, el);
                  else itemRefs.current.delete(idx);
                }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openSubIndex === idx}
                disabled={entry.disabled}
                onMouseEnter={() => {
                  setFocusedIndex(idx);
                  if (!entry.disabled) openSubmenuAt(idx);
                }}
                onMouseLeave={scheduleCloseSubmenu}
                onClick={() => {
                  if (!entry.disabled) openSubmenuAt(idx);
                }}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-40 ${toneClass(
                  entry.tone,
                  active
                )}`}
              >
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  {entry.icon}
                </span>
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                {entry.badge && (
                  <span className="shrink-0 rounded bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {entry.badge}
                  </span>
                )}
                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-60" />
              </button>
            );
          }
          const active = idx === focusedIndex;
          return (
            <button
              key={entry.id ?? `${entry.label}-${idx}`}
              type="button"
              role="menuitem"
              disabled={entry.disabled}
              onMouseEnter={() => {
                setFocusedIndex(idx);
                if (openSubIndex !== null) scheduleCloseSubmenu();
              }}
              onClick={() => {
                if (entry.disabled) return;
                onClose();
                entry.onSelect();
              }}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-40 ${toneClass(
                entry.tone,
                active
              )}`}
            >
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                {entry.checked ? <Check className="h-3.5 w-3.5" /> : entry.icon}
              </span>
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {entry.badge && (
                <span className="shrink-0 rounded bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {entry.badge}
                </span>
              )}
              {entry.shortcut && (
                <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                  {entry.shortcut}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {activeSubEntry &&
        activeSubEntry.type === "submenu" &&
        subAnchorRect && (
          <div
            onMouseEnter={() => {
              if (subCloseTimerRef.current !== null) {
                window.clearTimeout(subCloseTimerRef.current);
                subCloseTimerRef.current = null;
              }
            }}
            onMouseLeave={scheduleCloseSubmenu}
          >
            <SubMenuPanel
              anchorRect={subAnchorRect}
              items={activeSubEntry.items}
              onCloseAll={onClose}
              onCloseSelf={() => {
                setOpenSubIndex(null);
                setSubAnchorRect(null);
              }}
            />
          </div>
        )}
    </>,
    document.body
  );
}
