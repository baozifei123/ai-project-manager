import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  Info,
  Pin,
  RefreshCw,
  Table2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  ALL_PROJECTS,
  APP_FILTER_LABELS,
  LEVEL_CLASS,
  SERIES_PRESET_LABELS,
  SERIES_PRESET_ORDER,
  UNASSIGNED,
  addDaysIso,
  addTotals,
  buildDayMap,
  buildSeriesBucketMap,
  calcCacheHitRate,
  dayCount,
  emptyTotals,
  formatCostUsd,
  formatTokenCount,
  isIsoDate,
  legendLabels,
  levelFor,
  matchesFilter,
  metricOfTotals,
  parseLocalIso,
  presetRange,
  resolveCostUsd,
  rowTotals,
  todayIso,
  type MetricMode,
  type ProjectAggregate,
} from "../lib/tokenHeatmap";
import type { InsightsDateRange } from "../lib/tokenDiagnostics";
import type {
  TokenSeriesAppFilter,
  TokenSeriesPreset,
  TokenSeriesSource,
  TokenUsageSeriesOverview,
} from "../types";

export { buildDayMap, formatTokenCount, legendLabels, levelFor, presetRange };

export interface TokenSummaryInfo {
  totalTokens: number;
  presetLabel: string;
  activeSource: "cc_switch" | "claude_jsonl";
  hasRecords: boolean;
}

const TOOL_ORDER: TokenSeriesAppFilter[] = [
  "claude",
  "codex",
  "antigravity",
  "workbuddy",
  "other",
];

const TOOL_COLORS: Record<string, string> = {
  claude: "#0284c7",
  codex: "#d97706",
  antigravity: "#10b981",
  workbuddy: "#8b5cf6",
  other: "#0d9488",
};

const COLLAPSE_STORAGE_KEY = "ai-pm-today-heatmap-collapsed-v1";
const PREFS_STORAGE_KEY = "ai-pm-token-heatmap-prefs-v3";

interface HeatmapPrefs {
  preset: TokenSeriesPreset;
  customStart: string;
  customEnd: string;
  mode: MetricMode;
  source: TokenSeriesSource;
  appFilter: TokenSeriesAppFilter;
}

function defaultPrefs(): HeatmapPrefs {
  const today = todayIso();
  return {
    preset: "30d",
    customStart: addDaysIso(today, -29),
    customEnd: today,
    mode: "total",
    source: "auto",
    appFilter: "all",
  };
}

function restorePrefs(): HeatmapPrefs {
  const def = defaultPrefs();
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw) as Partial<HeatmapPrefs>;
    const today = todayIso();
    const preset: TokenSeriesPreset =
      p.preset && SERIES_PRESET_ORDER.includes(p.preset) ? p.preset : def.preset;
    const customStart =
      typeof p.customStart === "string" &&
      isIsoDate(p.customStart) &&
      p.customStart <= today
        ? p.customStart
        : def.customStart;
    const customEnd =
      typeof p.customEnd === "string" &&
      isIsoDate(p.customEnd) &&
      p.customEnd <= today &&
      p.customEnd >= customStart
        ? p.customEnd
        : today;
    const mode: MetricMode = p.mode === "billed" ? "billed" : "total";
    const source: TokenSeriesSource =
      p.source === "cc_switch" || p.source === "claude_jsonl" ? p.source : "auto";
    const appFilter: TokenSeriesAppFilter =
      p.appFilter === "claude" ||
      p.appFilter === "codex" ||
      p.appFilter === "antigravity" ||
      p.appFilter === "workbuddy" ||
      p.appFilter === "other"
        ? p.appFilter
        : "all";
    return { preset, customStart, customEnd, mode, source, appFilter };
  } catch {
    return def;
  }
}

function formatHourShort(bucket: string): string {
  // "YYYY-MM-DD HH:00" -> "HH"
  return bucket.slice(11, 13);
}

