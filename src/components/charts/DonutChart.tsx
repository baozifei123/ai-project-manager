import { donutArc } from "../../lib/chartUtils";
import { useSegments, type SegmentProps } from "./chartShared";

interface DonutProps<K extends string> extends SegmentProps<K> {
  center?: string;
  sublabel?: string;
  size?: number;
}

export function DonutChart<K extends string>(props: DonutProps<K>) {
  const { items, total, legend, tooltip } = useSegments(props, false);
  const { size = 136, label, onSelect } = props;
  const center = props.center ?? props.formatValue?.(total) ?? total.toLocaleString();
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
      <svg width={size} height={size} viewBox="-52 -52 104 104" className="shrink-0">
        <circle r="42" fill="none" stroke="var(--surface-subtle)" strokeWidth="11" />
        {items.map(s => (
          <path key={s.key} d={donutArc(s.offset, s.pct)} {...s.handlers}
            fill="none" stroke={s.color} strokeWidth={s.highlighted ? 14 : 11} opacity={s.opacity}
            className="motion-safe:transition-[opacity,stroke-width]"
            style={{ cursor: onSelect ? "pointer" : undefined }}
            role={onSelect ? "button" : "img"}
            aria-pressed={onSelect ? s.key === props.activeKey : undefined}
            tabIndex={props.legend === false ? 0 : -1}
            onKeyDown={e => {
              if (onSelect && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                s.handlers.onClick();
              }
            }} />
        ))}
        <text textAnchor="middle" y="-1" fontSize={Math.min(15, 100 / center.length)}
          fill="var(--text-primary)" fontWeight="600" className="tabular-nums">{total ? center : "—"}</text>
        <text textAnchor="middle" y="13" fontSize="9" fill="var(--text-muted)">
          {total ? props.sublabel ?? label : "暂无数据"}
        </text>
      </svg>
      {props.legend !== false && total > 0 && legend}
      {tooltip}
    </div>
  );
}
