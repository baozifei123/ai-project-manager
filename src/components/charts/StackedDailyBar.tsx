import {
  ENGINE_COLORS,
  engineChartLabel,
  type BillingEngine,
  type DailyEngineBarPoint,
} from "../../lib/chartUtils";
import { formatCostUsd, formatTokenCount } from "../../lib/tokenHeatmap";
import { useChartTip } from "./chartShared";

interface StackedDailyBarProps {
  points: readonly DailyEngineBarPoint[];
  engines: readonly BillingEngine[];
  maxValue: number;
  metric: "tokens" | "cost";
  pinnedBucket?: string | null;
  onSelectBucket?: (bucket: string) => void;
}

function formatAxisTick(value: number, metric: "tokens" | "cost"): string {
  if (value <= 0) return metric === "cost" ? "$0" : "0";
  if (metric === "cost") {
    return value >= 100
      ? `$${Math.round(value)}`
      : value >= 10
      ? `$${value.toFixed(0)}`
      : `$${value.toFixed(1)}`;
  }
  return formatTokenCount(value);
}

function shortDateLabel(bucket: string): string {
  // "YYYY-MM-DD" -> "MM/DD"
  if (bucket.length >= 10) {
    return `${Number(bucket.slice(5, 7))}/${Number(bucket.slice(8, 10))}`;
  }
  return bucket;
}

export function StackedDailyBar({
  points,
  engines,
  maxValue,
  metric,
  pinnedBucket,
  onSelectBucket,
}: StackedDailyBarProps) {
  const tip = useChartTip();
  const n = points.length;
  if (n === 0) {
    return (
      <div className="flex h-40 items-center justify-center text-xs text-[var(--text-muted)]">
        所选范围内无趋势数据
      </div>
    );
  }

  const labelStep = Math.max(1, Math.ceil(n / 7));
  const chartH = 148;
  const vbW = Math.max(320, n * 16);
  const slotW = vbW / n;
  const barW = Math.max(4, Math.min(20, slotW * 0.68));

  return (
    <div
      data-testid="stacked-daily-bar"
      className="space-y-2 text-[11px] text-[var(--text-muted)] tabular-nums"
    >
      <div className="flex items-start gap-2">
        <div
          className="flex shrink-0 flex-col justify-between text-right font-mono text-[10px]"
          style={{ height: chartH, minWidth: "3.2rem" }}
        >
          <span>{formatAxisTick(maxValue, metric)}</span>
          <span>{formatAxisTick(maxValue / 2, metric)}</span>
          <span>0</span>
        </div>

        <div className="min-w-0 flex-1 overflow-x-auto">
          <svg
            viewBox={`0 0 ${vbW} ${chartH + 22}`}
            className="h-[170px] w-full overflow-visible"
            preserveAspectRatio="none"
          >
            {[0, 0.5, 1].map((frac) => (
              <line
                key={frac}
                x1={0}
                x2={vbW}
                y1={frac * chartH}
                y2={frac * chartH}
                stroke="var(--border-hairline)"
                strokeDasharray={frac === 1 ? undefined : "3 4"}
              />
            ))}

            {points.map((pt, idx) => {
              const xCenter = idx * slotW + slotW / 2;
              const xLeft = xCenter - barW / 2;
              const isPinned = pinnedBucket === pt.bucket;
              const isHovered = tip.hovered === pt.bucket;
              const dimmed =
                (tip.hovered != null && !isHovered) ||
                (pinnedBucket != null && !isPinned && tip.hovered == null);

              let yCursor = chartH;
              const rects = pt.segments.map((seg) => {
                const segH = Math.max(
                  seg.value > 0 ? 1.5 : 0,
                  (seg.value / maxValue) * chartH
                );
                yCursor -= segH;
                return { seg, y: Math.max(0, yCursor), h: segH };
              });

              const tipBody = (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-3 font-semibold text-[var(--text-primary)]">
                    <span>{pt.bucket}</span>
                    <span>
                      {metric === "cost"
                        ? formatCostUsd(pt.totalCostUsd, pt.costEstimated)
                        : formatTokenCount(pt.totalTokens)}
                    </span>
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    {formatTokenCount(pt.totalTokens)} Token ·{" "}
                    {formatCostUsd(pt.totalCostUsd, pt.costEstimated)} ·{" "}
                    {pt.messages} 次
                  </div>
                  {pt.segments.length > 0 && (
                    <div className="space-y-0.5 border-t border-[var(--border-hairline)] pt-1">
                      {[...pt.segments]
                        .sort((a, b) => b.value - a.value)
                        .map((seg) => (
                          <div
                            key={seg.engine}
                            className="flex items-center justify-between gap-3 text-[10.5px]"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span
                                className="size-1.5 rounded-full"
                                style={{ background: seg.color }}
                              />
                              {seg.label}
                            </span>
                            <span className="font-mono">
                              {metric === "cost"
                                ? formatCostUsd(seg.costUsd, seg.costEstimated)
                                : formatTokenCount(seg.tokens)}
                            </span>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              );

              const handlers = tip.events(pt.bucket, tipBody);
              return (
                <g
                  key={pt.bucket}
                  {...handlers}
                  role="button"
                  tabIndex={0}
                  aria-label={`${pt.bucket} ${
                    metric === "cost"
                      ? formatCostUsd(pt.totalCostUsd, pt.costEstimated)
                      : formatTokenCount(pt.totalTokens)
                  }`}
                  onClick={() => {
                    handlers.onClick();
                    onSelectBucket?.(pt.bucket);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectBucket?.(pt.bucket);
                    }
                  }}
                  className="cursor-pointer"
                  opacity={dimmed ? 0.45 : 1}
                >
                  {/* Full-height hit target for effortless hover/click */}
                  <rect
                    x={idx * slotW}
                    y={0}
                    width={slotW}
                    height={chartH}
                    fill={
                      isPinned
                        ? "var(--accent-soft)"
                        : isHovered
                        ? "var(--surface-subtle)"
                        : "transparent"
                    }
                    opacity={isPinned || isHovered ? 0.55 : 1}
                  />
                  {rects.map(({ seg, y, h }) => (
                    <rect
                      key={seg.engine}
                      x={xLeft}
                      y={y}
                      width={barW}
                      height={h}
                      rx={1.5}
                      fill={seg.color}
                    />
                  ))}
                  {isPinned && (
                    <rect
                      x={xLeft - 1}
                      y={0}
                      width={barW + 2}
                      height={chartH}
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth={1.5}
                      rx={2}
                    />
                  )}
                  {(idx % labelStep === 0 || idx === n - 1) && (
                    <text
                      x={xCenter}
                      y={chartH + 15}
                      textAnchor="middle"
                      fill="currentColor"
                      fontSize="10"
                    >
                      {shortDateLabel(pt.bucket)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      </div>

      {engines.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-3">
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
          <span>点击柱子可单日下钻</span>
        </div>
      )}
      {tip.tooltip}
    </div>
  );
}
