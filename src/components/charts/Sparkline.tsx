import { sparklinePaths } from "../../lib/chartUtils";
import { useChartTip } from "./chartShared";

interface Props {
  label: string;
  values: readonly number[];
  width?: number;
  height?: number;
  tooltip?: (value: number, index: number) => string;
}

export function Sparkline({ label, values, width = 128, height = 26, tooltip }: Props) {
  const { points, area } = sparklinePaths(values, width, height - 4);
  const tip = useChartTip();
  return (
    <>
      <svg width={width} height={height} role="img" aria-label={label} className="text-[var(--accent)]">
        <g transform="translate(0 2)">
          <path d={area} fill="currentColor" opacity=".12" />
          <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        </g>
        {tooltip && values.map((value, i) => {
          const step = width / Math.max(1, values.length - 1);
          return <rect key={i} x={(i - 0.5) * step} width={values.length === 1 ? width * 2 : step}
            height={height} fill="currentColor" fillOpacity={tip.hovered === String(i) ? 0.12 : 0}
            {...tip.events(String(i), tooltip(value, i))} />;
        })}
      </svg>
      {tip.tooltip}
    </>
  );
}
