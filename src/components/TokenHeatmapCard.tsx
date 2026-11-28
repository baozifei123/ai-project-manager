import {
  Activity,
  ChevronDown,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import type { DailyTokenUsage, TokenUsageOverview } from "../types";

type MetricMode = "total" | "billed";

const COLLAPSE_STORAGE_KEY = "ai-pm-today-heatmap-collapsed-v1";

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}

function getLevelClass(level: 0 | 1 | 2 | 3 | 4): string {
  switch (level) {
    case 0:
      return "bg-[var(--surface-subtle)] border border-[var(--border-hairline)]/60";
    case 1:
      return "bg-emerald-500/22 dark:bg-emerald-400/20 border border-emerald-500/20";
    case 2:
      return "bg-emerald-500/45 dark:bg-emerald-400/42 border border-emerald-500/30";
    case 3:
      return "bg-emerald-500/72 dark:bg-emerald-400/70 border border-emerald-500/45";
    case 4:
      return "bg-emerald-600 dark:bg-emerald-400 border border-emerald-600/60 dark:border-emerald-300/60";
  }
}

function computeLevel(val: number, maxVal: number): 0 | 1 | 2 | 3 | 4 {
  if (val <= 0 || maxVal <= 0) return 0;
  const ratio = Math.sqrt(val / maxVal);
  if (ratio < 0.25) return 1;
  if (ratio < 0.5) return 2;
  if (ratio < 0.78) return 3;
  return 4;
}

