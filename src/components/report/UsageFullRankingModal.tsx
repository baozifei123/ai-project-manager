import { ArrowDown, ArrowUp, Check, Copy, Filter, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  CHART_PALETTE,
  ENGINE_COLORS,
  billingEngine,
  engineChartLabel,
} from "../../lib/chartUtils";
import type { UsageTopProjectItem } from "../../lib/reportInsights";
import {
  ALL_PROJECTS,
  formatCostUsd,
  formatTokenCount,
  unassignedBucketFilterKey,
  type MetricMode,
} from "../../lib/tokenHeatmap";
import { Sparkline, StackedBar } from "../charts";

type SortKey = "tokens" | "cost" | "cacheHit" | "messages" | "name";
type SortDir = "asc" | "desc";

export interface UsageFullRankingModalProps {
  open: boolean;
  items: readonly UsageTopProjectItem[];
  buckets: readonly string[];
  rangeLabel: string;
  mode: MetricMode;
  projectFilter: string;
  onClose: () => void;
  onFilterProject: (filterKey: string) => void;
  onInspectProject?: (projectId: string) => void;
}

export function UsageFullRankingModal({
  open,
  items,
  buckets,
  rangeLabel,
  mode,
  projectFilter,
  onClose,
  onFilterProject,
  onInspectProject,
}: UsageFullRankingModalProps) {
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("tokens");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const totalTokens = useMemo(
    () => items.reduce((s, i) => s + i.metricTokens, 0),
    [items]
  );
  const totalCost = useMemo(
    () => items.reduce((s, i) => s + i.costUsd, 0),
    [items]
  );
  const anyCostEstimated = useMemo(
    () => items.some((i) => i.costEstimated && i.costUsd > 0),
    [items]
  );

  // Pareto concentration summary (based on token or cost descending)
  const pareto = useMemo(() => {
    const useCost = sortKey === "cost" && totalCost > 0;
    const sorted = [...items].sort((a, b) =>
      useCost ? b.costUsd - a.costUsd : b.metricTokens - a.metricTokens
    );
    const grand = useCost ? totalCost : totalTokens;
    if (grand <= 0 || sorted.length === 0) return null;
    const val = (it: UsageTopProjectItem) =>
      useCost ? it.costUsd : it.metricTokens;
    const top3 = sorted.slice(0, 3).reduce((s, i) => s + val(i), 0);
    const next7 = sorted.slice(3, 10).reduce((s, i) => s + val(i), 0);
    const rest = sorted.slice(10).reduce((s, i) => s + val(i), 0);
    const segments = [
      {
        key: "top3",
        label: `Top ${Math.min(3, sorted.length)}`,
        value: top3,
        color: CHART_PALETTE[0],
      },
      ...(next7 > 0
        ? [
            {
              key: "top4_10",
              label: `第 4~${Math.min(10, sorted.length)} 名`,
              value: next7,
              color: CHART_PALETTE[1],
            },
          ]
        : []),
      ...(rest > 0
        ? [
            {
              key: "rest",
              label: `其余 ${sorted.length - 10} 项`,
              value: rest,
              color: "var(--border-strong)",
            },
          ]
        : []),
    ];
    return {
      useCost,
      segments,
      top3Pct: (top3 / grand) * 100,
      top10Pct: ((top3 + next7) / grand) * 100,
      restCount: Math.max(0, sorted.length - 10),
    };
  }, [items, sortKey, totalCost, totalTokens]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? items.filter((it) => it.projectName.toLowerCase().includes(q))
      : [...items];
    const dir = sortDir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "cost":
          cmp = a.costUsd - b.costUsd || a.metricTokens - b.metricTokens;
          break;
        case "cacheHit":
          cmp = (a.cacheHitRate ?? -1) - (b.cacheHitRate ?? -1);
          break;
        case "messages":
          cmp = a.messages - b.messages;
          break;
        case "name":
          cmp = a.projectName.localeCompare(b.projectName, "zh-CN");
          break;
        case "tokens":
        default:
          cmp = a.metricTokens - b.metricTokens;
          break;
      }
      return cmp * dir;
    });
    return list;
  }, [items, search, sortKey, sortDir]);

  if (!open) return null;

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    } else {
      setSortKey(key);
      setSortDir(key === "name" ? "asc" : "desc");
    }
  };

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return null;
    return sortDir === "desc" ? (
      <ArrowDown className="inline h-3 w-3" />
    ) : (
      <ArrowUp className="inline h-3 w-3" />
    );
  };

  const handleCopyMarkdown = async () => {
    const lines: string[] = [
      `## 区间消耗完整榜（${rangeLabel} · ${
        mode === "total" ? "总消耗含缓存" : "新增消耗计费"
      }）`,
      "",
      `- 项目数：${filtered.length} · 合计：${formatTokenCount(
        totalTokens
      )} · 费用：${formatCostUsd(totalCost, anyCostEstimated)}`,
      "",
      "| # | 项目 | 缓存命中 | 费用 | 用量 | 占比 | 请求数 |",
      "| ---: | --- | ---: | ---: | ---: | ---: | ---: |",
    ];
    filtered.forEach((p, idx) => {
      const share =
        totalTokens > 0 ? `${((p.metricTokens / totalTokens) * 100).toFixed(1)}%` : "—";
      const hit =
        p.cacheHitRate !== null ? `${Math.round(p.cacheHitRate * 100)}%` : "—";
      lines.push(
        `| ${idx + 1} | ${p.projectName} | ${hit} | ${formatCostUsd(
          p.costUsd,
          p.costEstimated
        )} | ${formatTokenCount(p.metricTokens)} | ${share} | ${p.messages} |`
      );
    });
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const showSparkline = buckets.length > 1;

  return (
    <div
      data-testid="usage-full-ranking-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div>
            <div className="flex items-baseline gap-2.5">
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                区间消耗完整榜
              </h2>
              <span className="font-mono text-xs text-[var(--text-muted)]">
                共 {items.length} 项 · {rangeLabel}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
              {mode === "total" ? "总消耗（含缓存）" : "新增消耗（计费）"}{" "}
              {formatTokenCount(totalTokens)} ·{" "}
              {anyCostEstimated ? "含估算费用" : "实计费用"}{" "}
              {formatCostUsd(totalCost, anyCostEstimated)}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  复制 MD
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭完整榜"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Pareto Concentration Bar */}
        {pareto && (
          <div className="border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-5 py-3">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <span className="font-medium text-[var(--text-secondary)]">
                二八集中度（按{pareto.useCost ? "费用" : "用量"}）
              </span>
              <span className="font-mono tabular-nums">
                Top 3 占 {pareto.top3Pct.toFixed(1)}%
                {items.length > 3 && (
                  <> · Top {Math.min(10, items.length)} 占 {pareto.top10Pct.toFixed(1)}%</>
                )}
                {pareto.restCount > 0 && (
                  <> · 其余 {pareto.restCount} 项占 {(100 - pareto.top10Pct).toFixed(1)}%</>
                )}
              </span>
            </div>
            <StackedBar
              label="项目二八集中度"
              data={pareto.segments}
              legend
              formatValue={(v) =>
                pareto.useCost
                  ? formatCostUsd(v, anyCostEstimated)
                  : formatTokenCount(v)
              }
            />
          </div>
        )}

        {/* Search & Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-5 py-2.5 text-xs">
          <div className="relative min-w-52 flex-1 max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索项目名称..."
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
            />
          </div>
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            显示 {filtered.length} / {items.length} 项 · 点漏斗可联动筛选热力图
          </span>
        </div>

        {/* Full Scrollable Table */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[11px] text-[var(--text-muted)]">
              <tr>
                <th className="w-10 py-2.5 pl-5 pr-2 font-mono font-medium">#</th>
                <th className="px-2 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort("name")}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    项目 {renderSortIcon("name")}
                  </button>
                </th>
                <th className="px-2 py-2.5 text-right font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort("cacheHit")}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    缓存命中 {renderSortIcon("cacheHit")}
                  </button>
                </th>
                <th className="px-2 py-2.5 text-right font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort("cost")}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    费用 {renderSortIcon("cost")}
                  </button>
                </th>
                <th className="px-2 py-2.5 text-right font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort("tokens")}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    用量 {renderSortIcon("tokens")}
                  </button>
                </th>
                <th className="px-2 py-2.5 text-right font-medium">
                  <button
                    type="button"
                    onClick={() => toggleSort("messages")}
                    className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                  >
                    请求 {renderSortIcon("messages")}
                  </button>
                </th>
                {showSparkline && (
                  <th className="w-24 px-2 py-2.5 text-center font-medium">
                    走势
                  </th>
                )}
                <th className="w-14 py-2.5 pr-5 pl-2 text-right font-medium">
                  筛选
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {filtered.map((p, idx) => {
                const filterKey =
                  p.projectId ?? unassignedBucketFilterKey(p.projectName);
                const isFiltered = projectFilter === filterKey;
                const sharePct =
                  totalTokens > 0 ? (p.metricTokens / totalTokens) * 100 : 0;
                const lowHit =
                  p.cacheHitRate !== null &&
                  p.messages >= 5 &&
                  p.cacheHitRate < 0.5;
                return (
                  <tr
                    key={p.projectId ?? p.projectName}
                    className="transition hover:bg-[var(--surface-base)]/75"
                  >
                    <td className="py-2.5 pl-5 pr-2 font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                      {idx + 1}
                    </td>
                    <td className="max-w-[260px] px-2 py-2.5">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!p.projectId}
                          onClick={() => {
                            if (p.projectId) {
                              onInspectProject?.(p.projectId);
                              onClose();
                            }
                          }}
                          className={`truncate text-left font-medium ${
                            p.projectId
                              ? "text-[var(--text-primary)] hover:text-[var(--accent)]"
                              : "cursor-default text-[var(--text-secondary)]"
                          }`}
                        >
                          {p.projectName}
                        </button>
                        {p.engines && p.engines.length > 0 && (
                          <div className="flex shrink-0 items-center gap-1">
                            {p.engines.map((rawEng) => {
                              const eng = billingEngine(rawEng);
                              return (
                                <span
                                  key={rawEng}
                                  className="inline-flex items-center gap-1 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                                >
                                  <span
                                    className="size-1.5 rounded-full"
                                    style={{ background: ENGINE_COLORS[eng] }}
                                  />
                                  {engineChartLabel(eng)}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-[11px] tabular-nums">
                      {p.cacheHitRate !== null ? (
                        <span
                          className={
                            lowHit
                              ? "font-medium text-amber-600 dark:text-amber-400"
                              : "text-[var(--text-muted)]"
                          }
                        >
                          {Math.round(p.cacheHitRate * 100)}%
                        </span>
                      ) : (
                        <span className="text-[var(--text-muted)]">—</span>
                      )}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                      {formatCostUsd(p.costUsd, p.costEstimated)}
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono tabular-nums">
                      <div className="font-medium text-[var(--text-primary)]">
                        {formatTokenCount(p.metricTokens)}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {sharePct >= 0.1 ? `${sharePct.toFixed(1)}%` : "<0.1%"}
                      </div>
                    </td>
                    <td className="px-2 py-2.5 text-right font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                      {p.messages.toLocaleString()}
                    </td>
                    {showSparkline && (
                      <td className="px-2 py-2.5 text-center">
                        {p.dailyTokens && p.dailyTokens.length > 0 ? (
                          <div className="inline-flex justify-center">
                            <Sparkline
                              label={`${p.projectName} 区间趋势`}
                              values={p.dailyTokens}
                              width={68}
                              height={22}
                              tooltip={(v, i) =>
                                `${buckets[i] ?? ""} · ${formatTokenCount(v)}`
                              }
                            />
                          </div>
                        ) : (
                          <span className="text-[var(--text-muted)]">—</span>
                        )}
                      </td>
                    )}
                    <td className="py-2.5 pr-5 pl-2 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          onFilterProject(isFiltered ? ALL_PROJECTS : filterKey);
                          onClose();
                        }}
                        title={
                          isFiltered
                            ? "取消按此项目筛选"
                            : `在热力图与趋势中仅看「${p.projectName}」`
                        }
                        className={`rounded p-1.5 transition ${
                          isFiltered
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <Filter className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td
                    colSpan={showSparkline ? 8 : 7}
                    className="py-10 text-center text-xs text-[var(--text-muted)]"
                  >
                    没有匹配「{search}」的项目
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
