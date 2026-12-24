import type {
  TokenRangeRow,
  TokenSeriesAppFilter,
  TokenSeriesRow,
} from "../types";

export type MetricMode = "total" | "billed";
export type RangePresetKey = "30d" | "12w" | "6m" | "1y" | "month" | "custom";

export const ALL_PROJECTS = "__all__";
export const UNASSIGNED = "__unassigned__";
export const UNASSIGNED_BUCKET_PREFIX = "__unassigned__:";

export function unassignedBucketFilterKey(projectName: string): string {
  return `${UNASSIGNED_BUCKET_PREFIX}${projectName}`;
}

export const APP_FILTER_LABELS: Record<TokenSeriesAppFilter, string> = {
  all: "全部工具",
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  other: "其他工具",
};

// Fixed daily thresholds: the same token value keeps the same color in every range.
export const THRESHOLDS: Record<MetricMode, [number, number, number]> = {
  total: [1_000_000, 10_000_000, 50_000_000],
  billed: [100_000, 500_000, 2_000_000],
};

// Fixed hourly thresholds for 24h / today bar charts.
export const HOURLY_THRESHOLDS: Record<MetricMode, [number, number, number]> = {
  total: [500_000, 5_000_000, 20_000_000],
  billed: [50_000, 250_000, 1_000_000],
};

export const LEVEL_CLASS = [
  "bg-[var(--surface-subtle)] border border-[var(--border-hairline)]/60",
  "bg-[var(--heat-1)]",
  "bg-[var(--heat-2)]",
  "bg-[var(--heat-3)]",
  "bg-[var(--heat-4)]",
] as const;

export interface UsageTotals {
  totalTokens: number;
  billedTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  messages: number;
  costUsd: number;
}

