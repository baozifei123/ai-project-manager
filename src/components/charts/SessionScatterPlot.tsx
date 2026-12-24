import {
  ENGINE_COLORS,
  billingEngine,
  engineChartLabel,
  sessionScatterLayout,
  type BillingEngine,
  type SessionScatterValue,
} from "../../lib/chartUtils";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import { useChartTip } from "./chartShared";

export interface SessionScatterPoint extends SessionScatterValue {
  key: string;
  label: string;
  projectName: string;
  engine: string;
  bloatGrade: string;
}

interface Props<T extends SessionScatterPoint> {
  points: readonly T[];
  onSelect: (point: T) => void;
}

export function SessionScatterPlot<T extends SessionScatterPoint>({
  points,
  onSelect,
}: Props<T>) {
  const tip = useChartTip();
  if (points.length === 0) return null;

  const {
    bubbles,
    crossX,
    crossY,
    medianTurns,
    medianTokens,
    maxTurns,
    maxTokens,
  } = sessionScatterLayout(points);
  const engines = [
    ...new Set(points.map((p) => billingEngine(p.engine))),
  ] as BillingEngine[];

  return (
    <div
      data-testid="session-scatter-plot"
      role="group"
      aria-label="会话轮次与消耗分布"
      className="text-[11px] text-[var(--text-muted)] tabular-nums"
    >
      <div className="flex flex-wrap justify-between gap-1">
        <span>累计消耗 Token ↑ · 气泡大小代表膨胀分</span>
        <span>
          虚线为中位数 · {Math.round(medianTurns)} 轮 /{" "}
          {formatTokenCount(medianTokens)}
        </span>
      </div>
      <div className="mt-5 mr-5 mb-7 ml-12">
        <svg width="100%" height="216" className="overflow-visible">
          {/* Top-right alert zone highlight (high turns + high burn) */}
          <rect
            x={crossX + "%"}
            y="0"
            width={Math.max(0, 100 - crossX) + "%"}
            height={crossY + "%"}
            fill="rgba(244, 63, 94, 0.05)"
          />
          {[0, 50, 100].map((n) => (
            <line
              key={n}
              x2="100%"
              y1={n + "%"}
              y2={n + "%"}
              stroke="var(--border-hairline)"
            />
          ))}
          <text x="-10" y="4" textAnchor="end" fill="currentColor">
            {formatTokenCount(maxTokens)}
          </text>
          <text x="-10" y="50%" dy="4" textAnchor="end" fill="currentColor">
            {formatTokenCount(medianTokens)}
          </text>
          <text x="-10" y="100%" dy="4" textAnchor="end" fill="currentColor">
            0
          </text>
          <g stroke="var(--text-muted)" strokeDasharray="4 5" opacity=".65">
            <line x1={crossX + "%"} x2={crossX + "%"} y2="100%" />
            <line y1={crossY + "%"} y2={crossY + "%"} x2="100%" />
          </g>
          <g fill="var(--text-muted)" opacity=".82">
            <text x="8" y="16">
              短轮高耗（大上下文）
            </text>
            <text
              x="100%"
              dx="-8"
              y="16"
              textAnchor="end"
              className="fill-rose-500/80"
            >
              超长高耗雷区
            </text>
            <text x="8" y="100%" dy="-8">
              轻量对话
            </text>
            <text x="100%" dx="-8" y="100%" dy="-8" textAnchor="end">
              长轮低耗（缓存佳）
            </text>
            <text y="100%" dy="22">
              1 轮
            </text>
            <text x="50%" y="100%" dy="22" textAnchor="middle">
              对话轮次 / 步数（对数刻度）→
            </text>
            <text x="100%" y="100%" dy="22" textAnchor="end">
              {Math.round(maxTurns)} 轮
            </text>
          </g>
          {[...bubbles]
            .sort((a, b) => b.radius - a.radius)
            .map(({ point: p, x, y, radius }) => {
              const active = p.key === tip.hovered;
              const eng = billingEngine(p.engine);
              const color = ENGINE_COLORS[eng];
              const perTurn =
                p.turns > 0 ? Math.round(p.tokens / p.turns) : p.tokens;
              const handlers = tip.events(
                p.key,
                <>
                  <strong className="line-clamp-2">{p.label}</strong>
                  <div className="text-[var(--text-muted)]">
                    {engineChartLabel(eng)} · {p.projectName}
                  </div>
                  <div className="text-[var(--text-secondary)]">
                    {formatTokenCount(p.tokens)} · {p.turns} 轮（均{" "}
                    {formatTokenCount(perTurn)}/轮）· 膨胀 {p.bloatGrade}{" "}
                    {p.bloatScore}
                  </div>
                </>
              );
              const open = () => {
                handlers.onClick();
                onSelect(p);
              };
              return (
                <circle
                  key={p.key}
                  {...handlers}
                  role="button"
                  tabIndex={0}
                  aria-label={`${p.label}，${p.projectName}，${formatTokenCount(
                    p.tokens
                  )}，${p.turns} 轮`}
                  cx={x + "%"}
                  cy={y + "%"}
                  r={radius}
                  fill={color}
                  fillOpacity={active ? 1 : 0.7}
                  stroke={
                    active ? "var(--text-primary)" : "var(--surface-panel)"
                  }
                  strokeWidth={active ? 2 : 1}
                  className="cursor-pointer motion-safe:transition-[fill-opacity]"
                  onClick={open}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      open();
                    }
                  }}
                />
              );
            })}
        </svg>
      </div>
      <div className="flex flex-wrap justify-center gap-x-4 gap-y-1">
        {engines.map((eng) => (
          <span key={eng} className="inline-flex items-center gap-1.5">
            <span
              className="size-2 rounded-full"
              style={{ background: ENGINE_COLORS[eng] }}
            />
            {engineChartLabel(eng)}
          </span>
        ))}
      </div>
      {tip.tooltip}
    </div>
  );
}
