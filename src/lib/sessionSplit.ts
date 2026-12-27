export const DEFAULT_DETAIL_WIDTH = 480;
export const NARROW_SPLIT_BREAKPOINT = 1080;

export function neighbor(ids: string[], id: string, direction: 1 | -1) {
  const index = ids.indexOf(id);
  return index < 0 ? null : ids[index + direction] ?? null;
}

export function afterArchive(ids: string[], id: string) {
  return neighbor(ids, id, 1) ?? neighbor(ids, id, -1);
}

export function earlierLimit(count: number) {
  return [60, 120, 200].find((n) => n > count) ?? 200;
}

export function detailWidth(width: number, container: number) {
  const max = Math.min(900, Math.max(container / 2, container - 360));
  return Math.min(max, Math.max(320, width));
}

export function isNarrowSplitContainer(containerWidth: number): boolean {
  return containerWidth > 0 && containerWidth < NARROW_SPLIT_BREAKPOINT;
}

export function writeLruCache<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries = 40
) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function readLruCache<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const val = cache.get(key);
  if (val !== undefined) {
    cache.delete(key);
    cache.set(key, val);
  }
  return val;
}