export function TokenHeatmapCard({
  onOpenProject,
}: {
  onOpenProject: (id: string) => void;
}) {
  const [data, setData] = useState<TokenUsageOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<MetricMode>("total");
  const [hoveredDay, setHoveredDay] = useState<DailyTokenUsage | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(COLLAPSE_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });

  const loadUsage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const ov = await api.getTokenUsageOverview(84);
      setData(ov);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsage();
  }, [loadUsage]);

  const toggleCollapsed = () => {
    setCollapsed((cur) => {
      const next = !cur;
      try {
        window.localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  const dayValue = useCallback(
    (d: DailyTokenUsage) => (mode === "total" ? d.totalTokens : d.billedTokens),
    [mode]
  );

  // Arrange 84 days into columns of 7 (Mon=0 .. Sun=6)
  const { weeks, maxVal, monthLabels } = useMemo(() => {
    const days = data?.days ?? [];
    if (days.length === 0) {
      return {
        weeks: [] as (DailyTokenUsage | null)[][],
        maxVal: 0,
        monthLabels: [] as { col: number; label: string }[],
      };
    }

    let maxV = 0;
    for (const d of days) {
      const v = dayValue(d);
      if (v > maxV) maxV = v;
    }

    // Pad leading slots so the first day sits at its true weekday row (Mon=0..Sun=6)
    const firstDate = new Date(`${days[0].date}T00:00:00`);
    const firstMonIdx = (firstDate.getDay() + 6) % 7;
    const padded: (DailyTokenUsage | null)[] = [
      ...Array.from({ length: firstMonIdx }, () => null),
      ...days,
    ];
    while (padded.length % 7 !== 0) {
      padded.push(null);
    }

    const cols: (DailyTokenUsage | null)[][] = [];
    for (let i = 0; i < padded.length; i += 7) {
      cols.push(padded.slice(i, i + 7));
    }

    const labels: { col: number; label: string }[] = [];
    let lastMonth = "";
    cols.forEach((col, colIdx) => {
      const firstReal = col.find((c): c is DailyTokenUsage => c !== null);
      if (!firstReal) return;
      const ym = firstReal.date.slice(0, 7);
      if (ym !== lastMonth) {
        const m = Number(firstReal.date.slice(5, 7));
        if (labels.length === 0 || colIdx - labels[labels.length - 1].col >= 2) {
          labels.push({ col: colIdx, label: `${m}月` });
        }
        lastMonth = ym;
      }
    });

    return { weeks: cols, maxVal: maxV, monthLabels: labels };
  }, [data, dayValue]);

  const focusedDay = useMemo(() => {
    if (hoveredDay) return hoveredDay;
    if (!data || data.days.length === 0) return null;
    const today = data.days[data.days.length - 1];
    if (dayValue(today) > 0) return today;
    for (let i = data.days.length - 1; i >= 0; i--) {
      if (dayValue(data.days[i]) > 0) return data.days[i];
    }
    return today;
  }, [hoveredDay, data, dayValue]);

  const todayMetric = data
    ? mode === "total"
      ? data.todayTokens
      : data.todayBilledTokens
    : 0;
  const weekMetric = data
    ? mode === "total"
      ? data.last7dTokens
      : data.last7dBilledTokens
    : 0;
  const monthMetric = data
    ? mode === "total"
      ? data.last30dTokens
      : data.last30dBilledTokens
    : 0;

  const top3 = useMemo(() => {
    const list = data?.topProjects7d ?? [];
    return [...list]
      .sort((a, b) =>
        mode === "total"
          ? b.totalTokens - a.totalTokens
          : b.billedTokens - a.billedTokens
      )
      .slice(0, 3);
  }, [data, mode]);

  const topMax = useMemo(() => {
    if (top3.length === 0) return 1;
    return Math.max(
      1,
      mode === "total" ? top3[0].totalTokens : top3[0].billedTokens
    );
  }, [top3, mode]);

  return (
    <section
      data-testid="token-heatmap-card"
      className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)]/80 px-4 py-2.5">
        <button
          type="button"
          data-testid="heatmap-collapse-btn"
          onClick={toggleCollapsed}
          className="flex items-center gap-2 text-left text-xs font-semibold text-[var(--text-primary)] transition hover:opacity-80"
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
          <Activity className="h-3.5 w-3.5 text-emerald-500" />
          <span>Claude Token 消耗热力图</span>
          <span className="font-normal text-[var(--text-muted)]">· 近 12 周</span>
          {collapsed && data && (
            <span className="ml-1 font-mono text-[11px] font-medium text-[var(--text-secondary)]">
              今日 {formatTokenCount(todayMetric)} · 7 天{" "}
              {formatTokenCount(weekMetric)} · 命中{" "}
              {Math.round(data.cacheHitRate * 100)}%
            </span>
          )}
        </button>

        <div className="flex items-center gap-1.5">
          {!collapsed && (
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
              <button
                type="button"
                data-testid="heatmap-mode-total"
                onClick={() => setMode("total")}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  mode === "total"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                含缓存
              </button>
              <button
                type="button"
                data-testid="heatmap-mode-billed"
                onClick={() => setMode("billed")}
                className={`rounded-md px-2 py-0.5 font-medium transition ${
                  mode === "billed"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                仅新增
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={loadUsage}
            disabled={loading}
            title={
              data
                ? `重新统计本地会话（上次扫描 ${data.scannedFiles} 个文件，新增解析 ${data.parsedFiles} 个，耗时 ${data.elapsedMs}ms）`
                : "刷新统计"
            }
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Card Body */}
      {!collapsed && (
        <div className="p-4">
          {error ? (
            <div className="py-4 text-center text-xs text-rose-500">
              统计本地 Token 日志失败：{error}
            </div>
          ) : loading && !data ? (
            <div className="flex items-center justify-between gap-4 py-4">
              <div className="grid flex-1 grid-cols-4 gap-2.5">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="h-14 animate-pulse rounded-lg bg-[var(--surface-subtle)]"
                  />
                ))}
              </div>
              <div className="hidden h-24 w-64 animate-pulse rounded-lg bg-[var(--surface-subtle)] md:block" />
            </div>
          ) : data ? (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
              {/* Left: 4 KPIs + Top 3 Projects (7d) */}
              <div className="flex flex-col justify-between gap-3 xl:col-span-6">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      今日消耗
                    </div>
                    <div
                      data-testid="heatmap-today-tokens"
                      className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]"
                    >
                      {formatTokenCount(todayMetric)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      近 7 天
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {formatTokenCount(weekMetric)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      近 30 天
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {formatTokenCount(monthMetric)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      缓存命中
                    </div>
                    <div className="mt-0.5 flex items-baseline gap-1">
                      <span className="font-mono text-base font-semibold tracking-tight text-emerald-600 dark:text-emerald-400">
                        {Math.round(data.cacheHitRate * 100)}%
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {data.activeDays30d}d
                      </span>
                    </div>
                  </div>
                </div>

                {/* Top 3 Projects (7d) */}
                {top3.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                      <span>近 7 天消耗 Top 项目</span>
                      <span className="font-mono">
                        {mode === "total" ? "含缓存总量" : "不含缓存读取"}
                      </span>
                    </div>
                    <div className="space-y-1">
                      {top3.map((proj) => {
                        const val =
                          mode === "total"
                            ? proj.totalTokens
                            : proj.billedTokens;
                        const pct = Math.max(
                          6,
                          Math.round((val / topMax) * 100)
                        );
                        const clickable = Boolean(proj.projectId);
                        return (
                          <button
                            key={proj.projectId ?? proj.projectName}
                            type="button"
                            disabled={!clickable}
                            onClick={() =>
                              proj.projectId && onOpenProject(proj.projectId)
                            }
                            className={`flex w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[11px] transition ${
                              clickable
                                ? "cursor-pointer hover:bg-[var(--surface-subtle)]/70"
                                : "cursor-default"
                            }`}
                          >
                            <span
                              className="w-28 shrink-0 truncate font-medium text-[var(--text-secondary)]"
                              title={proj.projectPath ?? proj.projectName}
                            >
                              {proj.projectName}
                            </span>
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                              <div
                                className="h-full rounded-full bg-emerald-500/75 dark:bg-emerald-400/75 transition-all duration-300"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="w-14 shrink-0 text-right font-mono text-[11px] text-[var(--text-muted)]">
                              {formatTokenCount(val)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Right: 12-Week GitHub-style Heatmap Matrix */}
              <div className="flex flex-col justify-between gap-2 xl:col-span-6">
                <div className="overflow-x-auto pb-0.5">
                  <div className="inline-flex flex-col gap-1">
                    {/* Month Labels */}
                    <div className="flex items-center pl-6">
                      {weeks.map((_, colIdx) => {
                        const m = monthLabels.find((x) => x.col === colIdx);
                        return (
                          <div
                            key={colIdx}
                            className="mr-[3px] w-[14px] shrink-0 text-[10px] leading-none text-[var(--text-muted)] whitespace-nowrap"
                          >
                            {m ? m.label : ""}
                          </div>
                        );
                      })}
                    </div>

                    {/* Weekday Labels + 7x12 Grid */}
                    <div className="flex items-start gap-1.5">
                      <div className="flex w-4 flex-col gap-[3px] pt-[1px] text-[9.5px] leading-[14px] text-[var(--text-muted)]">
                        <span>一</span>
                        <span className="opacity-0">二</span>
                        <span>三</span>
                        <span className="opacity-0">四</span>
                        <span>五</span>
                        <span className="opacity-0">六</span>
                        <span>日</span>
                      </div>
                      <div
                        data-testid="heatmap-grid"
                        className="flex gap-[3px]"
                        onMouseLeave={() => setHoveredDay(null)}
                      >
                        {weeks.map((week, wIdx) => (
                          <div key={wIdx} className="flex flex-col gap-[3px]">
                            {week.map((day, dIdx) => {
                              if (!day) {
                                return (
                                  <div
                                    key={dIdx}
                                    className="h-[14px] w-[14px]"
                                  />
                                );
                              }
                              const val = dayValue(day);
                              const level = computeLevel(val, maxVal);
                              const isFocused = focusedDay?.date === day.date;
                              return (
                                <button
                                  key={day.date}
                                  type="button"
                                  data-testid={`heatmap-cell-${day.date}`}
                                  onMouseEnter={() => setHoveredDay(day)}
                                  onFocus={() => setHoveredDay(day)}
                                  title={`${day.date} · 总计 ${formatTokenCount(day.totalTokens)}（输入 ${formatTokenCount(day.inputTokens)} / 输出 ${formatTokenCount(day.outputTokens)} / 缓存读 ${formatTokenCount(day.cacheReadTokens)}）`}
                                  className={`h-[14px] w-[14px] rounded-[3px] transition-transform duration-100 hover:scale-115 focus:outline-none ${getLevelClass(level)} ${
                                    isFocused
                                      ? "ring-1 ring-[var(--text-primary)]/45 ring-offset-1 ring-offset-[var(--surface-panel)]"
                                      : ""
                                  }`}
                                />
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Focused Day Breakdown + Legend */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)]/70 pt-2 text-[11px]">
                  <div
                    data-testid="heatmap-focused-detail"
                    className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[var(--text-secondary)]"
                  >
                    {focusedDay ? (
                      <>
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {focusedDay.date}
                        </span>
                        <span className="font-mono text-emerald-600 dark:text-emerald-400">
                          {formatTokenCount(dayValue(focusedDay))}
                        </span>
                        <span className="text-[10.5px] text-[var(--text-muted)]">
                          入 {formatTokenCount(focusedDay.inputTokens)} · 出{" "}
                          {formatTokenCount(focusedDay.outputTokens)} · 缓存读{" "}
                          {formatTokenCount(focusedDay.cacheReadTokens)} ·{" "}
                          {focusedDay.messages} 轮
                        </span>
                      </>
                    ) : (
                      <span className="text-[var(--text-muted)]">
                        暂无本地用量记录
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--text-muted)]">
                    <span>少</span>
                    {([0, 1, 2, 3, 4] as const).map((lv) => (
                      <span
                        key={lv}
                        className={`inline-block h-2.5 w-2.5 rounded-[2px] ${getLevelClass(lv)}`}
                      />
                    ))}
                    <span>多</span>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
