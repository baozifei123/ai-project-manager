import { useMemo, useState } from "react";
import type {
  DailyTrendPoint,
  FocusRhythmSummary,
} from "../../lib/reportInsights";
import { formatTokenCount } from "../../lib/tokenHeatmap";

export type TrendMetric = "compare" | "output" | "tokens";

interface TrendChartProps {
  points: DailyTrendPoint[];
  rhythm?: FocusRhythmSummary | null;
  pinnedDate: string | null;
  loading?: boolean;
  onSelectDate: (date: string) => void;
}

function niceCeil(maxVal: number, kind: "output" | "tokens"): number {
  if (maxVal <= 0) return kind === "tokens" ? 1_000_000 : 4;
  if (kind === "output") {
    if (maxVal <= 4) return 4;
    const step = Math.pow(10, Math.floor(Math.log10(maxVal)));
    const norm = maxVal / step;
    if (norm <= 1.5) return Math.ceil(1.5 * step);
    if (norm <= 2) return 2 * step;
    if (norm <= 3) return 3 * step;
    if (norm <= 5) return 5 * step;
    return 10 * step;
  }
  const exp = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const norm = maxVal / exp;
  if (norm <= 1.2) return 1.2 * exp;
  if (norm <= 2) return 2 * exp;
  if (norm <= 3) return 3 * exp;
  if (norm <= 5) return 5 * exp;
  return 10 * exp;
}

function formatYAxisTick(val: number, kind: "output" | "tokens"): string {
  if (val <= 0) return "0";
  if (kind === "tokens") return formatTokenCount(val);
  return String(Math.round(val));
}

