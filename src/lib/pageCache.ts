import type {
  CliToolboxOverview,
  GlobalAiAssetsInventory,
  GlobalChangeItem,
  PeriodReport,
  RankingsSnapshot,
  ShowcaseSnapshot,
  T3Overview,
} from "../types";

// Module-level SWR caches so switching top-level views renders in 0 ms
// while revalidating silently in the background.

const t3OverviewCache = new Map<string, T3Overview>();
let todayHighChangesCache: GlobalChangeItem[] | null = null;
const changePoolCache = new Map<string, GlobalChangeItem[]>();
let aiAssetsInventoryCache: GlobalAiAssetsInventory | null = null;
let cliToolboxOverviewCache: CliToolboxOverview | null = null;
const periodReportCache = new Map<string, PeriodReport>();
const rankingsSnapshotCache = new Map<string, RankingsSnapshot>();
const showcaseSnapshotCache = new Map<string, ShowcaseSnapshot>();

function t3Key(homeOverride: string | null): string {
  return (homeOverride ?? "__default__").toLowerCase();
}

export function getCachedT3Overview(homeOverride: string | null): T3Overview | null {
  return t3OverviewCache.get(t3Key(homeOverride)) ?? null;
}

export function setCachedT3Overview(
  homeOverride: string | null,
  overview: T3Overview
): void {
  t3OverviewCache.set(t3Key(homeOverride), overview);
}

export function invalidateT3OverviewCache(): void {
  t3OverviewCache.clear();
}

export function getCachedTodayHighChanges(): GlobalChangeItem[] | null {
  return todayHighChangesCache;
}

export function setCachedTodayHighChanges(items: GlobalChangeItem[]): void {
  todayHighChangesCache = items;
}

export function getCachedChangePool(includeClosed: boolean): GlobalChangeItem[] | null {
  return changePoolCache.get(includeClosed ? "all" : "open") ?? null;
}

export function setCachedChangePool(
  includeClosed: boolean,
  items: GlobalChangeItem[]
): void {
  changePoolCache.set(includeClosed ? "all" : "open", items);
}

export function getCachedAiAssetsInventory(): GlobalAiAssetsInventory | null {
  return aiAssetsInventoryCache;
}

export function setCachedAiAssetsInventory(inv: GlobalAiAssetsInventory): void {
  aiAssetsInventoryCache = inv;
}

export function invalidateAiAssetsInventoryCache(): void {
  aiAssetsInventoryCache = null;
}

export function getCachedCliToolboxOverview(): CliToolboxOverview | null {
  return cliToolboxOverviewCache;
}

export function setCachedCliToolboxOverview(ov: CliToolboxOverview): void {
  cliToolboxOverviewCache = ov;
}

export function invalidateCliToolboxOverviewCache(): void {
  cliToolboxOverviewCache = null;
}

export function getCachedPeriodReport(rangeKey: string): PeriodReport | null {
  return periodReportCache.get(rangeKey) ?? null;
}

export function setCachedPeriodReport(rangeKey: string, report: PeriodReport): void {
  if (periodReportCache.size > 16) {
    const first = periodReportCache.keys().next().value;
    if (first) periodReportCache.delete(first);
  }
  periodReportCache.set(rangeKey, report);
}

export function invalidatePeriodReportCache(): void {
  periodReportCache.clear();
}

export function getCachedRankingsSnapshot(rangeKey: string): RankingsSnapshot | null {
  return rankingsSnapshotCache.get(rangeKey) ?? null;
}

export function setCachedRankingsSnapshot(
  rangeKey: string,
  snap: RankingsSnapshot
): void {
  if (rankingsSnapshotCache.size > 16) {
    const first = rankingsSnapshotCache.keys().next().value;
    if (first) rankingsSnapshotCache.delete(first);
  }
  rankingsSnapshotCache.set(rangeKey, snap);
}

export function invalidateRankingsSnapshotCache(): void {
  rankingsSnapshotCache.clear();
}

export function getCachedShowcaseSnapshot(
  rangeKey: string
): ShowcaseSnapshot | null {
  return showcaseSnapshotCache.get(rangeKey) ?? null;
}

export function setCachedShowcaseSnapshot(
  rangeKey: string,
  snap: ShowcaseSnapshot
): void {
  if (showcaseSnapshotCache.size > 16) {
    const first = showcaseSnapshotCache.keys().next().value;
    if (first) showcaseSnapshotCache.delete(first);
  }
  showcaseSnapshotCache.set(rangeKey, snap);
}

export function invalidateShowcaseSnapshotCache(): void {
  showcaseSnapshotCache.clear();
}

export function clearAllPageCaches(): void {
  t3OverviewCache.clear();
  todayHighChangesCache = null;
  changePoolCache.clear();
  aiAssetsInventoryCache = null;
  cliToolboxOverviewCache = null;
  periodReportCache.clear();
  rankingsSnapshotCache.clear();
  showcaseSnapshotCache.clear();
}
