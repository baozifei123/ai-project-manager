import { radarGuides, radarVertices } from "../../lib/chartUtils";
import { useChartTip } from "./chartShared";

interface Axis {
  label: string;
  score: number;
  hint?: string;
}

function polygon(vertices: { x: number; y: number }[]) {
  return vertices.map(v => `${v.x},${v.y}`).join(" ");
}

export function RadarChart({ axes }: { axes: readonly Axis[] }) {
  const tip = useChartTip();
  const guides = radarGuides(axes.length, 74);
  const labels = radarVertices(axes.map(() => 100), 98);
  const vertices = radarVertices(axes.map(a => a.score), 74);
  return (
    <div role="group" aria-label="项目能力评分">
      <svg viewBox="-160 -112 320 210" className="mx-auto w-full max-w-[320px]">
        <g fill="none" stroke="var(--border-hairline)">
          {guides.map((ring, i) => <polygon key={i} points={polygon(ring)} />)}
          {guides.at(-1)?.map(({ x, y }, i) => <line key={i} x2={x} y2={y} />)}
        </g>
        <polygon points={polygon(vertices)} fill="var(--accent)" fillOpacity=".13"
          stroke="var(--accent)" strokeWidth="1.75" strokeLinejoin="round" />
        {vertices.map(({ x, y, score }, i) => {
          const { label, hint } = axes[i];
          const summary = `${label} ${score} / 100${hint ? " · " + hint : ""}`;
          return (
            <g key={label} role="img" tabIndex={0} aria-label={summary} {...tip.events(label, summary)}>
              <circle cx={x} cy={y} r={tip.hovered === label ? 5 : 3.5}
                fill="var(--accent)" stroke="var(--surface-panel)" strokeWidth="1.5" />
              <text x={labels[i].x} y={labels[i].y} dy="4" fontSize="12"
                textAnchor="middle" fill="var(--text-secondary)">
                {label} <tspan fontWeight="600" fill="var(--text-primary)">{score}</tspan>
              </text>
            </g>
          );
        })}
      </svg>
      {tip.tooltip}
    </div>
  );
}
