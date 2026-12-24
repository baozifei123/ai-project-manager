import { scatterLayout, trackColor, type ScatterValue } from "../../lib/chartUtils";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import { useChartTip } from "./chartShared";

export interface ScatterPoint extends ScatterValue {
  key: string;
  label: string;
  group: string;
}

interface Props<T extends ScatterPoint> {
  points: readonly T[];
  onSelect: (point: T) => void;
}

export function ScatterPlot<T extends ScatterPoint>({ points, onSelect }: Props<T>) {
  const tip = useChartTip();
  const { bubbles, crossX, crossY, medianX, medianY, max } = scatterLayout(points);
  const tracks = [...new Set(points.map(p => p.group))];
  const usesTokens = points.some(p => p.tokens > 0);
  const hasFallback = points.some(p => !p.tokens && p.sessions > 0);
  const unit = usesTokens ? "Token" : "会话";
  return (
    <div role="group" aria-label="投入与价值分布" className="text-[11px] text-[var(--text-muted)] tabular-nums">
      <div className="flex flex-wrap justify-between gap-1">
        <span>价值分 ↑ · 气泡大小代表提交数</span>
        <span>虚线为中位数 · 投入 {formatTokenCount(medianX)} / 价值 {medianY}</span>
      </div>
      <div className="mt-6 mr-5 mb-8 ml-8">
        <svg width="100%" height="236" className="overflow-visible">
          {[0, 25, 50, 75, 100].map(n => (
            <g key={n}>
              <line x2="100%" y1={n + "%"} y2={n + "%"} stroke="var(--border-hairline)" />
              <text x="-14" y={n + "%"} dy="4" textAnchor="end" fill="currentColor">{100 - n}</text>
            </g>
          ))}
          <g stroke="var(--text-muted)" strokeDasharray="4 5" opacity=".65">
            <line x1={crossX + "%"} x2={crossX + "%"} y2="100%" />
            <line y1={crossY + "%"} y2={crossY + "%"} x2="100%" />
          </g>
          <g fill="var(--text-muted)" opacity=".82">
            <text x="8" y="19">高产宝藏</text>
            <text x="100%" dx="-8" y="19" textAnchor="end">主力深耕</text>
            <text x="8" y="100%" dy="-10">轻度探索</text>
            <text x="100%" dx="-8" y="100%" dy="-10" textAnchor="end">高耗低产警戒</text>
            <text y="100%" dy="24">0</text>
            <text x="50%" y="100%" dy="24" textAnchor="middle">
              {unit} 投入（对数刻度{usesTokens && hasFallback ? "，无 Token 时用会话数" : ""}）→
            </text>
            <text x="100%" y="100%" dy="24" textAnchor="end">{formatTokenCount(max)}</text>
          </g>
          {bubbles.sort((a, b) => b.radius - a.radius).map(({ point: p, x, y, radius }) => {
            const active = p.key === tip.hovered;
            const summary = `${formatTokenCount(p.tokens)} Token · ${p.sessions} 会话 · ${p.commits} 提交`;
            const handlers = tip.events(p.key, <>
              <strong>{p.label}</strong>
              <div>{p.group} · 价值 {p.score}</div>
              <div className="text-[var(--text-secondary)]">{summary}</div>
            </>);
            const open = () => { handlers.onClick(); onSelect(p); };
            return (
              <circle key={p.key} {...handlers} role="button" tabIndex={0}
                aria-label={`${p.label}，${p.group}，价值 ${p.score}，${summary}，查看项目诊断`}
                cx={x + "%"} cy={y + "%"} r={radius}
                fill={trackColor(p.group)} fillOpacity={active ? 1 : 0.68}
                stroke={active ? "var(--text-primary)" : "var(--surface-panel)"}
                strokeWidth={active ? 2 : 1} className="cursor-pointer motion-safe:transition-[fill-opacity]"
                onClick={open}
                onKeyDown={e => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    open();
                  }
                }} />
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap justify-center gap-x-4 gap-y-1">
        {tracks.map(track => (
          <span key={track} className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full" style={{ background: trackColor(track) }} />
            {track}
          </span>
        ))}
      </div>
      {tip.tooltip}
    </div>
  );
}
