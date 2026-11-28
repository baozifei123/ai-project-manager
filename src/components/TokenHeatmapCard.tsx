import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Info,
  Pin,
  RefreshCw,
  Table2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { TokenRangeOverview, TokenRangeRow } from "../types";

type MetricMode = "total" | "billed";
type RangePresetKey = "30d" | "12w" | "6m" | "1y" | "month" | "custom";

const COLLAPSE_STORAGE_KEY = "ai-pm-today-heatmap-collapsed-v1";
const RANGE_STORAGE_KEY = "ai-pm-token-heatmap-range-v2";
const ALL_PROJECTS = "__all__";
const UNASSIGNED = "__unassigned__";

const PRESET_LABELS: Record<RangePresetKey, string> = {
  "30d": "近30天",
  "12w": "近12周",
  "6m": "近6个月",
  "1y": "近1年",
  month: "本月",
  custom: "自定义",
};

const PRESET_ORDER: RangePresetKey[] = [
  "30d",
  "12w",
  "6m",
  "1y",
  "month",
  "custom",
];

// Fixed buckets: the same token value keeps the same color in every range.
// Only the metric decides which bucket set applies.
const THRESHOLDS: Record<MetricMode, [number, number, number]> = {
  total: [1_000_000, 10_000_000, 50_000_000],
  billed: [100_000, 500_000, 2_000_000],
};

const LEVEL_CLASS = [
  "bg-[var(--surface-subtle)] border border-[var(--border-hairline)]/60",
  "bg-[var(--heat-1)]",
  "bg-[var(--heat-2)]",
  "bg-[var(--heat-3)]",
  "bg-[var(--heat-4)]",
] as const;

interface RangeState {
  preset: RangePresetKey;
  start: string;
  end: string;
}

export interface UsageTotals {
  totalTokens: number;
  billedTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  messages: number;
}

export interface ProjectAggregate extends UsageTotals {
  projectId: string | null;
  projectName: string;
}

export interface DayAggregate extends UsageTotals {
  date: string;
  projects: ProjectAggregate[];
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}

// All calendar math below stays in local time; the backend buckets by local
// date too, so a cell never mixes two time zones.
function toLocalIso(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function todayIso(): string {
  return toLocalIso(new Date());
}

function parseLocalIso(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

function isIsoDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(parseLocalIso(value).getTime())
  );
}

function addDaysIso(iso: string, days: number): string {
  const date = parseLocalIso(iso);
  date.setDate(date.getDate() + days);
  return toLocalIso(date);
}

function addMonthsIso(iso: string, months: number): string {
  const date = parseLocalIso(iso);
  const day = date.getDate();
  const target = new Date(date.getFullYear(), date.getMonth() + months, day);
  if (target.getDate() !== day) target.setDate(0); // clamp e.g. 8/31 -> 2/28
  return toLocalIso(target);
}

function dayCount(start: string, end: string): number {
  const millis = parseLocalIso(end).getTime() - parseLocalIso(start).getTime();
  return Math.round(millis / 86_400_000) + 1;
}

function enumerateDays(start: string, end: string): string[] {
  const days: string[] = [];
  let current = start;
  while (current <= end) {
    days.push(current);
    current = addDaysIso(current, 1);
  }
  return days;
}

export function presetRange(
  preset: RangePresetKey,
  today: string
): { start: string; end: string } {
  switch (preset) {
    case "30d":
      return { start: addDaysIso(today, -29), end: today };
    case "6m":
      return { start: addDaysIso(addMonthsIso(today, -6), 1), end: today };
    case "1y":
      return { start: addDaysIso(addMonthsIso(today, -12), 1), end: today };
    case "month": {
      const date = parseLocalIso(today);
      return {
        start: toLocalIso(new Date(date.getFullYear(), date.getMonth(), 1)),
        end: today,
      };
    }
    case "12w":
    case "custom":
    default:
      return { start: addDaysIso(today, -83), end: today };
  }
}

function defaultRange(): RangeState {
  const today = todayIso();
  return { preset: "12w", ...presetRange("12w", today) };
}

