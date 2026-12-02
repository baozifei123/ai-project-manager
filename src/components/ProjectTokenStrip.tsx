import { Activity, ArrowDownRight, ArrowUpRight, ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  LEVEL_CLASS,
  addTotals,
  buildDayMap,
  calcCacheHitRate,
  emptyTotals,
  enumerateDays,
  formatCostUsd,
  formatTokenCount,
  levelFor,
  presetRange,
  resolveCostUsd,
  rowTotals,
  todayIso,
} from "../lib/tokenHeatmap";
import type { TokenRangeOverview } from "../types";

export function ProjectTokenStrip({
  projectId,
  refreshNonce,
}: {
  projectId: string;
  refreshNonce?: number;
}) {
  const [overview, setOverview] = useState<TokenRangeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const reqRef = useRef(0);

  useEffect(() => {
    const reqId = reqRef.current + 1;
    reqRef.current = reqId;
    setLoading(true);
    const { start, end } = presetRange("30d", todayIso());
    api
      .getTokenUsageRange(start, end)
      .then((res) => {
        if (reqRef.current === reqId) setOverview(res);
      })
      .catch(() => {
        if (reqRef.current === reqId) setOverview(null);
      })
      .finally(() => {
        if (reqRef.current === reqId) setLoading(false);
      });
  }, [projectId, refreshNonce]);

  const stats = useMemo(() => {
    if (!overview) return null;
    const currentRows = overview.rows.filter(
      (r) =>
        r.projectId === projectId &&
        r.date >= overview.startDate &&
        r.date <= overview.endDate
    );
    const prevRows = overview.rows.filter(
      (r) =>
        r.projectId === projectId &&
        r.date >= overview.previousStartDate &&
        r.date <= overview.previousEndDate
    );
    const current = emptyTotals();
    for (const r of currentRows) addTotals(current, rowTotals(r));
    const prev = emptyTotals();
    for (const r of prevRows) addTotals(prev, rowTotals(r));
    const days = enumerateDays(overview.startDate, overview.endDate);
    const dayMap = buildDayMap(currentRows);
    return {
      current,
      prev,
      hasCurrent: currentRows.length > 0,
      hasPrev: prevRows.length > 0,
      activeDays: dayMap.size,
      days,
      dayMap,
      startDate: overview.startDate,
      endDate: overview.endDate,
    };
  }, [overview, projectId]);

  if (loading && !stats) {
    return (
      <div className="h-11 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/60" />
    );
  }
  if (!stats) return null;

  const pctChange =
    stats.hasPrev && stats.prev.totalTokens > 0
      ? ((stats.current.totalTokens - stats.prev.totalTokens) /
          stats.prev.totalTokens) *
        100
      : null;

  return (
    <div
      data-testid="project-token-strip"
      className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left transition hover:bg-[var(--surface-subtle)]/50"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
            <Activity className="h-3.5 w-3.5 text-[var(--heat-3)]" />
            近 30 天 Token
          </span>
          {stats.hasCurrent ? (
            <>
              <span
                data-testid="project-token-total"
                className="font-mono text-xs font-semibold text-[var(--text-primary)]"
              >
                {formatTokenCount(stats.current.totalTokens)}
              </span>
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                仅新增 {formatTokenCount(stats.current.billedTokens)} ·{" "}
                {stats.activeDays}d 活跃 · {stats.current.messages} 条消息
              </span>
              {(() => {
                const hit = calcCacheHitRate(stats.current);
                const cost = resolveCostUsd(stats.current, false);
                const lowHit =
                  hit !== null && stats.current.messages >= 5 && hit < 0.5;
                return (
                  <>
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      {formatCostUsd(cost.usd, cost.estimated)}
                    </span>
                    {hit !== null && (
                      <span
                        title="Prompt Cache 命中率 = 缓存读 / (输入 + 缓存写 + 缓存读)"
                        className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] ${
                          lowHit
                            ? "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                            : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                        }`}
                      >
                        缓存 {Math.round(hit * 100)}%{lowHit ? " 偏低" : ""}
                      </span>
                    )}
                  </>
                );
              })()}
              {pctChange !== null && (
                <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {pctChange >= 0 ? (
                    <ArrowUpRight className="h-3 w-3" />
                  ) : (
                    <ArrowDownRight className="h-3 w-3" />
                  )}
                  {Math.abs(pctChange).toFixed(1)}%
                </span>
              )}
            </>
          ) : (
            <span className="text-[11px] text-[var(--text-muted)]">
              近 30 天无本项目本地记录
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {stats.hasCurrent && (
            <div
              className="hidden items-center gap-[2px] sm:flex"
              aria-hidden="true"
            >
              {stats.days.map((date) => {
                const day = stats.dayMap.get(date);
                const level = day ? levelFor(day.totalTokens, "total") : 0;
                return (
                  <span
                    key={date}
                    title={
                      day
                        ? `${date} · ${formatTokenCount(day.totalTokens)}（${day.messages} 条消息）`
                        : `${date} · 无本地记录`
                    }
                    className={`inline-block h-3 w-[6px] rounded-[2px] ${LEVEL_CLASS[level]}`}
                  />
                );
              })}
            </div>
          )}
          <ChevronDown
            className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
              expanded ? "rotate-180" : ""
            }`}
          />
        </div>
      </button>

      {expanded && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-4 py-3">
          {stats.hasCurrent ? (
            <div className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                  ["输入 Token", formatTokenCount(stats.current.inputTokens)],
                  ["输出 Token", formatTokenCount(stats.current.outputTokens)],
                  [
                    "缓存写入",
                    formatTokenCount(stats.current.cacheCreationTokens),
                  ],
                  ["缓存读取", formatTokenCount(stats.current.cacheReadTokens)],
                ].map(([label, val]) => (
                  <div
                    key={label}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5"
                  >
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {label}
                    </div>
                    <div className="mt-0.5 font-mono text-xs font-semibold text-[var(--text-primary)]">
                      {val}
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                <span>
                  统计区间：{stats.startDate} ~ {stats.endDate}（本地日志）
                </span>
                {stats.current.totalTokens > 0 && (
                  <span className="font-mono">
                    缓存读取占比{" "}
                    {(
                      (stats.current.cacheReadTokens /
                        stats.current.totalTokens) *
                      100
                    ).toFixed(1)}
                    %
                  </span>
                )}
              </div>
            </div>
          ) : (
            <div className="text-xs text-[var(--text-muted)]">
              在 {stats.startDate} ~ {stats.endDate} 期间未从{" "}
              <code className="font-mono">~/.claude/projects</code>{" "}
              匹配到本项目路径的本地日志记录（空白不代表零消耗）。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