export function TrendChart({
  points,
  rhythm = null,
  pinnedDate,
  loading = false,
  onSelectDate,
}: TrendChartProps) {
  const [metric, setMetric] = useState<TrendMetric>("compare");
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const maxCommits = useMemo(() => {
    const raw = points.reduce((m, p) => Math.max(m, p.commits), 0);
    return niceCeil(raw, "output");
  }, [points]);

  const maxTokens = useMemo(() => {
    const raw = points.reduce((m, p) => Math.max(m, p.tokens), 0);
    return niceCeil(raw, "tokens");
  }, [points]);

  const hasCommits = useMemo(
    () => points.some((p) => p.commits > 0 || p.sessions > 0),
    [points]
  );
  const hasTokens = useMemo(() => points.some((p) => p.tokens > 0), [points]);

  const hasAnyData =
    metric === "output"
      ? hasCommits
      : metric === "tokens"
      ? hasTokens
      : hasCommits || hasTokens;

  // Responsive viewBox coordinates
  const vbWidth = 880;
  const vbHeight = 204;
  const padLeft = 48;
  const padRight = metric === "compare" ? 54 : 14;
  const padTop = 14;
  const padBottom = 28;
  const plotW = vbWidth - padLeft - padRight;
  const plotH = vbHeight - padTop - padBottom;

  const yTicks = [0, 0.5, 1];
  const n = points.length;
  const slotW = n > 0 ? plotW / n : plotW;
  const barW =
    n <= 1
      ? Math.min(48, plotW * 0.14)
      : Math.max(4, Math.min(28, slotW * 0.56));

  const xTickStep = useMemo(() => {
    if (n <= 8) return 1;
    if (n <= 16) return 2;
    if (n <= 35) return 5;
    return Math.ceil(n / 7);
  }, [n]);

  const tokenLinePoints = useMemo(() => {
    if (metric !== "compare" || !hasTokens || n === 0) return "";
    return points
      .map((p, idx) => {
        const cx = padLeft + (idx + 0.5) * slotW;
        const y = padTop + plotH - (p.tokens / maxTokens) * plotH;
        return `${cx.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }, [metric, hasTokens, n, points, padLeft, slotW, padTop, plotH, maxTokens]);

  const hoveredPoint =
    hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < points.length
      ? points[hoveredIdx]
      : null;

  const tooltipLeftPct =
    hoveredIdx !== null && n > 0
      ? Math.min(
          80,
          Math.max(20, ((padLeft + (hoveredIdx + 0.5) * slotW) / vbWidth) * 100)
        )
      : 50;

  const hasRhythmStrip =
    rhythm &&
    (rhythm.top3SharePct !== null ||
      rhythm.avgParallelProjects > 0 ||
      rhythm.newChangesCount > 0 ||
      rhythm.completedChangesCount > 0);

  return (
    <section
      data-testid="overview-trend-chart"
      className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h2 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
            按日趋势
          </h2>
          <span className="text-xs text-[var(--text-muted)]">
            {metric === "compare"
              ? "提交柱状 × Token 折线对照 · 点击柱子下钻单日"
              : metric === "output"
              ? "每日提交与协作活动 · 点击柱子下钻单日"
              : "每日 Token 消耗 · 点击柱子下钻单日"}
          </span>
        </div>

        <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
          <button
            type="button"
            data-testid="trend-metric-compare"
            onClick={() => setMetric("compare")}
            className={`rounded-md px-2.5 py-1 font-medium transition ${
              metric === "compare"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            投入产出对照
          </button>
          <button
            type="button"
            data-testid="trend-metric-output"
            onClick={() => setMetric("output")}
            className={`rounded-md px-2.5 py-1 font-medium transition ${
              metric === "output"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            代码产出
          </button>
          <button
            type="button"
            data-testid="trend-metric-tokens"
            onClick={() => setMetric("tokens")}
            className={`rounded-md px-2.5 py-1 font-medium transition ${
              metric === "tokens"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            AI 消耗
          </button>
        </div>
      </div>

      {loading && points.length === 0 ? (
        <div className="h-[204px] animate-pulse rounded-lg bg-[var(--surface-subtle)]/70" />
      ) : points.length === 0 || !hasAnyData ? (
        <div className="flex h-[180px] items-center justify-center rounded-lg border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
          当前时间范围内暂无
          {metric === "output"
            ? "代码提交或会话"
            : metric === "tokens"
            ? " Token 消耗"
            : "产出或算力"}
          记录
        </div>
      ) : (
        <div
          className="relative select-none"
          onMouseLeave={() => setHoveredIdx(null)}
        >
          <svg
            viewBox={`0 0 ${vbWidth} ${vbHeight}`}
            className="h-[204px] w-full overflow-visible"
            role="img"
            aria-label={
              metric === "compare"
                ? "按日代码产出与 Token 消耗对照图"
                : metric === "output"
                ? "按日代码产出趋势图"
                : "按日 Token 消耗趋势图"
            }
          >
            {/* Horizontal grid lines + Left Y axis (+ Right Y axis in compare mode) */}
            {yTicks.map((ratio) => {
              const y = padTop + plotH * (1 - ratio);
              const leftKind = metric === "tokens" ? "tokens" : "output";
              const leftMax = leftKind === "tokens" ? maxTokens : maxCommits;
              return (
                <g key={ratio}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={vbWidth - padRight}
                    y2={y}
                    stroke="var(--border-hairline)"
                    strokeDasharray={ratio === 0 ? undefined : "3 3"}
                    strokeWidth={1}
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--text-muted)"
                    fontSize={10.5}
                    className="tabular-nums"
                  >
                    {formatYAxisTick(leftMax * ratio, leftKind)}
                  </text>
                  {metric === "compare" && hasTokens && (
                    <text
                      x={vbWidth - padRight + 8}
                      y={y + 3.5}
                      textAnchor="start"
                      fill="var(--text-muted)"
                      fontSize={10}
                      className="tabular-nums"
                    >
                      {formatYAxisTick(maxTokens * ratio, "tokens")}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Bars */}
            {points.map((p, idx) => {
              const cx = padLeft + (idx + 0.5) * slotW;
              const isTokensOnly = metric === "tokens";
              const val = isTokensOnly ? p.tokens : p.commits;
              const axisMax = isTokensOnly ? maxTokens : maxCommits;
              const hasSessionOnly =
                !isTokensOnly && p.commits === 0 && p.sessions > 0;
              const barHeight =
                val > 0
                  ? Math.max(4, (val / axisMax) * plotH)
                  : hasSessionOnly
                  ? 5
                  : 0;
              const y = padTop + plotH - barHeight;
              const isHovered = hoveredIdx === idx;
              const isPinned = pinnedDate === p.date;
              const showXLabel =
                idx === 0 || idx === n - 1 || idx % xTickStep === 0;

              return (
                <g
                  key={p.date}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onClick={() => onSelectDate(p.date)}
                >
                  {(isHovered || isPinned) && (
                    <rect
                      x={padLeft + idx * slotW}
                      y={padTop}
                      width={slotW}
                      height={plotH}
                      rx={4}
                      fill={
                        isPinned
                          ? "var(--accent-soft)"
                          : "var(--surface-subtle)"
                      }
                      opacity={isPinned ? 0.9 : 0.65}
                    />
                  )}

                  <rect
                    x={padLeft + idx * slotW}
                    y={padTop}
                    width={slotW}
                    height={plotH + padBottom}
                    fill="transparent"
                  />

                  {barHeight > 0 && (
                    <rect
                      x={cx - barW / 2}
                      y={y}
                      width={barW}
                      height={barHeight}
                      rx={Math.min(4, barW / 2)}
                      fill={
                        hasSessionOnly
                          ? "var(--border-strong)"
                          : isTokensOnly
                          ? "var(--heat-3)"
                          : "var(--accent)"
                      }
                      opacity={
                        hoveredIdx === null || isHovered || isPinned
                          ? metric === "compare"
                            ? 0.82
                            : 0.92
                          : 0.48
                      }
                    />
                  )}

                  {showXLabel && (
                    <text
                      x={cx}
                      y={vbHeight - 8}
                      textAnchor="middle"
                      fill={
                        isPinned || isHovered
                          ? "var(--text-primary)"
                          : "var(--text-muted)"
                      }
                      fontWeight={isPinned ? 600 : 400}
                      fontSize={10.5}
                      className="tabular-nums"
                    >
                      {p.shortLabel}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Token overlay line in compare mode */}
            {metric === "compare" && hasTokens && n > 1 && (
              <polyline
                fill="none"
                stroke="#f59e0b"
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
                points={tokenLinePoints}
                className="pointer-events-none"
                opacity={0.9}
              />
            )}

            {metric === "compare" &&
              hasTokens &&
              points.map((p, idx) => {
                if (p.tokens <= 0) return null;
                const cx = padLeft + (idx + 0.5) * slotW;
                const cy = padTop + plotH - (p.tokens / maxTokens) * plotH;
                const isHovered = hoveredIdx === idx;
                const isZeroCommitBurn = p.commits === 0 && p.tokens >= 200_000;
                return (
                  <circle
                    key={`dot-${p.date}`}
                    cx={cx}
                    cy={cy}
                    r={isHovered ? 4.5 : isZeroCommitBurn ? 3.5 : 2.5}
                    fill={isZeroCommitBurn ? "#f43f5e" : "#f59e0b"}
                    stroke="var(--surface-panel)"
                    strokeWidth={1.5}
                    className="pointer-events-none"
                  />
                );
              })}
          </svg>

          {/* Hover Tooltip */}
          {hoveredPoint && (
            <div
              style={{ left: `${tooltipLeftPct}%` }}
              className="pointer-events-none absolute top-1 z-20 -translate-x-1/2 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-3 py-2 text-xs shadow-lg"
            >
              <div className="mb-1 flex items-center justify-between gap-4">
                <span className="font-mono font-semibold text-[var(--text-primary)]">
                  {hoveredPoint.date}
                </span>
                <span className="text-[10.5px] text-[var(--text-muted)]">
                  {hoveredPoint.activeProjects.length} 个项目
                </span>
              </div>
              <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                <span>{hoveredPoint.commits} 提交</span>
                {(hoveredPoint.linesAdded > 0 ||
                  hoveredPoint.linesDeleted > 0) && (
                  <span>
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{hoveredPoint.linesAdded.toLocaleString()}
                    </span>
                    <span className="mx-0.5 text-[var(--text-muted)]">/</span>
                    <span className="text-rose-500">
                      -{hoveredPoint.linesDeleted.toLocaleString()}
                    </span>
                  </span>
                )}
                <span>{hoveredPoint.sessions} 会话</span>
                {hoveredPoint.tokens > 0 && (
                  <span className="font-medium text-amber-600 dark:text-amber-400">
                    {formatTokenCount(hoveredPoint.tokens)}
                  </span>
                )}
              </div>
              {hoveredPoint.commits === 0 && hoveredPoint.tokens >= 200_000 && (
                <div className="mt-1 text-[10.5px] text-rose-500">
                  当日仅 AI 对话未产生代码提交
                </div>
              )}
              {hoveredPoint.activeProjects.length > 0 && (
                <div className="mt-1 max-w-[260px] truncate text-[10.5px] text-[var(--text-muted)]">
                  {hoveredPoint.activeProjects.slice(0, 3).join("、")}
                  {hoveredPoint.activeProjects.length > 3
                    ? ` 等 ${hoveredPoint.activeProjects.length} 项`
                    : ""}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Compact Focus & Rhythm Footer Strip (Zero extra card clutter) */}
      {hasRhythmStrip && rhythm && (
        <div
          data-testid="overview-rhythm-strip"
          className="mt-3.5 flex flex-wrap items-center justify-between gap-x-5 gap-y-1.5 border-t border-[var(--border-hairline)] pt-3 text-[11.5px] text-[var(--text-muted)]"
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
            {rhythm.top3SharePct !== null && (
              <span title={rhythm.top3Names.join(" / ")}>
                Top 3 项目集中度{" "}
                <strong className="font-mono font-medium text-[var(--text-primary)]">
                  {Math.round(rhythm.top3SharePct)}%
                </strong>
              </span>
            )}
            {rhythm.avgParallelProjects > 0 && (
              <span>
                日均并行{" "}
                <strong className="font-mono font-medium text-[var(--text-primary)]">
                  {rhythm.avgParallelProjects.toFixed(1)}
                </strong>{" "}
                项目
                {rhythm.mostFragmentedDay && rhythm.mostFragmentedDay.count >= 3 && (
                  <button
                    type="button"
                    onClick={() => onSelectDate(rhythm.mostFragmentedDay!.date)}
                    className="ml-1.5 underline decoration-dotted underline-offset-2 hover:text-[var(--text-primary)]"
                  >
                    峰值 {rhythm.mostFragmentedDay.shortLabel} (
                    {rhythm.mostFragmentedDay.count} 项)
                  </button>
                )}
              </span>
            )}
            {(rhythm.newChangesCount > 0 || rhythm.completedChangesCount > 0) && (
              <span>
                需求池{" "}
                <span className="font-mono text-[var(--text-secondary)]">
                  +{rhythm.newChangesCount} 新立 / -{rhythm.completedChangesCount}{" "}
                  完成
                </span>
                {rhythm.netTodoDelta !== 0 && (
                  <span
                    className={`ml-1 font-mono ${
                      rhythm.netTodoDelta > 0
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-emerald-600 dark:text-emerald-400"
                    }`}
                  >
                    ({rhythm.netTodoDelta > 0 ? `+${rhythm.netTodoDelta}` : rhythm.netTodoDelta})
                  </span>
                )}
              </span>
            )}
            {rhythm.zeroCommitBurnDays > 0 && (
              <span>
                仅对话无提交{" "}
                <strong className="font-mono font-medium text-amber-600 dark:text-amber-400">
                  {rhythm.zeroCommitBurnDays}
                </strong>{" "}
                天
              </span>
            )}
          </div>

          {metric === "compare" && hasTokens && (
            <div className="flex items-center gap-3 text-[11px]">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-[2px] bg-[var(--accent)]" />
                提交
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-0.5 w-3 rounded bg-amber-500" />
                Token
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
