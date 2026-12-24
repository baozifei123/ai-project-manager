import { useSegments, type SegmentProps } from "./chartShared";

export function StackedBar<K extends string>(props: SegmentProps<K>) {
  const { items, legend, tooltip } = useSegments(props, true);
  return (
    <div role="group" aria-label={props.label} className="min-w-0">
      <svg width="100%" height="22" className="block">
        <rect y="6" width="100%" height="10" rx="5" fill="var(--surface-subtle)" />
        {items.map(s => (
          <g key={s.key} {...s.handlers}
            role={props.onSelect ? "button" : "img"}
            tabIndex={props.legend && props.onSelect ? -1 : 0}
            aria-pressed={props.onSelect ? props.activeKey === s.key : undefined}
            style={{ cursor: props.onSelect ? "pointer" : undefined }}
            onKeyDown={e => {
              if (props.onSelect && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                s.handlers.onClick();
              }
            }}>
            <rect x={s.offset + "%"} width={s.pct + "%"} height="22" fill="transparent" />
            <rect x={s.offset + "%"} width={s.pct + "%"} y="6" height="10" rx="2.5"
              fill={s.color} opacity={s.opacity} className="motion-safe:transition-opacity" />
          </g>
        ))}
      </svg>
      {!items.length && <span className="sr-only">暂无数据</span>}
      {props.legend && legend}
      {tooltip}
    </div>
  );
}
