import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Filter,
  Flame,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { DonutChart, StackedBar, StackedDailyBar } from "../charts";
import {
  CHART_PALETTE,
  buildDailyEngineSeries,
  engineComposition,
  filterBillingRows,
  tokenComposition,
} from "../../lib/chartUtils";
import { UsageFullRankingModal } from "./UsageFullRankingModal";
import {
  buildModelUsageBreakdown,
  buildUsageTopProjects,
  formatAgyQuotaCompact,
} from "../../lib/reportInsights";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  generateTokenDiagnostics,
  type DiagnosticAction,
  type InsightsDateRange,
} from "../../lib/tokenDiagnostics";
import {
  ALL_PROJECTS,
  LEVEL_CLASS,
  UNASSIGNED,
  UNASSIGNED_BUCKET_PREFIX,
  addTotals,
  buildSeriesBucketMap,
  calcCacheHitRate,
  emptyTotals,
  formatCostUsd,
  formatTokenCount,
  isIsoDate,
  legendLabels,
  levelFor,
  matchesFilter,
  metricOfTotals,
  parseLocalIso,
  resolveRowsCostUsd,
  rowTotals,
  unassignedBucketFilterKey,
  type MetricMode,
} from "../../lib/tokenHeatmap";
import type {
  AgyUsageReport,
  AiEngine,
  AppSettings,
  CodexSessionEntry,
  PeriodReport,
  ProjectView,
  RankingsSnapshot,
  TokenSeriesAppFilter,
  TokenSeriesSource,
  TokenSessionRank,
  TokenUsageSeriesOverview,
  T3Overview,
} from "../../types";
import type { DetailTab } from "../ProjectDetailPage";

