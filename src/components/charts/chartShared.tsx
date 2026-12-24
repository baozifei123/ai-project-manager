import { useState, type FocusEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { normalizeSegments, type ChartDatum } from "../../lib/chartUtils";

export function useChartTip() {
  const [tip, setTip] = useState<{ key: string; x: number; y: number; body: ReactNode } | null>(null);
  const hide = () => setTip(null);
  function events(key: string, body: ReactNode) {
    return {
      onPointerEnter: (e: PointerEvent) => setTip({ key, body, x: e.clientX, y: e.clientY }),
      onPointerLeave: hide,
      onPointerCancel: hide,
      onFocus: (e: FocusEvent) => {
        const rect = e.currentTarget.getBoundingClientRect();
        setTip({ key, body, x: rect.left + rect.width / 2, y: rect.top });
      },
      onBlur: hide,
      onClick: hide,
    };
  }
  const tooltip = tip && createPortal(
    <div role="tooltip"
      className="pointer-events-none fixed z-[9999] max-w-56 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-2 text-xs leading-5 break-words text-[var(--text-primary)] tabular-nums shadow-lg motion-safe:transition-[left,top] motion-safe:duration-100"
      style={{
        left: Math.max(8, Math.min(tip.x - 24, window.innerWidth - 232)),
        top: tip.y < 128 ? tip.y + 16 : tip.y - 12,
        transform: tip.y < 128 ? undefined : "translateY(-100%)",
      }}
    >{tip.body}</div>, document.body
  );
  return { events, tooltip, hovered: tip?.key };
}

export interface SegmentProps<K extends string> {
  label: string;
  data: readonly ChartDatum<K>[];
  activeKey?: string | null;
  onSelect?: (key: K) => void;
  legend?: boolean;
  formatValue?: (n: number) => string;
}

function percent(n: number) {
  return n < 0.1 ? "<0.1%" : n > 99.9 && n < 100 ? ">99.9%" : `${+n.toFixed(1)}%`;
}

export function useSegments<K extends string>(props: SegmentProps<K>, inline: boolean) {
  const { data, onSelect, activeKey, formatValue = (n) => n.toLocaleString() } = props;
  const tip = useChartTip();
  const { total, segments } = normalizeSegments(data);
  const selected = segments.find(s => s.key === activeKey);
  const items = segments.map(s => {
    const summary = `${s.label} · ${s.value.toLocaleString()} · ${percent(s.pct)}`;
    const events = tip.events(s.key, summary);
    const highlighted = (tip.hovered ?? selected?.key) === s.key;
    return {
      ...s, highlighted,
      opacity: (!tip.hovered && !selected) || highlighted ? 1 : 0.4,
      handlers: {
        ...events,
        "aria-label": summary,
        onClick: () => {
          events.onClick();
          onSelect?.(s.key);
        },
      },
    };
  });
  const legend = (
    <div className={inline ? "flex flex-wrap gap-x-3 gap-y-1" : "grid max-h-36 min-w-36 flex-1 gap-x-4 overflow-y-auto [grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr))]"}>
      {items.map(s => {
        const Element = onSelect ? "button" : "span";
        return (
          <Element key={s.key} {...s.handlers}
            type={onSelect ? "button" : undefined}
            aria-pressed={onSelect ? s.key === activeKey : undefined}
            className={`flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] tabular-nums transition-colors ${onSelect ? "cursor-pointer" : ""} ${s.highlighted ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]" : "text-[var(--text-secondary)]"}`}>
            <span className="size-2 shrink-0 rounded-full" style={{ background: s.color }} />
            <span className="truncate">{s.label}</span>
            {!inline && <span className="ml-auto font-medium">{formatValue(s.value)}</span>}
            <span className="shrink-0 text-right text-[var(--text-muted)]" style={{ minWidth: inline ? undefined : "3rem" }}>{percent(s.pct)}</span>
          </Element>
        );
      })}
    </div>
  );
  return { items, total, legend, tooltip: tip.tooltip };
}
