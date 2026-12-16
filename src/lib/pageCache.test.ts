import { beforeEach, describe, expect, it } from "vitest";
import type {
  CliToolboxOverview,
  GlobalAiAssetsInventory,
  GlobalChangeItem,
  T3Overview,
} from "../types";
import {
  clearAllPageCaches,
  getCachedAiAssetsInventory,
  getCachedChangePool,
  getCachedCliToolboxOverview,
  getCachedT3Overview,
  getCachedTodayHighChanges,
  invalidateAiAssetsInventoryCache,
  invalidateCliToolboxOverviewCache,
  setCachedAiAssetsInventory,
  setCachedChangePool,
  setCachedCliToolboxOverview,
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

  it("caches and invalidates AI Assets inventory and CLI Toolbox overview", () => {
    const mockAssets = {
      plugins: [],
      marketplaces: [],
    } as unknown as GlobalAiAssetsInventory;
    const mockCli = {
      projectClis: [],
      externalTools: [],
    } as unknown as CliToolboxOverview;

    expect(getCachedAiAssetsInventory()).toBeNull();
    expect(getCachedCliToolboxOverview()).toBeNull();

    setCachedAiAssetsInventory(mockAssets);
    setCachedCliToolboxOverview(mockCli);
    expect(getCachedAiAssetsInventory()).toBe(mockAssets);
    expect(getCachedCliToolboxOverview()).toBe(mockCli);

    invalidateAiAssetsInventoryCache();
    expect(getCachedAiAssetsInventory()).toBeNull();
    expect(getCachedCliToolboxOverview()).toBe(mockCli);

    invalidateCliToolboxOverviewCache();
    expect(getCachedCliToolboxOverview()).toBeNull();

    setCachedAiAssetsInventory(mockAssets);
    setCachedCliToolboxOverview(mockCli);
    clearAllPageCaches();
    expect(getCachedAiAssetsInventory()).toBeNull();
    expect(getCachedCliToolboxOverview()).toBeNull();
  });
});
