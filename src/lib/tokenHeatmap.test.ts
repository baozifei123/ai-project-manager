import { describe, expect, it } from "vitest";
import {
  buildDayMap,
  calcCacheHitRate,
  formatCostUsd,
  formatTokenCount,
  legendLabels,
  levelFor,
  matchesFilter,
  presetRange,
  resolveCostUsd,
  resolveRowsCostUsd,
  unassignedBucketFilterKey,
} from "./tokenHeatmap";
import type { TokenRangeRow } from "../types";

function row(
  date: string,
  projectId: string | null,
  projectName: string,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  messages: number
): TokenRangeRow {
  return {
    date,
    projectId,
    projectName,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    messages,
  };
}

describe("TokenHeatmapCard helpers", () => {
  it("uses fixed thresholds so a value keeps its color across ranges", () => {
    expect(levelFor(0, "total")).toBe(0);
    expect(levelFor(1_000_000, "total")).toBe(1);
    expect(levelFor(1_000_001, "total")).toBe(2);
    expect(levelFor(10_000_000, "total")).toBe(2);
    expect(levelFor(50_000_001, "total")).toBe(4);
    expect(levelFor(100_000, "billed")).toBe(1);
    expect(levelFor(500_001, "billed")).toBe(3);
    expect(levelFor(2_000_001, "billed")).toBe(4);
  });

  it("labels the legend with the fixed bucket boundaries", () => {
    expect(legendLabels("total")).toEqual([
      "无",
      "≤1M",
      "≤10M",
      "≤50M",
      ">50M",
    ]);
    expect(legendLabels("billed")).toEqual([
      "无",
      "≤100K",
      "≤500K",
      "≤2M",
      ">2M",
    ]);
    expect(legendLabels("total", "hour")).toEqual([
      "无",
      "≤500K",
      "≤5M",
      "≤20M",
      ">20M",
    ]);
    expect(levelFor(600_000, "total", "hour")).toBe(2);
  });

  it("anchors preset ranges on the local today", () => {
    expect(presetRange("30d", "2026-11-29")).toEqual({
      start: "2026-10-31",
      end: "2026-11-29",
    });
    expect(presetRange("12w", "2026-11-29")).toEqual({
      start: "2026-09-07",
      end: "2026-11-29",
    });
    expect(presetRange("month", "2026-11-29")).toEqual({
      start: "2026-11-01",
      end: "2026-11-29",
    });
    expect(presetRange("6m", "2026-11-29")).toEqual({
      start: "2026-05-30",
      end: "2026-11-29",
    });
    expect(presetRange("1y", "2026-11-29")).toEqual({
      start: "2025-11-30",
      end: "2026-11-29",
    });
  });

  it("merges sparse day/project rows without inventing missing days", () => {
    const days = buildDayMap([
      row("2026-11-29", "p1", "项目一", 100, 20, 30, 850, 2),
      row("2026-11-29", "p1", "项目一", 50, 10, 5, 100, 1),
      row("2026-11-29", null, "未归属", 7, 3, 0, 0, 1),
      row("2026-11-28", "p1", "项目一", 1000, 200, 300, 5000, 4),
    ]);
    expect(days.size).toBe(2);
    const today = days.get("2026-11-29");
    expect(today).toBeDefined();
    expect(today!.totalTokens).toBe(1175);
    expect(today!.billedTokens).toBe(225);
    expect(today!.messages).toBe(4);
    expect(today!.projects).toHaveLength(2);
    expect(today!.projects[0].totalTokens).toBe(1165);
    expect(today!.projects[1].projectId).toBeNull();
    expect(formatTokenCount(today!.totalTokens)).toBe("1.2K");
  });

  it("computes Prompt Cache hit rate and prefers real cc-switch cost over estimate", () => {
    const t = {
      totalTokens: 1_100_000,
      billedTokens: 300_000,
      inputTokens: 100_000,
      outputTokens: 100_000,
      cacheCreationTokens: 100_000,
      cacheReadTokens: 800_000,
      messages: 10,
      costUsd: 2.34,
    };
    // 800k / (100k + 100k + 800k) = 0.8 (excludes outputTokens)
    expect(calcCacheHitRate(t)).toBeCloseTo(0.8, 5);
    const real = resolveCostUsd(t, true);
    expect(real.estimated).toBe(false);
    expect(formatCostUsd(real.usd, real.estimated)).toBe("$2.34");
    const est = resolveCostUsd({ ...t, costUsd: 0 }, false);
    expect(est.estimated).toBe(true);
    expect(formatCostUsd(est.usd, est.estimated)).toBe("~$2.42");
  });

  it("resolves mixed real-cost and 0-cost rows per row without dropping 0-cost tokens", () => {
    const rows = [
      { ...row("2026-12-20", "p1", "甲", 100_000, 10_000, 0, 500_000, 3), costUsd: 2.0 },
      { ...row("2026-12-20", "p1", "甲", 1_000_000, 0, 0, 0, 5), costUsd: 0 },
    ];
    const mixed = resolveRowsCostUsd(rows, true);
    expect(mixed.estimated).toBe(true);
    // $2.00 real + 1M * $3.00/1M = $5.00
    expect(mixed.usd).toBeCloseTo(5.0, 5);

    const exact = resolveRowsCostUsd([rows[0]], true);
    expect(exact.estimated).toBe(false);
    expect(exact.usd).toBeCloseTo(2.0, 5);
  });

  it("filters specific unassigned buckets without colliding across engines", () => {
    const agyRow = row("2026-12-20", null, "Antigravity（未归属）", 100, 0, 0, 0, 1);
    const claudeRow = row("2026-12-20", null, "未归属", 100, 0, 0, 0, 1);
    const key = unassignedBucketFilterKey("Antigravity（未归属）");
    expect(matchesFilter(agyRow, key)).toBe(true);
    expect(matchesFilter(claudeRow, key)).toBe(false);
  });
});
