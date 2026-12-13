import type { GlobalChangeItem, T3Overview } from "../types";

// Module-level SWR caches so switching top-level views renders in 0 ms
// while revalidating silently in the background.

const t3OverviewCache = new Map<string, T3Overview>();
let todayHighChangesCache: GlobalChangeItem[] | null = null;
const changePoolCache = new Map<string, GlobalChangeItem[]>();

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

export function clearAllPageCaches(): void {
  t3OverviewCache.clear();
  todayHighChangesCache = null;
  changePoolCache.clear();
}