export interface ProjectAggregate extends UsageTotals {
  projectId: string | null;
  projectName: string;
  isRollup?: boolean;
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

// All calendar math stays in local time; the backend buckets by local time too.
export function toLocalIso(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function todayIso(): string {
  return toLocalIso(new Date());
}

export function parseLocalIso(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

export function isIsoDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(parseLocalIso(value).getTime())
  );
}

export function addDaysIso(iso: string, days: number): string {
  const date = parseLocalIso(iso);
  date.setDate(date.getDate() + days);
  return toLocalIso(date);
}

export function addMonthsIso(iso: string, months: number): string {
  const date = parseLocalIso(iso);
  const day = date.getDate();
  const target = new Date(date.getFullYear(), date.getMonth() + months, day);
  if (target.getDate() !== day) target.setDate(0);
  return toLocalIso(target);
}

export function dayCount(start: string, end: string): number {
  const millis = parseLocalIso(end).getTime() - parseLocalIso(start).getTime();
  return Math.round(millis / 86_400_000) + 1;
}

export function enumerateDays(start: string, end: string): string[] {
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

export function emptyTotals(): UsageTotals {
  return {
    totalTokens: 0,
    billedTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    messages: 0,
    costUsd: 0,
  };
}

export function addTotals(target: UsageTotals, source: UsageTotals): void {
  target.totalTokens += source.totalTokens;
  target.billedTokens += source.billedTokens;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheCreationTokens += source.cacheCreationTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.messages += source.messages;
  target.costUsd += source.costUsd;
}

export function rowTotals(
  row: Pick<
    TokenRangeRow,
    | "inputTokens"
    | "outputTokens"
    | "cacheCreationTokens"
    | "cacheReadTokens"
    | "messages"
    | "costUsd"
  >
): UsageTotals {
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
    costUsd: row.costUsd ?? 0,
  };
}

/**
 * Standard Prompt Cache hit rate: `cache_read / (input + cache_creation + cache_read)`.
 */
export function calcCacheHitRate(t: UsageTotals): number | null {
  const denom = t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens;
  if (denom <= 0) return null;
  return t.cacheReadTokens / denom;
}

/**
 * Fallback cost estimation (Claude Sonnet-class standard list rates per 1M tokens)
 * used only when `costUsd` is unavailable (e.g. `.jsonl` fallback or 0-cost rows).
 */
export function estimateCostUsd(
  t: Pick<
    UsageTotals,
    "inputTokens" | "outputTokens" | "cacheCreationTokens" | "cacheReadTokens"
  >
): number {
  return (
    (t.inputTokens * 3.0 +
      t.outputTokens * 15.0 +
      t.cacheCreationTokens * 3.75 +
      t.cacheReadTokens * 0.3) /
    1_000_000
  );
}

export function resolveCostUsd(
  t: UsageTotals,
  hasRealCost: boolean
): { usd: number; estimated: boolean } {
  if (hasRealCost && t.costUsd > 0) {
    return { usd: t.costUsd, estimated: false };
  }
  return { usd: estimateCostUsd(t), estimated: t.totalTokens > 0 };
}

/**
 * Per-row cost aggregation: rows with real gateway `costUsd > 0` contribute exact USD,
 * while 0-cost rows with tokens contribute estimated USD so mixed totals never silently
 * drop 0-cost rows or mislabel estimated sums as exact `$`.
 */
export function resolveRowsCostUsd(
  rows: Pick<
    TokenRangeRow,
    | "inputTokens"
    | "outputTokens"
    | "cacheCreationTokens"
    | "cacheReadTokens"
    | "messages"
    | "costUsd"
  >[],
  hasRealCost: boolean
): { usd: number; estimated: boolean } {
  let usd = 0;
  let anyEstimated = false;
  for (const row of rows) {
    const t = rowTotals(row);
    if (hasRealCost && t.costUsd > 0) {
      usd += t.costUsd;
    } else if (t.totalTokens > 0) {
      usd += estimateCostUsd(t);
      anyEstimated = true;
    }
  }
  return { usd, estimated: anyEstimated };
}

export function formatCostUsd(usd: number, estimated: boolean): string {
  const prefix = estimated ? "~$" : "$";
  if (usd >= 100) return `${prefix}${usd.toFixed(0)}`;
  if (usd >= 10) return `${prefix}${usd.toFixed(1)}`;
  if (usd >= 0.01) return `${prefix}${usd.toFixed(2)}`;
  if (usd > 0) return `${prefix}<0.01`;
  return "$0.00";
}

export function metricOfTotals(totals: UsageTotals, mode: MetricMode): number {
  return mode === "total" ? totals.totalTokens : totals.billedTokens;
}

export function matchesFilter(
  row: Pick<TokenRangeRow, "projectId"> & { projectName?: string },
  filter: string
): boolean {
  if (filter === ALL_PROJECTS) return true;
  if (filter === UNASSIGNED) return row.projectId == null;
  if (filter.startsWith(UNASSIGNED_BUCKET_PREFIX)) {
    return (
      row.projectId == null &&
      row.projectName === filter.slice(UNASSIGNED_BUCKET_PREFIX.length)
    );
  }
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

export function buildSeriesBucketMap(
  rows: TokenSeriesRow[]
): Map<string, DayAggregate> {
  const map = new Map<string, DayAggregate>();
  for (const row of rows) {
    const totals = rowTotals(row);
    let bucket = map.get(row.bucket);
    if (!bucket) {
      bucket = { date: row.bucket, ...emptyTotals(), projects: [] };
      map.set(row.bucket, bucket);
    }
    addTotals(bucket, totals);
    let project = bucket.projects.find(
      (entry) =>
        entry.projectId === row.projectId &&
        entry.projectName === row.projectName
    );
    if (!project) {
      project = {
        projectId: row.projectId,
        projectName: row.projectName,
        isRollup: row.isRollup,
        ...emptyTotals(),
      };
      bucket.projects.push(project);
    }
    addTotals(project, totals);
  }
  return map;
}

export function levelFor(
  value: number,
  mode: MetricMode,
  granularity: "day" | "hour" = "day"
): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0) return 0;
  const [first, second, third] =
    granularity === "hour" ? HOURLY_THRESHOLDS[mode] : THRESHOLDS[mode];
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

export function legendLabels(
  mode: MetricMode,
  granularity: "day" | "hour" = "day"
): string[] {
  const [first, second, third] =
    granularity === "hour" ? HOURLY_THRESHOLDS[mode] : THRESHOLDS[mode];
  return [
    "无",
    `≤${formatThreshold(first)}`,
    `≤${formatThreshold(second)}`,
    `≤${formatThreshold(third)}`,
    `>${formatThreshold(third)}`,
  ];
}
