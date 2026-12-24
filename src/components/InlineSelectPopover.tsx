import { Check, ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface InlineSelectOption<T extends string> {
  value: T;
  label: string;
  dotClass?: string;
  description?: string;
}

export interface InlineSelectPopoverProps<T extends string> {
  value: T;
  options: InlineSelectOption<T>[];
  onChange: (next: T) => void;
  ariaLabel: string;
  title?: string;
  testId?: string;
  triggerClassName: string;
  showChevron?: boolean;
  align?: "left" | "center" | "right";
  menuWidth?: number;
  maxHeight?: number;
}

export function InlineSelectPopover<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  title,
  testId,
  triggerClassName,
  showChevron = false,
  align = "center",
  menuWidth = 118,
  maxHeight = 288,
}: InlineSelectPopoverProps<T>) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const current = options.find((o) => o.value === value) ?? options[0];

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const estH = Math.min(maxHeight, options.length * 32 + 12);
    const spaceBelow = window.innerHeight - rect.bottom;
    const top =
      spaceBelow < estH + 8 && rect.top > estH + 8
        ? Math.max(8, rect.top - estH - 4)
        : Math.min(window.innerHeight - estH - 8, rect.bottom + 4);

    let left = rect.left;
    if (align === "center") {
      left = rect.left + rect.width / 2 - menuWidth / 2;
    } else if (align === "right") {
      left = rect.right - menuWidth;
    }
    left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, left));
    setPos({ top, left });
  }, [open, align, menuWidth, maxHeight, options.length]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) {
        return;
      }
      setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={triggerClassName}
      >
        {current?.dotClass && (
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${current.dotClass}`}
          />
        )}
        <span className="truncate">{current?.label ?? value}</span>
        {showChevron && (
          <ChevronDown className="h-3 w-3 shrink-0 opacity-50 transition group-hover/select:opacity-90" />
        )}
      </button>

      {open &&
        pos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            style={{
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              width: `${menuWidth}px`,
              maxHeight: `${maxHeight}px`,
            }}
            className="pm-popover fixed z-50 overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-strong)] bg-[var(--surface-elevated)] p-1 text-xs shadow-xl"
          >
            {options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    if (opt.value !== value) {
                      onChange(opt.value);
                    }
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    active
                      ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent)]"
                      : "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {opt.dotClass && (
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${opt.dotClass}`}
                      />
                    )}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  {active && <Check className="h-3 w-3 shrink-0" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