export function TokenHeatmapCard({
  onOpenProject,
  onSummaryChange,
  onEffectiveRangeChange,
  clearPinnedDayNonce,
  syncedRange,
  hideLocalRangeControls = false,
  refreshNonce = 0,
}: {
  onOpenProject: (id: string) => void;
  onSummaryChange?: (summary: TokenSummaryInfo | null) => void;
  onEffectiveRangeChange?: (range: InsightsDateRange) => void;
  clearPinnedDayNonce?: number;
  syncedRange?: InsightsDateRange;
  hideLocalRangeControls?: boolean;
  refreshNonce?: number;
}) {
  const [prefs, setPrefs] = useState<HeatmapPrefs>(restorePrefs);
  const [data, setData] = useState<TokenUsageSeriesOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string>(ALL_PROJECTS);
  const [hoveredBucket, setHoveredBucket] = useState<string | null>(null);
  const [pinnedBucket, setPinnedBucket] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(COLLAPSE_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const requestIdRef = useRef(0);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);

  // When controlled by ReportPage's unified top-bar range, derive query range directly from `syncedRange`
  // (ignoring pinned single-day so clicking a cell highlights & pins that day without collapsing the heatmap).
  const effectiveQueryPrefs = useMemo<HeatmapPrefs>(() => {
    if (!syncedRange) return prefs;
    const today = todayIso();
    if (syncedRange.isPinnedDay) {
      return prefs;
    }
    if (syncedRange.preset === "today") {
      return { ...prefs, preset: "today", customStart: today, customEnd: today };
    }
    if (syncedRange.preset === "14d") {
      return { ...prefs, preset: "14d", customStart: addDaysIso(today, -13), customEnd: today };
    }
    if (syncedRange.preset === "30d") {
      return { ...prefs, preset: "30d", customStart: addDaysIso(today, -29), customEnd: today };
    }
    if (syncedRange.preset === "all" || syncedRange.startDate === "all") {
      return { ...prefs, preset: "all", customStart: prefs.customStart, customEnd: today };
    }
    const cs = isIsoDate(syncedRange.startDate) ? syncedRange.startDate : prefs.customStart;
    const ce = isIsoDate(syncedRange.endDate) ? syncedRange.endDate : today;
    return {
      ...prefs,
      preset: "custom",
      customStart: cs,
      customEnd: ce >= cs ? ce : cs,
    };
  }, [syncedRange, prefs]);

  const loadUsage = useCallback(async (next: HeatmapPrefs) => {
    const reqId = requestIdRef.current + 1;
    requestIdRef.current = reqId;
    setLoading(true);
    setError(null);
    try {
      const overview = await api.getTokenUsageSeries({
        preset: next.preset,
        startDate: next.preset === "custom" ? next.customStart : null,
        endDate: next.preset === "custom" ? next.customEnd : null,
        source: next.source,
        appFilter: next.appFilter,
      });
      if (requestIdRef.current !== reqId) return;
      setData(overview);
    } catch (err) {
      if (requestIdRef.current !== reqId) return;
      setError(String(err));
    } finally {
      if (requestIdRef.current === reqId) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsage(effectiveQueryPrefs);
  }, [
    effectiveQueryPrefs.preset,
    effectiveQueryPrefs.customStart,
    effectiveQueryPrefs.customEnd,
    effectiveQueryPrefs.source,
    effectiveQueryPrefs.appFilter,
    refreshNonce,
    loadUsage,
  ]);

  useEffect(() => {
    if (syncedRange) return;
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {}
  }, [prefs, syncedRange]);

  const granularity =
    data?.granularity ??
    (effectiveQueryPrefs.preset === "today" || effectiveQueryPrefs.preset === "24h"
      ? "hour"
      : "day");
  const mode = prefs.mode;

  useEffect(() => {
    const el = gridScrollRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [data?.startLabel, data?.endLabel, granularity, collapsed]);

  const currentRows = useMemo(() => data?.rows ?? [], [data]);
  const previousRows = useMemo(() => data?.previousRows ?? [], [data]);

  const visibleCurrentRows = useMemo(
    () => currentRows.filter((row) => matchesFilter(row, projectFilter)),
    [currentRows, projectFilter]
  );
  const visiblePreviousRows = useMemo(
    () => previousRows.filter((row) => matchesFilter(row, projectFilter)),
    [previousRows, projectFilter]
  );

  const filterOptions = useMemo(() => {
    const projects = new Map<string, string>();
    let hasUnassigned = false;
    for (const row of currentRows) {
      if (row.projectId == null) hasUnassigned = true;
      else if (!projects.has(row.projectId)) {
        projects.set(row.projectId, row.projectName);
      }
    }
    return {
      projects: [...projects.entries()].sort((a, b) =>
        a[1].localeCompare(b[1], "zh-CN")
      ),
      hasUnassigned,
    };
  }, [currentRows]);

  useEffect(() => {
    if (projectFilter === ALL_PROJECTS || projectFilter === UNASSIGNED) return;
    if (!filterOptions.projects.some(([id]) => id === projectFilter)) {
      setProjectFilter(ALL_PROJECTS);
    }
  }, [projectFilter, filterOptions]);

  const bucketMap = useMemo(
    () => buildSeriesBucketMap(visibleCurrentRows),
    [visibleCurrentRows]
  );

  const buckets = useMemo(() => data?.buckets ?? [], [data]);

  // Day-level calendar layout (only used when granularity === "day")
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
    const columns: (string | null)[][] = [];
    for (let i = 0; i < cells.length; i += 7) {
      columns.push(cells.slice(i, i + 7));
    }
    const labels: { col: number; label: string }[] = [];
    let lastMonth = "";
    columns.forEach((column, colIdx) => {
      const firstDate = column.find((cell): cell is string => cell !== null);
      if (!firstDate) return;
      const yearMonth = firstDate.slice(0, 7);
      if (yearMonth !== lastMonth) {
        if (
          labels.length === 0 ||
          colIdx - labels[labels.length - 1].col >= 2
        ) {
          labels.push({
            col: colIdx,
            label: `${Number(firstDate.slice(5, 7))}月`,
          });
        }
        lastMonth = yearMonth;
      }
    });
    return { weeks: columns, monthLabels: labels };
  }, [granularity, buckets]);

  // Hourly bar max for 24h / today mode
  const hourlyMax = useMemo(() => {
    if (granularity !== "hour") return 1;
    let m = 0;
    for (const b of buckets) {
      const entry = bucketMap.get(b);
      if (entry) m = Math.max(m, metricOfTotals(entry, mode));
    }
    return Math.max(1, m);
  }, [granularity, buckets, bucketMap, mode]);

  const totals = useMemo(() => {
    const sum = emptyTotals();
    for (const row of visibleCurrentRows) addTotals(sum, rowTotals(row));
    return sum;
  }, [visibleCurrentRows]);

  const previousTotals = useMemo(() => {
    const sum = emptyTotals();
    for (const row of visiblePreviousRows) addTotals(sum, rowTotals(row));
    return sum;
  }, [visiblePreviousRows]);

  const rangeMetric = metricOfTotals(totals, mode);
  const previousMetric = metricOfTotals(previousTotals, mode);
  const hasRangeRecords = visibleCurrentRows.length > 0;
  const hasPreviousPeriod = Boolean(data?.previousStartLabel);
  const hasPreviousRecords = visiblePreviousRows.length > 0;
  const recordedBuckets = bucketMap.size;
  const totalBuckets = Math.max(1, buckets.length);
  const cacheHitRate = calcCacheHitRate(totals);
  const hasRealCost = data?.activeSource === "cc_switch";
  const rangeCost = resolveCostUsd(totals, hasRealCost);

  const topProjects = useMemo(() => {
    const map = new Map<string, ProjectAggregate>();
    for (const row of visibleCurrentRows) {
      const key = row.projectId ?? `unassigned:${row.projectName}`;
      let project = map.get(key);
      if (!project) {
        project = {
          projectId: row.projectId,
          projectName: row.projectName,
          isRollup: row.isRollup,
          ...emptyTotals(),
        };
        map.set(key, project);
      }
      addTotals(project, rowTotals(row));
    }
    return [...map.values()]
      .sort((a, b) => metricOfTotals(b, mode) - metricOfTotals(a, mode))
      .slice(0, 5);
  }, [visibleCurrentRows, mode]);

  const topMax = topProjects.length
    ? Math.max(1, metricOfTotals(topProjects[0], mode))
    : 1;

  const latestRecordedBucket = useMemo(() => {
    let latest: string | null = null;
    for (const b of bucketMap.keys()) {
      if (!latest || b > latest) latest = b;
    }
    return latest;
  }, [bucketMap]);

  const detailBucket = pinnedBucket ?? hoveredBucket ?? latestRecordedBucket;
  const detailEntry = detailBucket ? bucketMap.get(detailBucket) ?? null : null;
  const detailProjects = useMemo(() => {
    if (!detailEntry) return [];
    return [...detailEntry.projects]
      .sort((a, b) => metricOfTotals(b, mode) - metricOfTotals(a, mode))
      .slice(0, 6);
  }, [detailEntry, mode]);
  const detailMax = detailProjects.length
    ? Math.max(1, metricOfTotals(detailProjects[0], mode))
    : 1;

  const missingBuckets = Math.max(0, buckets.length - recordedBuckets);

  const coverageNotices = useMemo(() => {
    if (!data) return [];
    const notices: string[] = [];
    const c = data.coverage;
    if (!c.sourceExists) {
      notices.push(
        "未找到本地统计数据源（~/.claude/projects），空白不代表零消耗。"
      );
    }
    if (c.failedFiles > 0) {
      notices.push(`${c.failedFiles} 个日志读取失败，统计可能不完整。`);
    }
    if (c.changingFiles > 0) {
      notices.push(`${c.changingFiles} 个日志在读取时仍在写入，刷新可补齐。`);
    }
    if (c.malformedUsageLines > 0) {
      notices.push(`${c.malformedUsageLines} 行 usage 无法解析，已跳过。`);
    }
    if (data.activeSource === "cc_switch" && currentRows.some((r) => r.isRollup)) {
      notices.push(
        "含 cc-switch 历史按日归档（usage_daily_rollups），归档期不含项目路径维度，归入「历史归档（未分项目）」。"
      );
    }
    return notices;
  }, [data, currentRows]);

  const toggleCollapsed = () => {
    setCollapsed((cur) => {
      const next = !cur;
      try {
        window.localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  const applyPreset = (preset: TokenSeriesPreset) => {
    setPinnedBucket(null);
    setHoveredBucket(null);
    setPrefs((prev) => {
      if (preset === "custom") {
        const start =
          data && data.granularity === "day" && isIsoDate(data.startLabel)
            ? data.startLabel
            : prev.customStart;
        const end =
          data && data.granularity === "day" && isIsoDate(data.endLabel)
            ? data.endLabel
            : prev.customEnd;
        return { ...prev, preset: "custom", customStart: start, customEnd: end };
      }
      return { ...prev, preset };
    });
  };

  const shiftCustomRange = (direction: -1 | 1) => {
    if (!data || data.granularity !== "day") return;
    if (!isIsoDate(data.startLabel) || !isIsoDate(data.endLabel)) return;
    setPinnedBucket(null);
    const span = dayCount(data.startLabel, data.endLabel);
    let nextEnd = addDaysIso(data.endLabel, direction * span);
    const now = todayIso();
    if (nextEnd > now) nextEnd = now;
    const nextStart = addDaysIso(nextEnd, -(span - 1));
    setPrefs((prev) => ({
      ...prev,
      preset: "custom",
      customStart: nextStart,
      customEnd: nextEnd,
    }));
  };

  const toggleProjectFilter = (projectId: string | null) => {
    const target = projectId ?? UNASSIGNED;
    setPinnedBucket(null);
    setProjectFilter((cur) => (cur === target ? ALL_PROJECTS : target));
  };

  const canShiftDays =
    granularity === "day" &&
    prefs.preset !== "all" &&
    Boolean(data && isIsoDate(data.startLabel) && isIsoDate(data.endLabel));
  const atToday = !data || data.endLabel >= todayIso();

  const headerSubtitle =
    prefs.preset === "custom"
      ? `${prefs.customStart} ~ ${prefs.customEnd}`
      : SERIES_PRESET_LABELS[prefs.preset];

  const lastEmittedRangeKeyRef = useRef<string>("");

  useEffect(() => {
    if (!clearPinnedDayNonce) return;
    setPinnedBucket(null);
    lastEmittedRangeKeyRef.current = "";
  }, [clearPinnedDayNonce]);

  const effectiveRange = useMemo<InsightsDateRange>(() => {
    const today = todayIso();
    if (pinnedBucket) {
      const day = pinnedBucket.slice(0, 10);
      if (isIsoDate(day)) {
        return {
          startDate: day,
          endDate: day,
          label: `热力图单日 ${day}`,
          isPinnedDay: true,
          preset: "custom",
        };
      }
    }
    switch (effectiveQueryPrefs.preset) {
      case "today":
        return { startDate: today, endDate: today, label: "今天", preset: "today" };
      case "24h":
        return {
          startDate: addDaysIso(today, -1),
          endDate: today,
          label: "近 24 小时",
          preset: "custom",
        };
      case "14d":
        return {
          startDate: addDaysIso(today, -13),
          endDate: today,
          label: "近 14 天",
          preset: "14d",
        };
      case "30d":
        return {
          startDate: addDaysIso(today, -29),
          endDate: today,
          label: "近 30 天",
          preset: "30d",
        };
      case "all":
        return {
          startDate: "all",
          endDate: today,
          label: "全部历史",
          preset: "all",
        };
      case "custom":
        return {
          startDate: effectiveQueryPrefs.customStart,
          endDate: effectiveQueryPrefs.customEnd,
          label:
            effectiveQueryPrefs.customStart === effectiveQueryPrefs.customEnd
              ? effectiveQueryPrefs.customStart
              : `${effectiveQueryPrefs.customStart} ~ ${effectiveQueryPrefs.customEnd}`,
          preset: "custom",
        };
    }
  }, [
    effectiveQueryPrefs.preset,
    effectiveQueryPrefs.customStart,
    effectiveQueryPrefs.customEnd,
    pinnedBucket,
  ]);

  useEffect(() => {
    if (!onEffectiveRangeChange) return;
    const key = `${effectiveRange.startDate}|${effectiveRange.endDate}|${effectiveRange.label}|${effectiveRange.isPinnedDay ? 1 : 0}`;
    if (lastEmittedRangeKeyRef.current === key) return;
    lastEmittedRangeKeyRef.current = key;
    onEffectiveRangeChange(effectiveRange);
  }, [onEffectiveRangeChange, effectiveRange]);

  useEffect(() => {
    if (!onSummaryChange) return;
    if (!data) {
      onSummaryChange(null);
      return;
    }
    onSummaryChange({
      totalTokens: rangeMetric,
      presetLabel: headerSubtitle,
      activeSource: data.activeSource,
      hasRecords: hasRangeRecords,
    });
  }, [onSummaryChange, data, rangeMetric, headerSubtitle, hasRangeRecords]);

  const activeProjectFilterLabel = useMemo(() => {
    if (projectFilter === ALL_PROJECTS) return null;
    if (projectFilter === UNASSIGNED) return "未归属 / 归档";
    return (
      filterOptions.projects.find(([id]) => id === projectFilter)?.[1] ??
      "已筛选项目"
    );
  }, [projectFilter, filterOptions.projects]);

  const toolScopeKey = `${prefs.preset}|${prefs.customStart}|${prefs.customEnd}|${data?.activeSource ?? ""}|${projectFilter}|${mode}`;
  const [cachedAllToolBreakdown, setCachedAllToolBreakdown] = useState<{
    scopeKey: string;
    items: Array<{ app: TokenSeriesAppFilter; tokens: number; pct: number }>;
  } | null>(null);

  const currentToolBreakdown = useMemo(() => {
    if (!data) return [];
    const byApp = new Map<TokenSeriesAppFilter, number>();
    let grand = 0;
    for (const row of visibleCurrentRows) {
      const appKey: TokenSeriesAppFilter =
        row.appType === "claude" ||
        row.appType === "codex" ||
        row.appType === "antigravity" ||
        row.appType === "workbuddy"
          ? row.appType
          : "other";
      const val = metricOfTotals(rowTotals(row), mode);
      if (val <= 0) continue;
      byApp.set(appKey, (byApp.get(appKey) ?? 0) + val);
      grand += val;
    }
    if (grand <= 0) return [];
    return TOOL_ORDER.filter((app) => (byApp.get(app) ?? 0) > 0).map((app) => {
      const tokens = byApp.get(app) ?? 0;
      return { app, tokens, pct: (tokens / grand) * 100 };
    });
  }, [data, visibleCurrentRows, mode]);

  useEffect(() => {
    if (prefs.appFilter === "all" && currentToolBreakdown.length > 0) {
      setCachedAllToolBreakdown({
        scopeKey: toolScopeKey,
        items: currentToolBreakdown,
      });
    }
  }, [prefs.appFilter, currentToolBreakdown, toolScopeKey]);

  const displayToolBreakdown = useMemo(() => {
    if (prefs.appFilter === "all") return currentToolBreakdown;
    if (
      cachedAllToolBreakdown &&
      cachedAllToolBreakdown.scopeKey === toolScopeKey
    ) {
      return cachedAllToolBreakdown.items;
    }
    return currentToolBreakdown;
  }, [prefs.appFilter, currentToolBreakdown, cachedAllToolBreakdown, toolScopeKey]);

  const availableAppOptions = useMemo(() => {
    const base: TokenSeriesAppFilter[] = ["all", "claude"];
    for (const a of data?.availableApps ?? []) {
      if (
        (a === "codex" ||
          a === "antigravity" ||
          a === "workbuddy" ||
          a === "other") &&
        !base.includes(a)
      ) {
        base.push(a);
      }
    }
    if (!base.includes(prefs.appFilter)) base.push(prefs.appFilter);
    return base;
  }, [data?.availableApps, prefs.appFilter]);

  return (
    <section
      data-testid="token-heatmap-card"
      className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)]/80 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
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
            <Activity className="h-3.5 w-3.5 text-[var(--heat-3)]" />
            <span>Token 消耗分析</span>
            <span className="font-normal text-[var(--text-muted)]">
              · {headerSubtitle}
            </span>
            {data && (
              <span
                data-testid="heatmap-source-badge"
                className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--text-muted)]"
              >
                {data.activeSource === "cc_switch"
                  ? data.availableApps.includes("antigravity")
                    ? "cc-switch + T3(AGY)"
                    : "cc-switch 网关"
                  : data.availableApps.includes("antigravity")
                  ? "Claude 本地日志 + T3(AGY)"
                  : "Claude 本地日志"}
              </span>
            )}
            {collapsed && data && (
              <span className="ml-1 font-mono text-[11px] font-medium text-[var(--text-secondary)]">
                {hasRangeRecords ? formatTokenCount(rangeMetric) : "无本地记录"}
              </span>
            )}
          </button>

          {activeProjectFilterLabel && (
            <span
              data-testid="token-project-filter-badge"
              className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] py-0.5 pr-1 pl-2 text-[11px] font-medium text-[var(--accent)]"
            >
              <Filter className="h-2.5 w-2.5 shrink-0" />
              <span className="max-w-[160px] truncate">
                项目：{activeProjectFilterLabel}
              </span>
              <button
                type="button"
                data-testid="token-project-filter-clear"
                aria-label="清除项目筛选"
                title="清除项目筛选，回到全部项目"
                onClick={() => {
                  setProjectFilter(ALL_PROJECTS);
                  setPinnedBucket(null);
                }}
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!collapsed && (
            <>
              {/* Source Switch (only when cc-switch.db exists) */}
              {data?.ccSwitchAvailable && (
                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    data-testid="heatmap-source-ccswitch"
                    onClick={() =>
                      setPrefs((p) => ({ ...p, source: "cc_switch" }))
                    }
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      data.activeSource === "cc_switch"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    cc-switch
                  </button>
                  <button
                    type="button"
                    data-testid="heatmap-source-jsonl"
                    onClick={() =>
                      setPrefs((p) => ({ ...p, source: "claude_jsonl" }))
                    }
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      data.activeSource === "claude_jsonl"
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    本地日志
                  </button>
                </div>
              )}

              {/* App Filter (when cc-switch OR multiple tools such as Antigravity are present) */}
              {(data?.activeSource === "cc_switch" ||
                availableAppOptions.length > 2) && (
                <select
                  data-testid="heatmap-app-filter"
                  aria-label="工具筛选"
                  value={prefs.appFilter}
                  onChange={(e) => {
                    setPinnedBucket(null);
                    setPrefs((p) => ({
                      ...p,
                      appFilter: e.target.value as TokenSeriesAppFilter,
                    }));
                  }}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] outline-none transition hover:border-[var(--border-strong)] focus:border-[var(--accent-border)]"
                >
                  {availableAppOptions.map((app) => (
                    <option key={app} value={app}>
                      {APP_FILTER_LABELS[app]}
                    </option>
                  ))}
                </select>
              )}

              {/* Metric Mode */}
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                <button
                  type="button"
                  data-testid="heatmap-mode-total"
                  onClick={() => setPrefs((p) => ({ ...p, mode: "total" }))}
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
                  onClick={() => setPrefs((p) => ({ ...p, mode: "billed" }))}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    mode === "billed"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  仅新增
                </button>
              </div>

              {/* Project Filter */}
              <select
                data-testid="heatmap-project-filter"
                aria-label="项目筛选"
                value={projectFilter}
                onChange={(e) => {
                  setProjectFilter(e.target.value);
                  setPinnedBucket(null);
                }}
                className="max-w-[160px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] outline-none transition hover:border-[var(--border-strong)] focus:border-[var(--accent-border)]"
              >
                <option value={ALL_PROJECTS}>全部项目</option>
                <option value={UNASSIGNED}>未归属 / 归档</option>
                {filterOptions.projects.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </>
          )}

          {!hideLocalRangeControls && (
            <button
              type="button"
              data-testid="heatmap-refresh"
              onClick={() => loadUsage(effectiveQueryPrefs)}
              disabled={loading}
              title={
                data
                  ? `数据源：${
                      data.activeSource === "cc_switch"
                        ? "cc-switch 只读网关库"
                        : "Claude 本地 JSONL"
                    } · 耗时 ${data.coverage.elapsedMs}ms`
                  : "刷新统计"
              }
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>
      </div>

      {/* Range Control Strip */}
      {!collapsed && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--border-hairline)]/60 bg-[var(--surface-base)]/40 px-4 py-1.5">
          {!hideLocalRangeControls && (
            <div className="inline-flex flex-wrap items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[10.5px]">
              {SERIES_PRESET_ORDER.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  data-testid={`heatmap-preset-${preset}`}
                  onClick={() => applyPreset(preset)}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    prefs.preset === preset
                      ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {SERIES_PRESET_LABELS[preset]}
                </button>
              ))}
            </div>
          )}

          {!hideLocalRangeControls && canShiftDays && (
            <div className="inline-flex items-center gap-0.5">
              <button
                type="button"
                data-testid="heatmap-range-prev"
                title="查看上一等长周期"
                onClick={() => shiftCustomRange(-1)}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <ChevronLeft className="h-3 w-3" />
              </button>
              <button
                type="button"
                data-testid="heatmap-range-next"
                title={atToday ? "已位于最近日期" : "查看下一等长周期"}
                disabled={atToday}
                onClick={() => shiftCustomRange(1)}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronRight className="h-3 w-3" />
              </button>
            </div>
          )}

          {data && (
            <span
              data-testid="heatmap-range-label"
              className="font-mono text-[11px] text-[var(--text-secondary)]"
            >
              {data.startLabel} ~ {data.endLabel}
            </span>
          )}
          <span className="text-[10px] text-[var(--text-muted)]">
            {granularity === "hour"
              ? "按小时分桶"
              : `共 ${buckets.length} 天`}
          </span>

          {!hideLocalRangeControls && prefs.preset === "custom" && (
            <span className="inline-flex items-center gap-1">
              <input
                type="date"
                data-testid="heatmap-range-start"
                aria-label="开始日期"
                value={prefs.customStart}
                min="2020-01-01"
                max={prefs.customEnd}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!isIsoDate(v) || v > prefs.customEnd) return;
                  setPinnedBucket(null);
                  setPrefs((p) => ({ ...p, preset: "custom", customStart: v }));
                }}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
              />
              <span className="text-[10px] text-[var(--text-muted)]">至</span>
              <input
                type="date"
                data-testid="heatmap-range-end"
                aria-label="结束日期"
                value={prefs.customEnd}
                min={prefs.customStart}
                max={todayIso()}
                onChange={(e) => {
                  const v = e.target.value;
                  const capped = v > todayIso() ? todayIso() : v;
                  if (!isIsoDate(capped) || capped < prefs.customStart) return;
                  setPinnedBucket(null);
                  setPrefs((p) => ({ ...p, preset: "custom", customEnd: capped }));
                }}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
              />
            </span>
          )}

          <span className="ml-auto flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
            {data?.previousStartLabel && data.previousEndLabel && (
              <span title="与本区间等长的上一周期">
                对比 {data.previousStartLabel} ~ {data.previousEndLabel}
              </span>
            )}
          </span>
        </div>
      )}

      {/* Body */}
      {!collapsed && (
        <div
          className={`p-4 ${
            loading && data
              ? "pointer-events-none opacity-55 transition-opacity"
              : ""
          }`}
        >
          {error && (
            <div
              data-testid="heatmap-error"
              className="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
            >
              统计 Token 消耗失败：{error}
              <button
                type="button"
                onClick={() => loadUsage(prefs)}
                className="ml-2 underline underline-offset-2"
              >
                重试
              </button>
            </div>
          )}

          {!data && loading ? (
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
              {/* Left: 4 KPIs + Top 5 Projects */}
              <div className="flex flex-col gap-3 xl:col-span-5">
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      {mode === "total"
                        ? "区间消耗（含缓存）"
                        : "区间消耗（仅新增）"}
                    </div>
                    <div
                      data-testid="heatmap-range-total"
                      className={`mt-0.5 font-mono text-base font-semibold tracking-tight ${
                        hasRangeRecords
                          ? "text-[var(--text-primary)]"
                          : "text-[var(--text-muted)]"
                      }`}
                    >
                      {hasRangeRecords
                        ? formatTokenCount(rangeMetric)
                        : "无本地记录"}
                    </div>
                    <div
                      data-testid="heatmap-compare"
                      className="mt-0.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[10px] text-[var(--text-muted)]"
                    >
                      {!hasPreviousPeriod ? (
                        <span>全量历史跨度（无上期对比）</span>
                      ) : !hasPreviousRecords ? (
                        <span>上一周期无本地记录</span>
                      ) : previousMetric <= 0 ? (
                        <span>上一周期为 0，无法计算环比</span>
                      ) : (
                        <>
                          {rangeMetric >= previousMetric ? (
                            <ArrowUpRight className="h-3 w-3" />
                          ) : (
                            <ArrowDownRight className="h-3 w-3" />
                          )}
                          <span className="font-mono font-medium text-[var(--text-secondary)]">
                            {Math.abs(
                              ((rangeMetric - previousMetric) / previousMetric) *
                                100
                            ).toFixed(1)}
                            %
                          </span>
                          <span>
                            较上期（{formatTokenCount(previousMetric)}）
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      {granularity === "hour" ? "活跃时均" : "活跃日均"}
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {recordedBuckets > 0
                        ? formatTokenCount(
                            Math.round(rangeMetric / recordedBuckets)
                          )
                        : "—"}
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                      {recordedBuckets} / {totalBuckets}{" "}
                      {granularity === "hour" ? "小时有记录" : "天有记录"}
                    </div>
                  </div>

                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      Prompt Cache 命中率
                    </div>
                    <div
                      className={`mt-0.5 font-mono text-base font-semibold tracking-tight ${
                        cacheHitRate !== null &&
                        totals.messages >= 5 &&
                        cacheHitRate < 0.5
                          ? "text-amber-600 dark:text-amber-400"
                          : "text-[var(--text-primary)]"
                      }`}
                    >
                      {cacheHitRate === null
                        ? "—"
                        : `${(Math.round(cacheHitRate * 1000) / 10).toFixed(
                            1
                          )}%`}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                      缓存读 {formatTokenCount(totals.cacheReadTokens)}
                      {cacheHitRate !== null &&
                        totals.messages >= 5 &&
                        cacheHitRate < 0.5 &&
                        " · 偏低"}
                    </div>
                  </div>

                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      {rangeCost.estimated ? "估算费用" : "区间费用"}
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {hasRangeRecords
                        ? formatCostUsd(rangeCost.usd, rangeCost.estimated)
                        : "—"}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
                      {hasRangeRecords
                        ? `${totals.messages.toLocaleString("zh-CN")} 次 · ${
                            projectFilter === ALL_PROJECTS
                              ? `${filterOptions.projects.length} 项目`
                              : "单项目"
                          }`
                        : "暂无请求"}
                    </div>
                  </div>
                </div>

                {/* Multi-tool distribution percentage bar (cc-switch or multi-engine merged) */}
                {(data.activeSource === "cc_switch" ||
                  displayToolBreakdown.length > 1) &&
                  displayToolBreakdown.length > 0 && (
                    <div
                      data-testid="heatmap-tool-distribution"
                      className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/55 px-3 py-2"
                    >
                      <div className="mb-1.5 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                        <span>工具占比分布（点击切换筛选）</span>
                        {prefs.appFilter !== "all" && (
                          <button
                            type="button"
                            data-testid="heatmap-tool-reset"
                            onClick={() => {
                              setPinnedBucket(null);
                              setPrefs((p) => ({ ...p, appFilter: "all" }));
                            }}
                            className="inline-flex items-center gap-0.5 text-[10px] font-medium text-[var(--accent)] hover:underline"
                          >
                            显示全部工具
                          </button>
                        )}
                      </div>
                      <div className="flex h-2.5 w-full items-stretch gap-[2px] overflow-hidden rounded">
                        {displayToolBreakdown.map((item) => {
                          const isSelected = prefs.appFilter === item.app;
                          const isDimmed =
                            prefs.appFilter !== "all" && !isSelected;
                          const color = TOOL_COLORS[item.app] ?? TOOL_COLORS.other;
                          return (
                            <button
                              key={item.app}
                              type="button"
                              data-testid={`heatmap-tool-seg-${item.app}`}
                              onClick={() => {
                                setPinnedBucket(null);
                                setPrefs((p) => ({
                                  ...p,
                                  appFilter:
                                    p.appFilter === item.app ? "all" : item.app,
                                }));
                              }}
                              style={{
                                width: `${Math.max(item.pct, 2)}%`,
                                backgroundColor: color,
                              }}
                              title={`${APP_FILTER_LABELS[item.app]} · ${formatTokenCount(
                                item.tokens
                              )} (${item.pct.toFixed(1)}%) · 点击${
                                isSelected ? "恢复全部" : "仅看此工具"
                              }`}
                              className={`h-full rounded-[3px] transition-opacity ${
                                isDimmed
                                  ? "opacity-25 hover:opacity-70"
                                  : "opacity-95 hover:opacity-100"
                              }`}
                            />
                          );
                        })}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px]">
                        {displayToolBreakdown.map((item) => {
                          const isSelected = prefs.appFilter === item.app;
                          const color = TOOL_COLORS[item.app] ?? TOOL_COLORS.other;
                          return (
                            <button
                              key={item.app}
                              type="button"
                              data-testid={`heatmap-tool-legend-${item.app}`}
                              onClick={() => {
                                setPinnedBucket(null);
                                setPrefs((p) => ({
                                  ...p,
                                  appFilter:
                                    p.appFilter === item.app ? "all" : item.app,
                                }));
                              }}
                              className={`inline-flex items-center gap-1.5 rounded px-1 py-0.5 transition ${
                                isSelected
                                  ? "bg-[var(--surface-panel)] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                              }`}
                            >
                              <span
                                className="h-2 w-2 shrink-0 rounded-[2px]"
                                style={{ backgroundColor: color }}
                              />
                              <span>{APP_FILTER_LABELS[item.app]}</span>
                              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                {item.pct.toFixed(1)}% ·{" "}
                                {formatTokenCount(item.tokens)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                {/* Top 5 Projects with funnel filter button */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                    <span>区间消耗 Top 项目</span>
                    <span className="font-mono">
                      {mode === "total" ? "含缓存总量" : "仅新增"}
                    </span>
                  </div>
                  {topProjects.length === 0 ? (
                    <div className="rounded-md border border-dashed border-[var(--border-hairline)] px-2 py-3 text-center text-[11px] text-[var(--text-muted)]">
                      所选范围内无项目记录
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {topProjects.map((project) => {
                        const value = metricOfTotals(project, mode);
                        const percent = Math.max(
                          4,
                          Math.round((value / topMax) * 100)
                        );
                        const clickable = Boolean(project.projectId);
                        const filterTarget = project.projectId ?? UNASSIGNED;
                        const isFiltered = projectFilter === filterTarget;
                        const projHit = calcCacheHitRate(project);
                        const lowHit =
                          projHit !== null &&
                          project.messages >= 5 &&
                          projHit < 0.5;
                        const projCost = resolveCostUsd(project, hasRealCost);
                        return (
                          <div
                            key={project.projectId ?? project.projectName}
                            className="flex items-center gap-1"
                          >
                            <button
                              type="button"
                              data-testid={`heatmap-top-project-${
                                project.projectId ?? "unassigned"
                              }`}
                              disabled={!clickable}
                              onClick={() =>
                                project.projectId &&
                                onOpenProject(project.projectId)
                              }
                              title={
                                `${project.projectName} · ${formatTokenCount(value)} · ${formatCostUsd(projCost.usd, projCost.estimated)}${
                                  projHit !== null
                                    ? ` · 缓存命中 ${(projHit * 100).toFixed(0)}%`
                                    : ""
                                }${clickable ? "（点击打开项目详情）" : ""}`
                              }
                              className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[11px] transition ${
                                clickable
                                  ? "cursor-pointer hover:bg-[var(--surface-subtle)]/70"
                                  : "cursor-default"
                              }`}
                            >
                              <span className="w-28 shrink-0 truncate font-medium text-[var(--text-secondary)]">
                                {project.projectName}
                              </span>
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                                <div
                                  className="h-full rounded-full bg-[var(--heat-2)] transition-all duration-300"
                                  style={{ width: `${percent}%` }}
                                />
                              </div>
                              {projHit !== null && (
                                <span
                                  className={`w-10 shrink-0 text-right font-mono text-[10px] ${
                                    lowHit
                                      ? "font-medium text-amber-600 dark:text-amber-400"
                                      : "text-[var(--text-muted)]"
                                  }`}
                                >
                                  {Math.round(projHit * 100)}%
                                </span>
                              )}
                              <span className="w-12 shrink-0 text-right font-mono text-[10.5px] text-[var(--text-secondary)]">
                                {formatCostUsd(projCost.usd, projCost.estimated)}
                              </span>
                              <span className="w-14 shrink-0 text-right font-mono text-[11px] text-[var(--text-muted)]">
                                {formatTokenCount(value)}
                              </span>
                            </button>
                            <button
                              type="button"
                              data-testid={`heatmap-filter-project-${
                                project.projectId ?? "unassigned"
                              }`}
                              onClick={() =>
                                toggleProjectFilter(project.projectId)
                              }
                              title={
                                isFiltered
                                  ? "取消按此项目筛选"
                                  : `仅看「${project.projectName}」的消耗走势`
                              }
                              className={`shrink-0 rounded-md p-1 transition ${
                                isFiltered
                                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                                  : "text-[var(--text-muted)]/70 hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <Filter className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Right: Hourly Bar Chart OR Daily Calendar Heatmap */}
              <div className="flex flex-col gap-2 xl:col-span-7">
                {granularity === "hour" ? (
                  <div
                    data-testid="heatmap-hourly-chart"
                    className="rounded-lg border border-[var(--border-hairline)]/70 bg-[var(--surface-base)]/30 px-3 pt-3 pb-2"
                    onMouseLeave={() => setHoveredBucket(null)}
                  >
                    <div className="flex h-28 items-end gap-[3px]">
                      {buckets.map((bucket) => {
                        const entry = bucketMap.get(bucket);
                        const value = entry ? metricOfTotals(entry, mode) : 0;
                        const level = entry
                          ? levelFor(value, mode, "hour")
                          : 0;
                        const heightPct =
                          value > 0
                            ? Math.max(8, Math.round((value / hourlyMax) * 100))
                            : 5;
                        const isPinned = pinnedBucket === bucket;
                        const title = entry
                          ? `${bucket} · 总计 ${formatTokenCount(
                              entry.totalTokens
                            )}（输入 ${formatTokenCount(
                              entry.inputTokens
                            )} / 输出 ${formatTokenCount(
                              entry.outputTokens
                            )} / 缓存读 ${formatTokenCount(
                              entry.cacheReadTokens
                            )}）· ${entry.messages} 条`
                          : `${bucket} · 无记录`;
                        return (
                          <button
                            key={bucket}
                            type="button"
                            data-testid={`heatmap-hour-${bucket}`}
                            onMouseEnter={() => setHoveredBucket(bucket)}
                            onFocus={() => setHoveredBucket(bucket)}
                            onClick={() =>
                              setPinnedBucket((cur) =>
                                cur === bucket ? null : bucket
                              )
                            }
                            title={title}
                            aria-label={title}
                            aria-pressed={isPinned}
                            className="group flex h-full flex-1 flex-col items-center justify-end focus:outline-none"
                          >
                            <div
                              style={{ height: `${heightPct}%` }}
                              className={`w-full rounded-t-[3px] transition-all duration-150 group-hover:brightness-110 ${
                                LEVEL_CLASS[level]
                              } ${
                                isPinned
                                  ? "ring-1 ring-[var(--text-primary)]/75 ring-offset-1 ring-offset-[var(--surface-panel)]"
                                  : ""
                              }`}
                            />
                          </button>
                        );
                      })}
                    </div>
                    <div className="mt-1.5 flex items-center gap-[3px] font-mono text-[9.5px] text-[var(--text-muted)]">
                      {buckets.map((bucket, idx) => {
                        const showTick =
                          idx === 0 ||
                          idx === buckets.length - 1 ||
                          idx % 4 === 0 ||
                          formatHourShort(bucket) === "00";
                        return (
                          <div
                            key={bucket}
                            className="flex-1 truncate text-center leading-none"
                          >
                            {showTick ? `${formatHourShort(bucket)}h` : ""}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div ref={gridScrollRef} className="overflow-x-auto pb-0.5">
                    <div className="inline-flex flex-col gap-1">
                      <div className="flex items-center pl-6">
                        {weeks.map((_, colIdx) => {
                          const label = monthLabels.find(
                            (entry) => entry.col === colIdx
                          );
                          return (
                            <div
                              key={colIdx}
                              className="mr-[3px] w-[14px] shrink-0 whitespace-nowrap text-[10px] leading-none text-[var(--text-muted)]"
                            >
                              {label ? label.label : ""}
                            </div>
                          );
                        })}
                      </div>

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
                          onMouseLeave={() => setHoveredBucket(null)}
                        >
                          {weeks.map((week, weekIdx) => (
                            <div
                              key={weekIdx}
                              className="flex flex-col gap-[3px]"
                            >
                              {week.map((date, dayIdx) => {
                                if (!date) {
                                  return (
                                    <div
                                      key={dayIdx}
                                      className="h-[14px] w-[14px]"
                                    />
                                  );
                                }
                                const day = bucketMap.get(date);
                                const value = day
                                  ? metricOfTotals(day, mode)
                                  : 0;
                                const level = day
                                  ? levelFor(value, mode, "day")
                                  : 0;
                                const isPinned = pinnedBucket === date;
                                const title = day
                                  ? `${date} · 总计 ${formatTokenCount(
                                      day.totalTokens
                                    )}（输入 ${formatTokenCount(
                                      day.inputTokens
                                    )} / 输出 ${formatTokenCount(
                                      day.outputTokens
                                    )} / 缓存写 ${formatTokenCount(
                                      day.cacheCreationTokens
                                    )} / 缓存读 ${formatTokenCount(
                                      day.cacheReadTokens
                                    )}）· ${day.messages} 条`
                                  : `${date} · 无本地记录`;
                                return (
                                  <button
                                    key={date}
                                    type="button"
                                    data-testid={`heatmap-cell-${date}`}
                                    onMouseEnter={() => setHoveredBucket(date)}
                                    onFocus={() => setHoveredBucket(date)}
                                    onClick={() =>
                                      setPinnedBucket((current) =>
                                        current === date ? null : date
                                      )
                                    }
                                    title={title}
                                    aria-label={title}
                                    aria-pressed={isPinned}
                                    className={`h-[14px] w-[14px] rounded-[3px] transition-transform duration-100 hover:scale-115 focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--text-primary)]/60 ${
                                      LEVEL_CLASS[level]
                                    } ${
                                      isPinned
                                        ? "ring-1 ring-[var(--text-primary)]/70 ring-offset-1 ring-offset-[var(--surface-panel)]"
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
                )}

                {/* Focused Bucket Detail */}
                <div
                  data-testid="heatmap-focused-detail"
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5 text-[11px]">
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        {detailBucket ?? "—"}
                      </span>
                      {pinnedBucket ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-secondary)]">
                          <Pin className="h-2.5 w-2.5" /> 已固定
                        </span>
                      ) : (
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {granularity === "hour"
                            ? "点击柱条可固定该时段明细"
                            : "点击日期可固定明细"}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {detailEntry ? (
                        <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                          {formatTokenCount(metricOfTotals(detailEntry, mode))}
                        </span>
                      ) : (
                        <span className="text-[10.5px] text-[var(--text-muted)]">
                          无本地记录
                        </span>
                      )}
                      {pinnedBucket && (
                        <button
                          type="button"
                          data-testid="heatmap-detail-unpin"
                          title="取消固定"
                          onClick={() => setPinnedBucket(null)}
                          className="rounded-md p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {detailEntry ? (
                    <>
                      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10.5px] text-[var(--text-secondary)] sm:grid-cols-4">
                        <span>
                          输入{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailEntry.inputTokens)}
                          </b>
                        </span>
                        <span>
                          输出{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailEntry.outputTokens)}
                          </b>
                        </span>
                        <span>
                          缓存写{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailEntry.cacheCreationTokens)}
                          </b>
                        </span>
                        <span>
                          缓存读{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailEntry.cacheReadTokens)}
                          </b>
                        </span>
                      </div>
                      <div className="mt-1 text-[10px] text-[var(--text-muted)]">
                        {detailEntry.messages}{" "}
                        {data.activeSource === "cc_switch"
                          ? "次请求"
                          : "条助手消息"}{" "}
                        · {detailEntry.projects.length} 个项目/分组
                      </div>
                      {detailProjects.length > 0 && (
                        <div className="mt-1.5 space-y-0.5">
                          {detailProjects.map((project) => {
                            const value = metricOfTotals(project, mode);
                            const percent = Math.max(
                              4,
                              Math.round((value / detailMax) * 100)
                            );
                            const clickable = Boolean(project.projectId);
                            const filterTarget =
                              project.projectId ?? UNASSIGNED;
                            const isFiltered = projectFilter === filterTarget;
                            return (
                              <div
                                key={
                                  project.projectId ?? project.projectName
                                }
                                className="flex items-center gap-1"
                              >
                                <button
                                  type="button"
                                  disabled={!clickable}
                                  onClick={() =>
                                    project.projectId &&
                                    onOpenProject(project.projectId)
                                  }
                                  title={project.projectName}
                                  className={`flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-0.5 text-left text-[10.5px] transition ${
                                    clickable
                                      ? "cursor-pointer hover:bg-[var(--surface-subtle)]/70"
                                      : "cursor-default"
                                  }`}
                                >
                                  <span className="w-28 shrink-0 truncate text-[var(--text-secondary)]">
                                    {project.projectName}
                                  </span>
                                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                                    <div
                                      className="h-full rounded-full bg-[var(--heat-2)]"
                                      style={{ width: `${percent}%` }}
                                    />
                                  </div>
                                  <span className="w-14 shrink-0 text-right font-mono text-[var(--text-muted)]">
                                    {formatTokenCount(value)}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    toggleProjectFilter(project.projectId)
                                  }
                                  title={
                                    isFiltered
                                      ? "取消筛选"
                                      : `筛选「${project.projectName}」`
                                  }
                                  className={`shrink-0 rounded p-0.5 transition ${
                                    isFiltered
                                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                                      : "text-[var(--text-muted)]/60 hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  <Filter className="h-2.5 w-2.5" />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                      该时段没有本地日志记录（空白不代表一定无消耗）。
                    </div>
                  )}
                </div>

                {/* Legend + Table View Toggle */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    data-testid="heatmap-legend"
                    className="flex items-end gap-2.5 text-[9.5px] text-[var(--text-muted)]"
                  >
                    {legendLabels(mode, granularity).map((label, level) => (
                      <span
                        key={label}
                        className="flex flex-col items-center gap-0.5"
                      >
                        <span
                          className={`inline-block h-2.5 w-2.5 rounded-[2px] ${LEVEL_CLASS[level]}`}
                        />
                        <span className="font-mono leading-none">{label}</span>
                      </span>
                    ))}
                  </div>
                  <button
                    type="button"
                    data-testid="heatmap-table-toggle"
                    onClick={() => setShowTable((current) => !current)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <Table2 className="h-3 w-3" />
                    {showTable ? "收起表格" : "表格视图"}
                  </button>
                </div>

                {showTable && (
                  <div
                    data-testid="heatmap-table"
                    className="max-h-64 overflow-auto rounded-lg border border-[var(--border-hairline)]"
                  >
                    <table className="w-full border-collapse text-[10.5px]">
                      <thead className="sticky top-0 z-10 bg-[var(--surface-panel)] text-[var(--text-muted)]">
                        <tr>
                          <th className="px-2 py-1 text-left font-medium">
                            {granularity === "hour" ? "时段" : "日期"}
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            总计
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            仅新增
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            输入
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            输出
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            缓存写
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            缓存读
                          </th>
                          <th className="px-2 py-1 text-right font-medium">
                            次数
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...bucketMap.values()]
                          .sort((a, b) => b.date.localeCompare(a.date))
                          .map((day) => (
                            <tr
                              key={day.date}
                              onClick={() => setPinnedBucket(day.date)}
                              className={`cursor-pointer border-t border-[var(--border-hairline)]/60 transition ${
                                pinnedBucket === day.date
                                  ? "bg-[var(--accent-soft)]"
                                  : "hover:bg-[var(--surface-subtle)]/60"
                              }`}
                            >
                              <td className="px-2 py-1 font-mono text-[var(--text-secondary)]">
                                {day.date}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-primary)]">
                                {formatTokenCount(day.totalTokens)}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-secondary)]">
                                {formatTokenCount(day.billedTokens)}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-muted)]">
                                {formatTokenCount(day.inputTokens)}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-muted)]">
                                {formatTokenCount(day.outputTokens)}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-muted)]">
                                {formatTokenCount(day.cacheCreationTokens)}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-muted)]">
                                {formatTokenCount(day.cacheReadTokens)}
                              </td>
                              <td className="px-2 py-1 text-right font-mono text-[var(--text-muted)]">
                                {day.messages}
                              </td>
                            </tr>
                          ))}
                        {bucketMap.size === 0 && (
                          <tr>
                            <td
                              colSpan={8}
                              className="px-2 py-3 text-center text-[var(--text-muted)]"
                            >
                              所选范围内无记录
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                    {missingBuckets > 0 && (
                      <div className="border-t border-[var(--border-hairline)]/60 px-2 py-1 text-[9.5px] text-[var(--text-muted)]">
                        另有 {missingBuckets}{" "}
                        {granularity === "hour" ? "个小时" : "天"}
                        无本地记录（未逐项列出）
                      </div>
                    )}
                  </div>
                )}
              </div>

              {coverageNotices.length > 0 && (
                <div
                  data-testid="heatmap-coverage"
                  className="flex flex-wrap items-start gap-x-3 gap-y-1 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[10.5px] text-[var(--text-secondary)] xl:col-span-12"
                >
                  <Info className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
                  {coverageNotices.map((notice) => (
                    <span key={notice}>{notice}</span>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
