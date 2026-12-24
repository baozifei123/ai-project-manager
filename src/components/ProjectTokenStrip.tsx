import { Activity, ArrowDownRight, ArrowUpRight, ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { tokenComposition } from "../lib/chartUtils";
import { Sparkline, StackedBar } from "./charts";
import {
  addTotals,
  buildSeriesBucketMap,
  calcCacheHitRate,
  emptyTotals,
  formatCostUsd,
  formatTokenCount,
  resolveRowsCostUsd,
  rowTotals,
} from "../lib/tokenHeatmap";
import type { TokenUsageSeriesOverview } from "../types";

export function ProjectTokenStrip({
  projectId,
  refreshNonce,
}: {
  projectId: string;
  refreshNonce?: number;
}) {
  const [overview, setOverview] = useState<TokenUsageSeriesOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const reqRef = useRef(0);

  useEffect(() => {
    const reqId = reqRef.current + 1;
    reqRef.current = reqId;
    setLoading(true);
    api
      .getTokenUsageSeries({
        preset: "30d",
        source: "auto",
        appFilter: "all",
      })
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
    const currentRows = overview.rows.filter((r) => r.projectId === projectId);
    const prevRows = overview.previousRows.filter((r) => r.projectId === projectId);
    const current = emptyTotals();
    for (const r of currentRows) addTotals(current, rowTotals(r));
    const prev = emptyTotals();
    for (const r of prevRows) addTotals(prev, rowTotals(r));
    const hasRealCost = overview.activeSource === "cc_switch";
    const cost = resolveRowsCostUsd(currentRows, hasRealCost);
    const dayMap = buildSeriesBucketMap(currentRows);
    return {
      current,
      prev,
      cost,
      activeSource: overview.activeSource,
      hasCurrent: currentRows.length > 0,
      hasPrev: prevRows.length > 0,
      activeDays: dayMap.size,
      days: overview.buckets,
      dayMap,
      startDate: overview.startLabel,
      endDate: overview.endLabel,
    };
  }, [overview, projectId]);

  if (loading && !stats) {
    return (
      <div className="h-11 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/60" />
    );
  }
  if (!stats) return null;
  const parts = tokenComposition(stats.current);
  const cacheHit = calcCacheHitRate(stats.current);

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
                {stats.activeDays}d 活跃 · {stats.current.messages} 次请求
              </span>
              {(() => {
                const lowHit =
                  cacheHit !== null &&
                  stats.current.messages >= 5 &&
                  cacheHit < 0.5;
                return (
                  <>
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      {formatCostUsd(stats.cost.usd, stats.cost.estimated)}
                    </span>
                    {cacheHit !== null && (
                      <span
                        title="Prompt Cache 命中率 = 缓存读 / (输入 + 缓存写 + 缓存读)"
                        className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] ${
                          lowHit
                            ? "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                            : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                        }`}
                      >
                        缓存 {Math.round(cacheHit * 100)}%{lowHit ? " 偏低" : ""}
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
              近 30 天无本项目消耗记录
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {stats.hasCurrent && (
            <Sparkline label="近 30 天每日 Token 用量"
              values={stats.days.map(date => stats.dayMap.get(date)?.totalTokens ?? 0)}
              tooltip={(value, i) => `${stats.days[i]} · ${formatTokenCount(value)} Token`} />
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
              <StackedBar label="Token 构成" data={parts} />
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {parts.map(({ label, value, color }) => (
                  <div
                    key={label}
                    className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5"
                  >
                    <div className="text-[10px] text-[var(--text-muted)]">
                      <span className="mr-1 inline-block size-1.5 rounded-full" style={{ background: color }} />
                      {label} Token
                    </div>
                    <div className="mt-0.5 font-mono text-xs font-semibold text-[var(--text-primary)]">
                      {formatTokenCount(value)}
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                <span>
                  统计区间：{stats.startDate} ~ {stats.endDate}（
                  {stats.activeSource === "cc_switch"
                    ? "cc-switch 全引擎"
                    : "本地日志"}
                  ）
                </span>
                {cacheHit !== null && (
                  <span className="font-mono">
                    Prompt 缓存命中 {(cacheHit * 100).toFixed(1)}%
                  </span>
                )}
              </div>
            </div>
          ) : (
            <div className="text-xs text-[var(--text-muted)]">
              在 {stats.startDate} ~ {stats.endDate} 期间未匹配到本项目的 AI 消耗记录（空白不代表零消耗）。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
