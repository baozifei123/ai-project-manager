import { describe, expect, it } from "vitest";
import {
  DEFAULT_DETAIL_WIDTH,
  afterArchive,
  detailWidth,
  earlierLimit,
  isNarrowSplitContainer,
  neighbor,
  readLruCache,
  writeLruCache,
} from "./sessionSplit";

describe("sessionSplit helpers", () => {
  it("computes neighbor and post-archive fallback cleanly", () => {
    const ids = ["a", "b", "c"];
    expect(neighbor(ids, "a", -1)).toBeNull();
    expect(neighbor(ids, "a", 1)).toBe("b");
    expect(neighbor(ids, "c", 1)).toBeNull();
    expect(afterArchive(ids, "b")).toBe("c");
    expect(afterArchive(ids, "c")).toBe("b");
    expect(afterArchive(["only"], "only")).toBeNull();
  });

  it("steps earlier preview limits up to 200", () => {
    expect(earlierLimit(24)).toBe(60);
    expect(earlierLimit(60)).toBe(120);
    expect(earlierLimit(120)).toBe(200);
    expect(earlierLimit(200)).toBe(200);
  });

  it("clamps detail width and classifies narrow containers", () => {
    expect(detailWidth(200, 1200)).toBe(320);
    expect(detailWidth(DEFAULT_DETAIL_WIDTH, 1200)).toBe(480);
    expect(detailWidth(1200, 1200)).toBe(840);
    expect(isNarrowSplitContainer(960)).toBe(true);
    expect(isNarrowSplitContainer(1200)).toBe(false);
  });

  it("evicts oldest entries in LRU order and refreshes on read", () => {
    const cache = new Map<string, number>();
    writeLruCache(cache, "a", 1, 2);
    writeLruCache(cache, "b", 2, 2);
    expect(readLruCache(cache, "a")).toBe(1);
    writeLruCache(cache, "c", 3, 2);
    expect(cache.has("b")).toBe(false);
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });
});