export interface UsageBillingViewProps {
  projects: ProjectView[];
  settings: AppSettings | null;
  enabledAiEngines: AiEngine[];
  sharedRange: InsightsDateRange;
  spanDays: number;
  report: PeriodReport | null;
  rankings?: RankingsSnapshot | null;
  tokenSeries: TokenUsageSeriesOverview | null;
  tokenSeriesLoading: boolean;
  source: TokenSeriesSource;
  appFilter: TokenSeriesAppFilter;
  mode: MetricMode;
  pinnedDate: string | null;
  refreshNonce: number;
  onChangeSource: (s: TokenSeriesSource) => void;
  onChangeAppFilter: (a: TokenSeriesAppFilter) => void;
  onChangeMode: (m: MetricMode) => void;
  onSelectDate: (date: string) => void;
  onInspectProject?: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onOpenSessionsRadar?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  onJumpToSessionRankings?: (searchTerm?: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function UsageBillingView({
  projects,
  settings,
  enabledAiEngines,
  sharedRange,
  spanDays,
  report,
  rankings = null,
  tokenSeries: rawSeries,
  tokenSeriesLoading,
  source,
  appFilter,
  mode,
  pinnedDate,
  refreshNonce,
  onChangeSource,
  onChangeAppFilter,
  onChangeMode,
  onSelectDate,
  onInspectProject,
  onOpenProjectTab,
  onOpenSessionsRadar,
  onOpenT3Thread,
  onJumpToSessionRankings,
  onToast,
}: UsageBillingViewProps) {
  const [projectFilter, setProjectFilter] = useState<string>(ALL_PROJECTS);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [shareLens, setShareLens] = useState<"engine" | "model">("engine");
  const [expandAllModels, setExpandAllModels] = useState(false);
  const [visualMode, setVisualMode] = useState<"heatmap" | "trend">("heatmap");
  const [trendMetric, setTrendMetric] = useState<"cost" | "tokens">("cost");
  const [fullRankingOpen, setFullRankingOpen] = useState(false);
  const [highlightT3, setHighlightT3] = useState(false);
  const [hoveredBucket, setHoveredBucket] = useState<string | null>(null);

  const [claudeBoardSessions, setClaudeBoardSessions] = useState<
    TokenSessionRank[]
  >([]);
  const [codexSessions, setCodexSessions] = useState<CodexSessionEntry[]>([]);
  const [t3Overview, setT3Overview] = useState<T3Overview | null>(null);
  const [diagLoading, setDiagLoading] = useState<boolean>(true);
  const [agyReport, setAgyReport] = useState<AgyUsageReport | null>(null);
  const [agyLoading, setAgyLoading] = useState<boolean>(false);

  const settingsRef = useRef<HTMLDivElement | null>(null);
  const heatmapScrollRef = useRef<HTMLDivElement | null>(null);
  const diagReqRef = useRef(0);

  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  useEffect(() => {
    if (!settingsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        settingsRef.current &&
        !settingsRef.current.contains(e.target as Node)
      ) {
        setSettingsOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [settingsOpen]);

  // Load diagnostics inputs for current range
  useEffect(() => {
    const reqId = diagReqRef.current + 1;
    diagReqRef.current = reqId;
    setDiagLoading(true);
    const rangeArg = {
      startDate: sharedRange.startDate,
      endDate: sharedRange.endDate,
    };
    void Promise.all([
      api
        .getTokenSessionLeaderboard(spanDays || 7, 25, rangeArg)
        .catch(() => null),
      enabledAiEngines.includes("codex")
        ? api.listCodexSessions(false).catch(() => [] as CodexSessionEntry[])
        : Promise.resolve([] as CodexSessionEntry[]),
      enabledAiEngines.includes("t3")
        ? api.getT3Overview(t3HomeOverride).catch(() => null)
        : Promise.resolve(null),
    ])
      .then(([board, codex, t3]) => {
        if (diagReqRef.current !== reqId) return;
        setClaudeBoardSessions(board?.sessions ?? []);
        setCodexSessions(codex);
        setT3Overview(t3);
      })
      .finally(() => {
        if (diagReqRef.current === reqId) setDiagLoading(false);
      });
  }, [
    sharedRange.startDate,
    sharedRange.endDate,
    spanDays,
    enabledAiEngines,
    t3HomeOverride,
    refreshNonce,
  ]);

  const loadAgyQuota = useCallback(async () => {
    if (!enabledAiEngines.includes("agy")) return;
    setAgyLoading(true);
    try {
      const rep = await api.getAgyUsage();
      setAgyReport(rep);
    } catch (err) {
      setAgyReport({
        available: false,
        signedIn: false,
        binaryVersion: null,
        summaryText: null,
        rawJson: null,
        error: String(err),
        fetchedAt: new Date().toISOString(),
      });
    } finally {
      setAgyLoading(false);
    }
  }, [enabledAiEngines]);

  useEffect(() => {
    void loadAgyQuota();
  }, [loadAgyQuota, refreshNonce]);

  const tokenSeries = useMemo(() => {
    if (!rawSeries || appFilter === "all") return rawSeries;
    return {
      ...rawSeries,
      rows: filterBillingRows(rawSeries.rows, appFilter),
      previousRows: filterBillingRows(rawSeries.previousRows, appFilter),
    };
  }, [rawSeries, appFilter]);
  const granularity = tokenSeries?.granularity ?? "day";
  const effectivePinnedDay =
    granularity === "day" && pinnedDate ? pinnedDate : null;

  // Heatmap stays on full multi-day `tokenSeries` so the calendar remains visible while pinned;
  // KPIs, donuts & Top Projects follow `effectivePinnedDay` so clicking a day drills down coherently.
  const scopedTokenSeries = useMemo(() => {
    if (!tokenSeries || !effectivePinnedDay) return tokenSeries;
    return {
      ...tokenSeries,
      rows: tokenSeries.rows.filter((r) => r.bucket === effectivePinnedDay),
      previousRows: [],
      previousStartLabel: null,
      previousEndLabel: null,
    };
  }, [tokenSeries, effectivePinnedDay]);

  const currentRows = useMemo(() => tokenSeries?.rows ?? [], [tokenSeries]);
  const scopedCurrentRows = useMemo(
    () => scopedTokenSeries?.rows ?? [],
    [scopedTokenSeries]
  );
  const scopedPreviousRows = useMemo(
    () => scopedTokenSeries?.previousRows ?? [],
    [scopedTokenSeries]
  );

  const visibleCurrentRows = useMemo(
    () => currentRows.filter((row) => matchesFilter(row, projectFilter)),
    [currentRows, projectFilter]
  );
  const kpiCurrentRows = useMemo(
    () => scopedCurrentRows.filter((row) => matchesFilter(row, projectFilter)),
    [scopedCurrentRows, projectFilter]
  );
  const kpiPreviousRows = useMemo(
    () => scopedPreviousRows.filter((row) => matchesFilter(row, projectFilter)),
    [scopedPreviousRows, projectFilter]
  );

  const filterProjectOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of currentRows) {
      if (row.projectId && !map.has(row.projectId)) {
        map.set(row.projectId, row.projectName);
      }
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1], "zh-CN"));
  }, [currentRows]);

  const coveredProjectCount = useMemo(() => {
    const ids = new Set<string>();
    for (const row of kpiCurrentRows) {
      if (row.projectId) ids.add(row.projectId);
    }
    return ids.size;
  }, [kpiCurrentRows]);

  useEffect(() => {
    if (projectFilter === ALL_PROJECTS || projectFilter === UNASSIGNED) return;
    if (projectFilter.startsWith(UNASSIGNED_BUCKET_PREFIX)) {
      const targetName = projectFilter.slice(UNASSIGNED_BUCKET_PREFIX.length);
      if (!currentRows.some((r) => r.projectId == null && r.projectName === targetName)) {
        setProjectFilter(ALL_PROJECTS);
      }
      return;
    }
    if (!filterProjectOptions.some(([id]) => id === projectFilter)) {
      setProjectFilter(ALL_PROJECTS);
    }
  }, [projectFilter, filterProjectOptions, currentRows]);

  const totals = useMemo(() => {
    const sum = emptyTotals();
    for (const r of kpiCurrentRows) addTotals(sum, rowTotals(r));
    return sum;
  }, [kpiCurrentRows]);

  const prevTotals = useMemo(() => {
    const sum = emptyTotals();
    for (const r of kpiPreviousRows) addTotals(sum, rowTotals(r));
    return sum;
  }, [kpiPreviousRows]);

  const rangeMetric = metricOfTotals(totals, mode);
  const prevMetric = metricOfTotals(prevTotals, mode);
  const hasRealCost = tokenSeries?.activeSource === "cc_switch";
  const rangeCost = useMemo(
    () => resolveRowsCostUsd(kpiCurrentRows, hasRealCost),
    [kpiCurrentRows, hasRealCost]
  );
  const cacheHitRate = calcCacheHitRate(totals);
  const deltaPct =
    !effectivePinnedDay &&
    scopedTokenSeries?.previousStartLabel &&
    prevMetric > 0
      ? ((rangeMetric - prevMetric) / prevMetric) * 100
      : null;

  const toolBreakdown = useMemo(
    () => engineComposition(kpiCurrentRows, mode),
    [kpiCurrentRows, mode]
  );

  const filteredModelSessions = useMemo(() => {
    return (rankings?.sessions ?? []).filter((s) => {
      if (projectFilter === UNASSIGNED || projectFilter.startsWith(UNASSIGNED_BUCKET_PREFIX)) {
        if (!s.isUnassigned && s.projectId != null) return false;
      } else if (projectFilter !== ALL_PROJECTS && s.projectId !== projectFilter) {
        return false;
      }
      if (appFilter !== "all") {
        const eng = (s.engine ?? "").toLowerCase();
        const prov = (s.provider ?? "").toLowerCase();
        if (appFilter === "claude" && eng !== "claude") return false;
        if (appFilter === "codex" && eng !== "codex") return false;
        if (
          appFilter === "antigravity" &&
          eng !== "antigravity" &&
          eng !== "agy" &&
          prov !== "antigravity"
        ) {
          return false;
        }
        if (appFilter === "workbuddy" && eng !== "workbuddy") return false;
      }
      return true;
    });
  }, [rankings, projectFilter, appFilter]);

  const allModelBreakdown = useMemo(
    () => buildModelUsageBreakdown(filteredModelSessions, null),
    [filteredModelSessions]
  );
  const modelBreakdown = useMemo(
    () =>
      expandAllModels
        ? allModelBreakdown
        : buildModelUsageBreakdown(filteredModelSessions, 7),
    [expandAllModels, allModelBreakdown, filteredModelSessions]
  );

  // Full & Top-7 project consumption beside heatmap (follows pinnedDate; keeps ALL projects so user can toggle filter easily)
  const allTopProjects = useMemo(
    () =>
      buildUsageTopProjects({
        tokenSeries: scopedTokenSeries,
        projectFilter: ALL_PROJECTS,
        mode,
        limit: null,
        includeDailySeries: true,
      }),
    [scopedTokenSeries, mode]
  );
  const topProjects = useMemo(() => allTopProjects.slice(0, 7), [allTopProjects]);
  const topMax = topProjects.length > 0 ? Math.max(1, topProjects[0].metricTokens) : 1;

  const buckets = useMemo(() => tokenSeries?.buckets ?? [], [tokenSeries]);
  const bucketMap = useMemo(
    () => buildSeriesBucketMap(visibleCurrentRows),
    [visibleCurrentRows]
  );
  const dailyEngineSeries = useMemo(
    () =>
      granularity === "day"
        ? buildDailyEngineSeries({
            rows: visibleCurrentRows,
            buckets,
            hasRealCost,
            metric: trendMetric,
            mode,
          })
        : { points: [], engines: [], maxValue: 1 },
    [granularity, visibleCurrentRows, buckets, hasRealCost, trendMetric, mode]
  );

  useEffect(() => {
    const el = heatmapScrollRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [tokenSeries?.startLabel, tokenSeries?.endLabel, granularity]);

  const { weeks, monthLabels } = useMemo(() => {
    if (granularity !== "day" || buckets.length === 0) {
      return {
        weeks: [] as (string | null)[][],
        monthLabels: [] as { col: number; label: string }[],
      };
    }
    const firstWeekday = (parseLocalIso(buckets[0]).getDay() + 6) % 7;
    const cells: (string | null)[] = [
      ...Array.from({ length: firstWeekday }, () => null),
      ...buckets,
    ];
    while (cells.length % 7 !== 0) cells.push(null);
    const cols: (string | null)[][] = [];
    for (let i = 0; i < cells.length; i += 7) {
      cols.push(cells.slice(i, i + 7));
    }
    const labels: { col: number; label: string }[] = [];
    let lastMonth = "";
    cols.forEach((col, colIdx) => {
      const firstDate = col.find((c): c is string => c !== null);
      if (!firstDate) return;
      const ym = firstDate.slice(0, 7);
      if (ym !== lastMonth) {
        if (labels.length === 0 || colIdx - labels[labels.length - 1].col >= 2) {
          labels.push({
            col: colIdx,
            label: `${Number(firstDate.slice(5, 7))}月`,
          });
        }
        lastMonth = ym;
      }
    });
    return { weeks: cols, monthLabels: labels };
  }, [granularity, buckets]);

  const hourlyMax = useMemo(() => {
    if (granularity !== "hour") return 1;
    let m = 0;
    for (const b of buckets) {
      const e = bucketMap.get(b);
      if (e) m = Math.max(m, metricOfTotals(e, mode));
    }
    return Math.max(1, m);
  }, [granularity, buckets, bucketMap, mode]);

  const activeBucketKey = hoveredBucket ?? pinnedDate;
  const activeBucket = activeBucketKey ? bucketMap.get(activeBucketKey) ?? null : null;

  // Complete actionable diagnostics list
  const advices = useMemo(() => {
    const cross = buildCrossEngineTopSessions({
      claudeSessions: claudeBoardSessions,
      codexSessions,
      t3Overview,
      projects,
      settings,
      days: spanDays || 7,
      startDate: sharedRange.startDate,
      endDate: sharedRange.endDate,
    });
    const roi = buildProjectRoiRows(report, claudeBoardSessions);
    return generateTokenDiagnostics({
      report,
      claudeSessions: claudeBoardSessions,
      crossSessions: cross,
      roiRows: roi,
      projects,
      rangeLabel: sharedRange.label,
    });
  }, [
    claudeBoardSessions,
    codexSessions,
    t3Overview,
    projects,
    settings,
    spanDays,
    sharedRange.startDate,
    sharedRange.endDate,
    sharedRange.label,
    report,
  ]);

  const handleDiagnosticAction = (action: DiagnosticAction) => {
    if (action.kind === "inspect_project" && action.projectId) {
      onInspectProject?.(action.projectId);
    } else if (action.kind === "open_project_ai" && action.projectId) {
      onOpenProjectTab?.(action.projectId, "ai_profile");
    } else if (action.kind === "open_project_docs" && action.projectId) {
      onOpenProjectTab?.(action.projectId, "docs_memory");
    } else if (action.kind === "focus_t3_thread" && action.t3ThreadId) {
      onOpenT3Thread?.(action.t3ThreadId);
    } else if (action.kind === "open_sessions_radar") {
      onOpenSessionsRadar?.();
    }
  };

  const activeCaliberCount =
    (mode === "billed" ? 1 : 0) +
    (source !== "auto" ? 1 : 0) +
    (projectFilter !== ALL_PROJECTS ? 1 : 0);

  const agySummary = useMemo(
    () => formatAgyQuotaCompact(agyReport),
    [agyReport]
  );

  const legend = legendLabels(mode, granularity);

  const activeProjectLabel = useMemo(() => {
    if (projectFilter === ALL_PROJECTS) return null;
    if (projectFilter === UNASSIGNED) return "未归属 / 历史归档";
    if (projectFilter.startsWith(UNASSIGNED_BUCKET_PREFIX)) {
      return projectFilter.slice(UNASSIGNED_BUCKET_PREFIX.length);
    }
    return (
      filterProjectOptions.find(([id]) => id === projectFilter)?.[1] ?? "单项目"
    );
  }, [projectFilter, filterProjectOptions]);

  const activeBucketCost = useMemo(() => {
    if (!activeBucket) return null;
    const rowsForBucket = visibleCurrentRows.filter(
      (r) => r.bucket === activeBucket.date
    );
    return resolveRowsCostUsd(rowsForBucket, hasRealCost);
  }, [activeBucket, visibleCurrentRows, hasRealCost]);

  return (
    <div
      data-testid="report-usage-view"
      className="mx-auto w-full max-w-[1360px] space-y-5"
    >
      {/* 1. Unified Billing Summary + Engine Share Bar */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
        <div className="flex flex-wrap items-start justify-between gap-4 p-5">
          <div className="grid flex-1 grid-cols-2 gap-6 sm:grid-cols-4">
            <div>
              <div className="text-xs font-medium text-[var(--text-muted)]">
                {mode === "total" ? "总消耗（含缓存）" : "新增消耗（计费）"}
              </div>
              <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-[var(--text-primary)]">
                {kpiCurrentRows.length > 0
                  ? formatTokenCount(rangeMetric)
                  : "0"}
              </div>
              <div className="mt-1 text-xs tabular-nums text-[var(--text-muted)]">
                {effectivePinnedDay
                  ? `单日下钻 ${effectivePinnedDay}`
                  : deltaPct !== null
                  ? `较上期 ${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}%`
                  : tokenSeries?.activeSource === "cc_switch"
                  ? "cc-switch 网关统计"
                  : "本地会话日志"}
              </div>
            </div>

            <div>
              <div className="text-xs font-medium text-[var(--text-muted)]">
                {rangeCost.estimated ? "估算费用" : "实际费用"}
              </div>
              <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-[var(--text-primary)]">
                {kpiCurrentRows.length > 0
                  ? formatCostUsd(rangeCost.usd, rangeCost.estimated)
                  : "$0.00"}
              </div>
              <div className="mt-1 text-xs text-[var(--text-muted)]">
                {rangeCost.estimated ? "含估算费用（按主流模型牌价）" : "网关实计账单"}
              </div>
            </div>

            <div>
              <div className="text-xs font-medium text-[var(--text-muted)]">
                Prompt 缓存命中
              </div>
              <div
                className={`mt-1.5 text-2xl font-semibold tracking-tight tabular-nums ${
                  cacheHitRate !== null &&
                  totals.messages >= 5 &&
                  cacheHitRate < 0.5
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-[var(--text-primary)]"
                }`}
              >
                {cacheHitRate !== null
                  ? `${(cacheHitRate * 100).toFixed(1)}%`
                  : "—"}
              </div>
              <div className="mt-1 text-xs tabular-nums text-[var(--text-muted)]">
                缓存读取 {formatTokenCount(totals.cacheReadTokens)}
              </div>
            </div>

            <div>
              <div className="text-xs font-medium text-[var(--text-muted)]">
                请求次数
              </div>
              <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums text-[var(--text-primary)]">
                {totals.messages.toLocaleString()}
              </div>
              <div className="mt-1 text-xs tabular-nums text-[var(--text-muted)]">
                覆盖 {coveredProjectCount} 个项目
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {activeProjectLabel && (
              <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)]">
                {activeProjectLabel}
                <button
                  type="button"
                  onClick={() => setProjectFilter(ALL_PROJECTS)}
                  className="rounded p-0.5 hover:bg-black/10 dark:hover:bg-white/10"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}

            <div className="relative" ref={settingsRef}>
              <button
                type="button"
                data-testid="usage-caliber-btn"
                onClick={() => setSettingsOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  activeCaliberCount > 0 || settingsOpen
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                口径与筛选
                {activeCaliberCount > 0 && (
                  <span className="font-mono text-[10.5px]">
                    {activeCaliberCount}
                  </span>
                )}
              </button>

              {settingsOpen && (
                <div className="absolute right-0 z-30 mt-1.5 w-64 space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--surface-elevated)] p-3.5 text-xs shadow-xl">
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                      统计口径
                    </div>
                    <div className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                      <button
                        type="button"
                        onClick={() => onChangeMode("total")}
                        className={`rounded-md py-1 font-medium transition ${
                          mode === "total"
                            ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                            : "text-[var(--text-muted)]"
                        }`}
                      >
                        含缓存总量
                      </button>
                      <button
                        type="button"
                        onClick={() => onChangeMode("billed")}
                        className={`rounded-md py-1 font-medium transition ${
                          mode === "billed"
                            ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                            : "text-[var(--text-muted)]"
                        }`}
                      >
                        仅新增计费
                      </button>
                    </div>
                  </div>

                  {tokenSeries?.ccSwitchAvailable && (
                    <div>
                      <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                        数据来源
                      </div>
                      <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5">
                        {(
                          [
                            ["auto", "自动"],
                            ["cc_switch", "cc-switch"],
                            ["claude_jsonl", "本地日志"],
                          ] as const
                        ).map(([val, label]) => (
                          <button
                            key={val}
                            type="button"
                            onClick={() => onChangeSource(val)}
                            className={`rounded-md py-1 font-medium transition ${
                              source === val
                                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                                : "text-[var(--text-muted)]"
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div>
                    <div className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                      按项目筛选
                    </div>
                    <select
                      aria-label="按项目筛选用量"
                      value={projectFilter}
                      onChange={(e) => setProjectFilter(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                    >
                      <option value={ALL_PROJECTS}>全部项目</option>
                      <option value={UNASSIGNED}>未归属 / 历史归档</option>
                      {filterProjectOptions.map(([id, name]) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {activeCaliberCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onChangeMode("total");
                        onChangeSource("auto");
                        setProjectFilter(ALL_PROJECTS);
                      }}
                      className="w-full rounded-lg border border-[var(--border-hairline)] py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    >
                      恢复默认口径
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {(visibleCurrentRows.length > 0 || appFilter !== "all" || modelBreakdown.length > 0) && (
          <div className="border-t border-[var(--border-hairline)] px-5 py-3.5">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                <button
                  type="button"
                  data-testid="usage-share-engine"
                  onClick={() => setShareLens("engine")}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                    shareLens === "engine"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  按引擎
                </button>
                <button
                  type="button"
                  data-testid="usage-share-model"
                  onClick={() => setShareLens("model")}
                  className={`rounded-md px-2.5 py-0.5 font-medium transition ${
                    shareLens === "model"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  按模型
                </button>
              </div>
              <span className="text-[11px] text-[var(--text-muted)]">
                {shareLens === "engine"
                  ? "点击圆环或引擎名筛选，再次点击取消"
                  : "按跨引擎会话遥测家族归并 · 点击模型下钻会话榜"}
              </span>
            </div>

            {shareLens === "engine" ? (
              <div className="grid items-center gap-5 lg:grid-cols-2">
                <div className="min-w-0">
                  <DonutChart label="引擎算力占比" data={toolBreakdown} formatValue={formatTokenCount}
                    sublabel={mode === "total" ? "总 Token" : "新增 Token"}
                    activeKey={highlightT3 ? "t3" : appFilter}
                    onSelect={key => {
                      setHighlightT3(key === "t3" && !highlightT3);
                      if (key !== "t3") onChangeAppFilter(appFilter === key ? "all" : key);
                    }} />
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>T3 的 Antigravity 用量已计入 AGY，仅有上下文快照的线程不计入消耗。</span>
                    {appFilter !== "all" && (
                      <button type="button" onClick={() => onChangeAppFilter("all")}
                        className="font-medium text-[var(--accent)] hover:underline">显示全部引擎</button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-4 lg:border-l lg:border-[var(--border-hairline)] lg:pl-5">
                  <div className="min-w-44 flex-1">
                    <h3 className="mb-1 text-xs font-medium text-[var(--text-primary)]">Token 构成 · 含缓存</h3>
                    <StackedBar label="Token 构成" data={tokenComposition(totals)} legend />
                  </div>
                  <DonutChart label="缓存命中率" size={104} sublabel="命中率" legend={false}
                    center={cacheHitRate === null ? "—" : `${(cacheHitRate * 100).toFixed(1)}%`}
                    data={[
                      { key: "hit", label: "缓存读取", value: totals.cacheReadTokens, color: CHART_PALETTE[1] },
                      { key: "miss", label: "输入及缓存写入", value: totals.inputTokens + totals.cacheCreationTokens, color: "var(--border-strong)" },
                    ]} />
                </div>
              </div>
            ) : modelBreakdown.length > 0 ? (
              <>
                <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                  {modelBreakdown.map((m) => (
                    <button
                      key={m.family}
                      type="button"
                      onClick={() =>
                        onJumpToSessionRankings?.(m.searchTerm || undefined)
                      }
                      style={{
                        width: `${Math.max(m.pct, 1.5)}%`,
                        backgroundColor: m.color,
                      }}
                      title={`${m.family} · ${formatTokenCount(m.tokens)} (${m.pct.toFixed(
                        1
                      )}%) · ${m.sessions} 会话`}
                      className="h-full opacity-90 transition-opacity hover:opacity-100"
                    />
                  ))}
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
                  {modelBreakdown.map((m) => (
                    <button
                      key={m.family}
                      type="button"
                      onClick={() =>
                        onJumpToSessionRankings?.(m.searchTerm || undefined)
                      }
                      className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: m.color }}
                      />
                      <span className="font-medium text-[var(--text-primary)]">
                        {m.family}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {m.pct.toFixed(0)}% · {formatTokenCount(m.tokens)} ·{" "}
                        {m.sessions} 会话
                        {m.tokensPerTurn !== null && m.tokensPerTurn > 0
                          ? ` · 均 ${formatTokenCount(m.tokensPerTurn)}/轮`
                          : ""}
                      </span>
                    </button>
                  ))}
                  {allModelBreakdown.length > 7 && (
                    <button
                      type="button"
                      onClick={() => setExpandAllModels((v) => !v)}
                      className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                    >
                      {expandAllModels
                        ? "收起长尾模型"
                        : `展开全部 (${allModelBreakdown.length})`}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="text-xs text-[var(--text-muted)]">
                当前时间范围暂无带模型标注的会话遥测
              </div>
            )}
          </div>
        )}
      </section>

      {/* 2. Side-by-Side: Heatmap / 24h Chart + Interval Top Projects */}
      <section className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Left: Heatmap / Hourly Chart */}
        <div
          data-testid="usage-activity-visual"
          className="flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 xl:col-span-7"
        >
          <div>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2.5">
                <h2 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {granularity === "hour"
                    ? "今日按小时消耗"
                    : visualMode === "trend"
                    ? "每日分引擎趋势"
                    : "消耗热力分布"}
                </h2>
                {tokenSeries && (
                  <span className="font-mono text-xs text-[var(--text-muted)]">
                    {tokenSeries.startLabel} ~ {tokenSeries.endLabel}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {granularity === "day" && (
                  <>
                    {visualMode === "trend" && (
                      <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[10.5px]">
                        <button
                          type="button"
                          onClick={() => setTrendMetric("cost")}
                          className={`rounded px-1.5 py-0.5 font-medium transition ${
                            trendMetric === "cost"
                              ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          费用 $
                        </button>
                        <button
                          type="button"
                          onClick={() => setTrendMetric("tokens")}
                          className={`rounded px-1.5 py-0.5 font-medium transition ${
                            trendMetric === "tokens"
                              ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          用量
                        </button>
                      </div>
                    )}
                    <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[10.5px]">
                      <button
                        type="button"
                        data-testid="usage-visual-heatmap"
                        onClick={() => setVisualMode("heatmap")}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          visualMode === "heatmap"
                            ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        热力图
                      </button>
                      <button
                        type="button"
                        data-testid="usage-visual-trend"
                        onClick={() => setVisualMode("trend")}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          visualMode === "trend"
                            ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        每日趋势
                      </button>
                    </div>
                  </>
                )}

                {(granularity === "hour" || visualMode === "heatmap") && (
                  <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                    <span>少</span>
                    {[0, 1, 2, 3, 4].map((lv) => (
                      <span
                        key={lv}
                        title={legend[lv]}
                        className={`h-2.5 w-2.5 rounded-[2px] ${LEVEL_CLASS[lv]}`}
                      />
                    ))}
                    <span>多</span>
                  </div>
                )}
              </div>
            </div>

            {tokenSeriesLoading && !tokenSeries ? (
              <div className="h-36 animate-pulse rounded-lg bg-[var(--surface-subtle)]/70" />
            ) : granularity === "day" && visualMode === "trend" ? (
              <StackedDailyBar
                points={dailyEngineSeries.points}
                engines={dailyEngineSeries.engines}
                maxValue={dailyEngineSeries.maxValue}
                metric={trendMetric}
                pinnedBucket={effectivePinnedDay}
                onSelectBucket={(b) => {
                  if (isIsoDate(b)) onSelectDate(b);
                }}
              />
            ) : granularity === "hour" ? (
              <div
                className="select-none"
                onMouseLeave={() => setHoveredBucket(null)}
              >
                <div className="flex h-36 items-end gap-1.5">
                  {buckets.map((bucket) => {
                    const entry = bucketMap.get(bucket);
                    const val = entry ? metricOfTotals(entry, mode) : 0;
                    const pct =
                      val > 0
                        ? Math.max(6, Math.round((val / hourlyMax) * 100))
                        : 4;
                    const lv = entry ? levelFor(val, mode, "hour") : 0;
                    const hourLabel = bucket.slice(11, 13);
                    return (
                      <button
                        key={bucket}
                        type="button"
                        onMouseEnter={() => setHoveredBucket(bucket)}
                        onClick={() => {
                          const d = bucket.slice(0, 10);
                          if (isIsoDate(d)) onSelectDate(d);
                        }}
                        className="group flex h-full flex-1 flex-col items-center justify-end gap-1.5"
                        title={
                          entry
                            ? `${bucket} · ${formatTokenCount(val)} (${entry.messages} 次)`
                            : `${bucket} · 无记录`
                        }
                      >
                        <div
                          className={`w-full rounded-t-sm transition-all ${LEVEL_CLASS[lv]} group-hover:brightness-110`}
                          style={{ height: `${pct}%` }}
                        />
                        <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                          {Number(hourLabel) % 3 === 0 ? hourLabel : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div
                ref={heatmapScrollRef}
                className="overflow-x-auto pb-1 select-none"
                onMouseLeave={() => setHoveredBucket(null)}
              >
                <div className="inline-flex flex-col gap-1.5">
                  <div className="relative ml-7 h-4 text-[10.5px] text-[var(--text-muted)]">
                    {monthLabels.map((m) => (
                      <span
                        key={`${m.col}-${m.label}`}
                        style={{ left: `${m.col * 16}px` }}
                        className="absolute top-0 whitespace-nowrap"
                      >
                        {m.label}
                      </span>
                    ))}
                  </div>

                  <div className="flex gap-1.5">
                    <div className="flex w-5 flex-col justify-between py-0.5 text-right text-[10px] text-[var(--text-muted)]">
                      <span>一</span>
                      <span>三</span>
                      <span>五</span>
                      <span>日</span>
                    </div>

                    <div className="flex gap-1">
                      {weeks.map((week, wIdx) => (
                        <div key={wIdx} className="flex flex-col gap-1">
                          {week.map((date, dIdx) => {
                            if (!date) {
                              return (
                                <span
                                  key={`empty-${wIdx}-${dIdx}`}
                                  className="h-3 w-3"
                                />
                              );
                            }
                            const entry = bucketMap.get(date);
                            const val = entry ? metricOfTotals(entry, mode) : 0;
                            const lv = entry ? levelFor(val, mode, "day") : 0;
                            const isPinned = pinnedDate === date;
                            return (
                              <button
                                key={date}
                                type="button"
                                onMouseEnter={() => setHoveredBucket(date)}
                                onClick={() => onSelectDate(date)}
                                title={
                                  entry
                                    ? `${date} · ${formatTokenCount(val)} (${entry.messages} 次)`
                                    : `${date} · 无记录`
                                }
                                className={`h-3 w-3 rounded-[2.5px] transition ${LEVEL_CLASS[lv]} ${
                                  isPinned
                                    ? "ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--surface-panel)]"
                                    : "hover:scale-110"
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
            )}
          </div>

          {(granularity === "hour" || visualMode === "heatmap") && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3 text-xs text-[var(--text-muted)]">
              {activeBucketKey && activeBucket ? (
                <>
                  <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {activeBucketKey}
                    </span>
                    <span className="text-[var(--text-secondary)]">
                      {formatTokenCount(metricOfTotals(activeBucket, mode))}
                    </span>
                    <span>
                      {activeBucketCost
                        ? formatCostUsd(
                            activeBucketCost.usd,
                            activeBucketCost.estimated
                          )
                        : "$0.00"}
                    </span>
                    <span>{activeBucket.messages} 次</span>
                  </div>
                  <div className="truncate text-[11px]">
                    {[...activeBucket.projects]
                      .sort(
                        (a, b) => metricOfTotals(b, mode) - metricOfTotals(a, mode)
                      )
                      .slice(0, 3)
                      .map(
                        (p) =>
                          `${p.projectName} (${formatTokenCount(
                            metricOfTotals(p, mode)
                          )})`
                      )
                      .join(" · ")}
                  </div>
                </>
              ) : (
                <span>悬浮看单日明细 · 点击格子可联动全页下钻</span>
              )}
            </div>
          )}
        </div>

        {/* Right: Interval Top Consuming Projects (with Cache Hit & Cost + Heatmap Funnel Filter) */}
        <div
          data-testid="usage-top-projects"
          className="flex flex-col rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 xl:col-span-5"
        >
          <div className="mb-3.5 flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <h2 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
                区间消耗 Top 项目
              </h2>
              {allTopProjects.length > 0 && (
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {allTopProjects.length}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2.5">
              <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
                缓存命中 · 费用 · 用量
              </span>
              {allTopProjects.length > 0 && (
                <button
                  type="button"
                  data-testid="usage-full-ranking-btn"
                  onClick={() => setFullRankingOpen(true)}
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
                >
                  完整榜 ({allTopProjects.length})
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {topProjects.length === 0 ? (
            <div className="flex flex-1 items-center justify-center py-8 text-xs text-[var(--text-muted)]">
              所选范围内无项目消耗记录
            </div>
          ) : (
            <div className="space-y-2.5 text-xs">
              {topProjects.map((p) => {
                const pct = Math.max(4, Math.round((p.metricTokens / topMax) * 100));
                const filterKey =
                  p.projectId ?? unassignedBucketFilterKey(p.projectName);
                const isFiltered = projectFilter === filterKey;
                const lowHit =
                  p.cacheHitRate !== null &&
                  p.messages >= 5 &&
                  p.cacheHitRate < 0.5;
                return (
                  <div key={p.projectId ?? p.projectName} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        disabled={!p.projectId}
                        onClick={() => p.projectId && onInspectProject?.(p.projectId)}
                        className={`min-w-0 truncate text-left font-medium transition ${
                          p.projectId
                            ? "text-[var(--text-primary)] hover:text-[var(--accent)]"
                            : "cursor-default text-[var(--text-secondary)]"
                        }`}
                      >
                        {p.projectName}
                      </button>

                      <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                        {p.cacheHitRate !== null && (
                          <span
                            className={
                              lowHit
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-[var(--text-muted)]"
                            }
                            title="Prompt Cache 命中率"
                          >
                            {Math.round(p.cacheHitRate * 100)}%
                          </span>
                        )}
                        <span className="text-[var(--text-secondary)]">
                          {formatCostUsd(p.costUsd, p.costEstimated)}
                        </span>
                        <span className="w-12 text-right font-medium text-[var(--text-primary)]">
                          {formatTokenCount(p.metricTokens)}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setProjectFilter(
                              isFiltered ? ALL_PROJECTS : filterKey
                            )
                          }
                          title={
                            isFiltered
                              ? "取消按此项目筛选热力图"
                              : `仅看「${p.projectName}」的热力走势`
                          }
                          className={`rounded p-1 transition ${
                            isFiltered
                              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <Filter className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                      <div
                        className="h-full rounded-full bg-[var(--heat-2)] transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
              {allTopProjects.length > topProjects.length && (
                <button
                  type="button"
                  onClick={() => setFullRankingOpen(true)}
                  className="mt-1 flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-[var(--border-hairline)] py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  查看剩余 {allTopProjects.length - topProjects.length} 个项目（完整榜）
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 3. Complete Actionable Diagnostics & Cost-Saving Advice */}
      <section
        data-testid="usage-diagnostics-section"
        className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5"
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
              行动型效能诊断与省流建议
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              基于当前区间会话上下文、缓存命中与项目投入自动识别
            </p>
          </div>
          {onJumpToSessionRankings && (
            <button
              type="button"
              onClick={() => onJumpToSessionRankings()}
              className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
            >
              去排行榜查看完整会话账单
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {diagLoading && advices.length === 0 ? (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {[0, 1].map((i) => (
              <div
                key={i}
                className="h-24 animate-pulse rounded-lg bg-[var(--surface-subtle)]/60"
              />
            ))}
          </div>
        ) : advices.length === 0 ? (
          <div className="flex items-center gap-2 rounded-lg border border-dashed border-[var(--border-hairline)] px-4 py-4 text-xs text-[var(--text-muted)]">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500/80" />
            <span>
              当前时间区间（{sharedRange.label}）未发现高耗膨胀或缓存异常，整体效率良好。
            </span>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {advices.map((a) => (
              <div
                key={a.id}
                className="flex flex-col justify-between gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 p-4 text-xs"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                      {a.severity === "high" ? (
                        <Flame className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                      ) : a.severity === "medium" ? (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                      )}
                      <span>{a.title}</span>
                    </div>
                    <span className="shrink-0 rounded-md bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                      {a.metricBadge}
                    </span>
                  </div>
                  <p className="mt-1.5 leading-relaxed text-[var(--text-secondary)]">
                    {a.detail}
                  </p>
                </div>
                {a.action && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => handleDiagnosticAction(a.action!)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                    >
                      {a.action.label}
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 4. Compact 1-Line AGY Quota Strip */}
      {enabledAiEngines.includes("agy") && (
        <section
          data-testid="usage-agy-quota-strip"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-3 text-xs"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 font-medium text-[var(--text-primary)]">
              Antigravity 配额
            </span>
            {agyReport?.binaryVersion && (
              <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                v{agyReport.binaryVersion}
              </span>
            )}
            <span className="truncate text-[var(--text-secondary)]">
              {agyLoading && !agyReport ? "正在获取配额..." : agySummary.text}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {agyReport?.available && !agyReport.signedIn && (
              <button
                type="button"
                onClick={() =>
                  void api
                    .openAgyLoginTerminal()
                    .then(() =>
                      onToast("已打开终端运行 agy，登录后点击刷新配额", "info")
                    )
                    .catch((e) => onToast(`打开失败: ${String(e)}`, "error"))
                }
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)]"
              >
                <Terminal className="h-3 w-3" />
                登录 agy
              </button>
            )}
            <button
              type="button"
              disabled={agyLoading}
              onClick={() => void loadAgyQuota()}
              title="刷新 Antigravity 配额"
              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${agyLoading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </section>
      )}

      <UsageFullRankingModal
        open={fullRankingOpen}
        items={allTopProjects}
        buckets={buckets}
        rangeLabel={
          effectivePinnedDay
            ? `单日 ${effectivePinnedDay}`
            : sharedRange.label
        }
        mode={mode}
        projectFilter={projectFilter}
        onClose={() => setFullRankingOpen(false)}
        onFilterProject={(fk) => setProjectFilter(fk)}
        onInspectProject={onInspectProject}
      />
    </div>
  );
}
