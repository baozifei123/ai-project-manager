import { beforeEach, describe, expect, it } from "vitest";
import type { GlobalChangeItem, T3Overview } from "../types";
import {
  clearAllPageCaches,
  getCachedChangePool,
  getCachedT3Overview,
  getCachedTodayHighChanges,
  setCachedChangePool,
  setCachedT3Overview,
  setCachedTodayHighChanges,
} from "./pageCache";

describe("pageCache", () => {
  beforeEach(() => {
    clearAllPageCaches();
  });

  it("caches and clears T3 overview (case-insensitive home override), Today high changes, and Change Pool buckets", () => {
    const mockOverview = { totalProjects: 3 } as unknown as T3Overview;
    const mockOpen = [{ id: "1" }] as unknown as GlobalChangeItem[];
    const mockAll = [{ id: "1" }, { id: "2" }] as unknown as GlobalChangeItem[];

    expect(getCachedT3Overview(null)).toBeNull();
    setCachedT3Overview(null, mockOverview);
    expect(getCachedT3Overview(null)).toBe(mockOverview);

    setCachedT3Overview("C:\\Users\\Demo\\.t3", mockOverview);
    expect(getCachedT3Overview("c:\\users\\demo\\.t3")).toBe(mockOverview);

    setCachedTodayHighChanges(mockOpen);
    expect(getCachedTodayHighChanges()).toBe(mockOpen);

    setCachedChangePool(false, mockOpen);
    setCachedChangePool(true, mockAll);
    expect(getCachedChangePool(false)).toBe(mockOpen);
    expect(getCachedChangePool(true)).toBe(mockAll);

    clearAllPageCaches();
    expect(getCachedT3Overview(null)).toBeNull();
    expect(getCachedTodayHighChanges()).toBeNull();
    expect(getCachedChangePool(false)).toBeNull();
  });
});