function restoreRange(): RangeState {
  try {
    const raw = window.localStorage.getItem(RANGE_STORAGE_KEY);
    if (!raw) return defaultRange();
    const parsed = JSON.parse(raw) as Partial<RangeState>;
    const today = todayIso();
    if (
      parsed.preset === "custom" &&
      typeof parsed.start === "string" &&
      typeof parsed.end === "string" &&
      isIsoDate(parsed.start) &&
      isIsoDate(parsed.end) &&
      parsed.start <= parsed.end &&
      parsed.end <= today
    ) {
      return { preset: "custom", start: parsed.start, end: parsed.end };
    }
    // Anchored presets always re-anchor to today on load; only a custom range
    // keeps its exact dates.
    if (parsed.preset && parsed.preset in PRESET_LABELS && parsed.preset !== "custom") {
      return { preset: parsed.preset, ...presetRange(parsed.preset, today) };
    }
  } catch {}
  return defaultRange();
}

function emptyTotals(): UsageTotals {
  return {
    totalTokens: 0,
    billedTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    messages: 0,
  };
}

function addTotals(target: UsageTotals, source: UsageTotals): void {
  target.totalTokens += source.totalTokens;
  target.billedTokens += source.billedTokens;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheCreationTokens += source.cacheCreationTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.messages += source.messages;
}

function rowTotals(row: TokenRangeRow): UsageTotals {
  const billedTokens =
    row.inputTokens + row.outputTokens + row.cacheCreationTokens;
  return {
    totalTokens: billedTokens + row.cacheReadTokens,
    billedTokens,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    cacheReadTokens: row.cacheReadTokens,
    messages: row.messages,
  };
}

function metricOfTotals(totals: UsageTotals, mode: MetricMode): number {
  return mode === "total" ? totals.totalTokens : totals.billedTokens;
}

function matchesFilter(row: TokenRangeRow, filter: string): boolean {
  if (filter === ALL_PROJECTS) return true;
  if (filter === UNASSIGNED) return row.projectId == null;
  return row.projectId === filter;
}

export function buildDayMap(rows: TokenRangeRow[]): Map<string, DayAggregate> {
  const map = new Map<string, DayAggregate>();
  for (const row of rows) {
    const totals = rowTotals(row);
    let day = map.get(row.date);
    if (!day) {
      day = { date: row.date, ...emptyTotals(), projects: [] };
      map.set(row.date, day);
    }
    addTotals(day, totals);
    let project = day.projects.find(
      (entry) => entry.projectId === row.projectId
    );
    if (!project) {
      project = {
        projectId: row.projectId,
        projectName: row.projectName,
        ...emptyTotals(),
      };
      day.projects.push(project);
    }
    addTotals(project, totals);
  }
  return map;
}

export function levelFor(value: number, mode: MetricMode): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0) return 0;
  const [first, second, third] = THRESHOLDS[mode];
  if (value <= first) return 1;
  if (value <= second) return 2;
  if (value <= third) return 3;
  return 4;
}

function formatThreshold(n: number): string {
  if (n >= 1_000_000) return `${n / 1_000_000}M`;
  if (n >= 1_000) return `${n / 1_000}K`;
  return String(n);
}

export function legendLabels(mode: MetricMode): string[] {
  const [first, second, third] = THRESHOLDS[mode];
  return [
    "无",
    `≤${formatThreshold(first)}`,
    `≤${formatThreshold(second)}`,
    `≤${formatThreshold(third)}`,
    `>${formatThreshold(third)}`,
  ];
}

export function TokenHeatmapCard({
  onOpenProject,
}: {
  onOpenProject: (id: string) => void;
}) {
  const [range, setRange] = useState<RangeState>(restoreRange);
  const [data, setData] = useState<TokenRangeOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<MetricMode>("total");
  const [filter, setFilter] = useState<string>(ALL_PROJECTS);
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [pinnedDate, setPinnedDate] = useState<string | null>(null);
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

  const loadUsage = useCallback(async (start: string, end: string) => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setError(null);
    try {
      const overview = await api.getTokenUsageRange(start, end);
      if (requestIdRef.current !== requestId) return;
      setData(overview);
    } catch (err) {
      if (requestIdRef.current !== requestId) return;
      setError(String(err));
    } finally {
      if (requestIdRef.current === requestId) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsage(range.start, range.end);
  }, [range.start, range.end, loadUsage]);

  useEffect(() => {
    try {
      window.localStorage.setItem(RANGE_STORAGE_KEY, JSON.stringify(range));
    } catch {}
  }, [range]);

  // The rendered dates come from the response, not the request, so a slow
  // refresh keeps the previous frame internally consistent while dimmed.
  const viewStart = data?.startDate ?? range.start;
  const viewEnd = data?.endDate ?? range.end;

  useEffect(() => {
    const el = gridScrollRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [viewStart, viewEnd, collapsed]);

  const currentRows = useMemo(
    () =>
      data
        ? data.rows.filter(
            (row) => row.date >= viewStart && row.date <= viewEnd
          )
        : [],
    [data, viewStart, viewEnd]
  );
  const previousRows = useMemo(
    () =>
      data
        ? data.rows.filter(
            (row) =>
              row.date >= data.previousStartDate &&
              row.date <= data.previousEndDate
          )
        : [],
    [data]
  );
  const visibleCurrentRows = useMemo(
    () => currentRows.filter((row) => matchesFilter(row, filter)),
    [currentRows, filter]
  );
  const visiblePreviousRows = useMemo(
    () => previousRows.filter((row) => matchesFilter(row, filter)),
    [previousRows, filter]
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
    if (filter === ALL_PROJECTS || filter === UNASSIGNED) return;
    if (!filterOptions.projects.some(([id]) => id === filter)) {
      setFilter(ALL_PROJECTS);
    }
  }, [filter, filterOptions]);

  const dayMap = useMemo(
    () => buildDayMap(visibleCurrentRows),
    [visibleCurrentRows]
  );

  const { weeks, monthLabels } = useMemo(() => {
    const dates = enumerateDays(viewStart, viewEnd);
    const firstWeekday = (parseLocalIso(viewStart).getDay() + 6) % 7;
    const cells: (string | null)[] = [
      ...Array.from({ length: firstWeekday }, () => null),
      ...dates,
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
  }, [viewStart, viewEnd]);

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
  const hasPreviousRecords = visiblePreviousRows.length > 0;
  const recordedDays = dayMap.size;
  const rangeDayCount = dayCount(viewStart, viewEnd);
  const cacheHitRate =
    totals.totalTokens > 0 ? totals.cacheReadTokens / totals.totalTokens : null;

  const today = todayIso();
  const todayInRange = today >= viewStart && today <= viewEnd;
  const todayHasRecord = todayInRange && dayMap.has(today);
  const todayValue = todayHasRecord
    ? metricOfTotals(dayMap.get(today) ?? emptyTotals(), mode)
    : null;

  const topProjects = useMemo(() => {
    const map = new Map<string, ProjectAggregate>();
    for (const row of visibleCurrentRows) {
      const key = row.projectId ?? UNASSIGNED;
      let project = map.get(key);
      if (!project) {
        project = {
          projectId: row.projectId,
          projectName: row.projectName,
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

  const latestRecordedDate = useMemo(() => {
    let latest: string | null = null;
    for (const date of dayMap.keys()) {
      if (!latest || date > latest) latest = date;
    }
    return latest;
  }, [dayMap]);

  const detailDate = pinnedDate ?? hoveredDate ?? latestRecordedDate;
  const detailDay = detailDate ? dayMap.get(detailDate) ?? null : null;
  const detailProjects = useMemo(() => {
    if (!detailDay) return [];
    return [...detailDay.projects]
      .sort((a, b) => metricOfTotals(b, mode) - metricOfTotals(a, mode))
      .slice(0, 6);
  }, [detailDay, mode]);
  const detailMax = detailProjects.length
    ? Math.max(1, metricOfTotals(detailProjects[0], mode))
    : 1;

  const missingDays = Math.max(0, rangeDayCount - recordedDays);

  const coverageNotices = useMemo(() => {
    if (!data) return [];
    const coverage = data.coverage;
    const notices: string[] = [];
    if (!coverage.sourceExists) {
      notices.push(
        "未找到本地 Claude 会话目录（~/.claude/projects），空白不代表零消耗。"
      );
    }
    if (coverage.failedFiles > 0) {
      notices.push(`${coverage.failedFiles} 个日志读取失败，统计可能不完整。`);
    }
    if (coverage.changingFiles > 0) {
      notices.push(
        `${coverage.changingFiles} 个日志在读取时仍在写入，本次未缓存，刷新可补齐。`
      );
    }
    if (coverage.malformedUsageLines > 0) {
      notices.push(
        `${coverage.malformedUsageLines} 行 usage 数据无法解析，已跳过。`
      );
    }
    if (coverage.cacheError) {
      notices.push("区间缓存读写失败，本次为全量扫描。");
    }
    return notices;
  }, [data]);

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  const applyPreset = (preset: RangePresetKey) => {
    setPinnedDate(null);
    if (preset === "custom") {
      setRange((prev) => ({ ...prev, preset: "custom" }));
      return;
    }
    setRange({ preset, ...presetRange(preset, todayIso()) });
  };

  const shiftRange = (direction: -1 | 1) => {
    setPinnedDate(null);
    setRange((prev) => {
      const span = dayCount(prev.start, prev.end);
      let end = addDaysIso(prev.end, direction * span);
      const now = todayIso();
      if (end > now) end = now;
      return {
        preset: "custom",
        start: addDaysIso(end, -(span - 1)),
        end,
      };
    });
  };

  const updateCustomStart = (value: string) => {
    if (!isIsoDate(value)) return;
    setPinnedDate(null);
    setRange((prev) => {
      if (value > prev.end) return prev;
      return { preset: "custom", start: value, end: prev.end };
    });
  };

  const updateCustomEnd = (value: string) => {
    if (!isIsoDate(value)) return;
    setPinnedDate(null);
    setRange((prev) => {
      const end = value > todayIso() ? todayIso() : value;
      if (end < prev.start) return prev;
      return { preset: "custom", start: prev.start, end };
    });
  };

  const atToday = range.end >= todayIso();

  const rangeLabel =
    range.preset === "custom"
      ? `${range.start} ~ ${range.end}`
      : PRESET_LABELS[range.preset];

  return (
    <section
      data-testid="token-heatmap-card"
      className="pm-card overflow-hidden rounded-xl border border-[var(--border-hairline)]"
    >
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
          <Activity className="h-3.5 w-3.5 text-[var(--heat-3)]" />
          <span>Claude Token 消耗</span>
          <span className="font-normal text-[var(--text-muted)]">
            · {rangeLabel}
          </span>
          {collapsed && data && (
            <span className="ml-1 font-mono text-[11px] font-medium text-[var(--text-secondary)]">
              {hasRangeRecords ? formatTokenCount(rangeMetric) : "无本地记录"}
              {todayValue !== null
                ? ` · 今日 ${formatTokenCount(todayValue)}`
                : ""}
            </span>
          )}
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {!collapsed && (
            <>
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

              <select
                data-testid="heatmap-project-filter"
                aria-label="项目筛选"
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setPinnedDate(null);
                }}
                className="max-w-[168px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] outline-none transition hover:border-[var(--border-strong)] focus:border-[var(--accent-border)]"
              >
                <option value={ALL_PROJECTS}>全部项目</option>
                <option value={UNASSIGNED}>未归属记录</option>
                {filterOptions.projects.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </>
          )}

          <button
            type="button"
            data-testid="heatmap-refresh"
            onClick={() => loadUsage(range.start, range.end)}
            disabled={loading}
            title={
              data
                ? `已发现 ${data.coverage.discoveredFiles} 个日志 · 解析 ${data.coverage.parsedFiles} 个 · 缓存命中 ${data.coverage.cachedFiles} 个 · 失败 ${data.coverage.failedFiles} 个 · 耗时 ${data.coverage.elapsedMs}ms`
                : "刷新统计"
            }
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--border-hairline)]/60 bg-[var(--surface-base)]/40 px-4 py-1.5">
          <div className="inline-flex flex-wrap items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[10.5px]">
            {PRESET_ORDER.map((preset) => (
              <button
                key={preset}
                type="button"
                data-testid={`heatmap-preset-${preset}`}
                onClick={() => applyPreset(preset)}
                className={`rounded-md px-1.5 py-0.5 font-medium transition ${
                  range.preset === preset
                    ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {PRESET_LABELS[preset]}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-0.5">
            <button
              type="button"
              data-testid="heatmap-range-prev"
              title="查看上一等长周期"
              onClick={() => shiftRange(-1)}
              className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <ChevronLeft className="h-3 w-3" />
            </button>
            <button
              type="button"
              data-testid="heatmap-range-next"
              title={atToday ? "已位于最近日期" : "查看下一等长周期"}
              disabled={atToday}
              onClick={() => shiftRange(1)}
              className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronRight className="h-3 w-3" />
            </button>
          </div>

          <span
            data-testid="heatmap-range-label"
            className="font-mono text-[11px] text-[var(--text-secondary)]"
          >
            {viewStart} ~ {viewEnd}
          </span>
          <span className="text-[10px] text-[var(--text-muted)]">
            共 {dayCount(viewStart, viewEnd)} 天
          </span>

          {range.preset === "custom" && (
            <span className="inline-flex items-center gap-1">
              <input
                type="date"
                data-testid="heatmap-range-start"
                aria-label="开始日期"
                value={range.start}
                min="1970-01-01"
                max={range.end}
                onChange={(event) => updateCustomStart(event.target.value)}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
              />
              <span className="text-[10px] text-[var(--text-muted)]">至</span>
              <input
                type="date"
                data-testid="heatmap-range-end"
                aria-label="结束日期"
                value={range.end}
                min={range.start}
                max={todayIso()}
                onChange={(event) => updateCustomEnd(event.target.value)}
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] outline-none focus:border-[var(--accent-border)]"
              />
            </span>
          )}

          <span className="ml-auto flex items-center gap-2 text-[10px] text-[var(--text-muted)]">
            {data && (
              <span title="与本区间等长的上一周期">
                对比 {data.previousStartDate} ~ {data.previousEndDate}
              </span>
            )}
            {todayInRange && (
              <span data-testid="heatmap-today-tokens">
                今日{" "}
                {todayHasRecord ? formatTokenCount(todayValue ?? 0) : "无记录"}
              </span>
            )}
          </span>
        </div>
      )}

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
              统计本地 Token 日志失败：{error}
              <button
                type="button"
                onClick={() => loadUsage(range.start, range.end)}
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
                      {!hasPreviousRecords ? (
                        <span>上一周期无本地记录</span>
                      ) : previousMetric <= 0 ? (
                        <span>上一周期有记录但为 0，无法比较百分比</span>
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
                            较上一等长周期（
                            {formatTokenCount(previousMetric)}）
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      活跃日均
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {recordedDays > 0
                        ? formatTokenCount(
                            Math.round(rangeMetric / recordedDays)
                          )
                        : "—"}
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                      {recordedDays} / {rangeDayCount} 天有本地记录
                    </div>
                  </div>

                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      缓存读取占比
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {cacheHitRate === null
                        ? "—"
                        : `${(cacheHitRate * 100).toFixed(1)}%`}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                      缓存读 {formatTokenCount(totals.cacheReadTokens)}
                    </div>
                  </div>

                  <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3 py-2">
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      助手消息
                    </div>
                    <div className="mt-0.5 font-mono text-base font-semibold tracking-tight text-[var(--text-primary)]">
                      {hasRangeRecords
                        ? totals.messages.toLocaleString("zh-CN")
                        : "—"}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
                      {filter === ALL_PROJECTS
                        ? `涉及 ${filterOptions.projects.length} 个项目${
                            filterOptions.hasUnassigned ? " + 未归属" : ""
                          }`
                        : "已按项目筛选"}
                    </div>
                  </div>
                </div>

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
                        return (
                          <button
                            key={project.projectId ?? project.projectName}
                            type="button"
                            data-testid={`heatmap-top-project-${
                              project.projectId ?? "unassigned"
                            }`}
                            disabled={!clickable}
                            onClick={() =>
                              project.projectId &&
                              onOpenProject(project.projectId)
                            }
                            title={project.projectName}
                            className={`flex w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[11px] transition ${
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
                            <span className="w-14 shrink-0 text-right font-mono text-[11px] text-[var(--text-muted)]">
                              {formatTokenCount(value)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex flex-col gap-2 xl:col-span-7">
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
                        onMouseLeave={() => setHoveredDate(null)}
                      >
                        {weeks.map((week, weekIdx) => (
                          <div key={weekIdx} className="flex flex-col gap-[3px]">
                            {week.map((date, dayIdx) => {
                              if (!date) {
                                return (
                                  <div
                                    key={dayIdx}
                                    className="h-[14px] w-[14px]"
                                  />
                                );
                              }
                              const day = dayMap.get(date);
                              const value = day
                                ? metricOfTotals(day, mode)
                                : 0;
                              const level = day ? levelFor(value, mode) : 0;
                              const isPinned = pinnedDate === date;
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
                                  )}）· ${day.messages} 条助手消息`
                                : `${date} · 无本地记录`;
                              return (
                                <button
                                  key={date}
                                  type="button"
                                  data-testid={`heatmap-cell-${date}`}
                                  onMouseEnter={() => setHoveredDate(date)}
                                  onFocus={() => setHoveredDate(date)}
                                  onClick={() =>
                                    setPinnedDate((current) =>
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

                <div
                  data-testid="heatmap-focused-detail"
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5 text-[11px]">
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        {detailDate ?? "—"}
                      </span>
                      {pinnedDate ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-secondary)]">
                          <Pin className="h-2.5 w-2.5" /> 已固定
                        </span>
                      ) : (
                        <span className="text-[10px] text-[var(--text-muted)]">
                          点击日期可固定明细
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {detailDay ? (
                        <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                          {formatTokenCount(metricOfTotals(detailDay, mode))}
                        </span>
                      ) : (
                        <span className="text-[10.5px] text-[var(--text-muted)]">
                          无本地记录
                        </span>
                      )}
                      {pinnedDate && (
                        <button
                          type="button"
                          data-testid="heatmap-detail-unpin"
                          title="取消固定"
                          onClick={() => setPinnedDate(null)}
                          className="rounded-md p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {detailDay ? (
                    <>
                      <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10.5px] text-[var(--text-secondary)] sm:grid-cols-4">
                        <span>
                          输入{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailDay.inputTokens)}
                          </b>
                        </span>
                        <span>
                          输出{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailDay.outputTokens)}
                          </b>
                        </span>
                        <span>
                          缓存写{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailDay.cacheCreationTokens)}
                          </b>
                        </span>
                        <span>
                          缓存读{" "}
                          <b className="font-mono font-medium text-[var(--text-primary)]">
                            {formatTokenCount(detailDay.cacheReadTokens)}
                          </b>
                        </span>
                      </div>
                      <div className="mt-1 text-[10px] text-[var(--text-muted)]">
                        {detailDay.messages} 条助手消息 · 当日{" "}
                        {detailDay.projects.length} 个项目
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
                            return (
                              <button
                                key={
                                  project.projectId ?? project.projectName
                                }
                                type="button"
                                disabled={!clickable}
                                onClick={() =>
                                  project.projectId &&
                                  onOpenProject(project.projectId)
                                }
                                title={project.projectName}
                                className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-[10.5px] transition ${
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
                            );
                          })}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                      该日期没有本地日志记录（不代表当天一定没有使用，只代表本机日志中未找到）。
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    data-testid="heatmap-legend"
                    className="flex items-end gap-2.5 text-[9.5px] text-[var(--text-muted)]"
                  >
                    {legendLabels(mode).map((label, level) => (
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
                    {showTable ? "图表视图" : "表格视图"}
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
                            日期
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
                            消息
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...dayMap.values()]
                          .sort((a, b) => b.date.localeCompare(a.date))
                          .map((day) => (
                            <tr
                              key={day.date}
                              onClick={() => setPinnedDate(day.date)}
                              className={`cursor-pointer border-t border-[var(--border-hairline)]/60 transition ${
                                pinnedDate === day.date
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
                        {dayMap.size === 0 && (
                          <tr>
                            <td
                              colSpan={8}
                              className="px-2 py-3 text-center text-[var(--text-muted)]"
                            >
                              所选范围内无本地记录
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                    {missingDays > 0 && (
                      <div className="border-t border-[var(--border-hairline)]/60 px-2 py-1 text-[9.5px] text-[var(--text-muted)]">
                        另有 {missingDays} 天无本地记录（未逐日列出）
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
