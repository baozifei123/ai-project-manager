import { describe, expect, it } from "vitest";
import {
  CHART_PALETTE, buildDailyEngineSeries, donutArc, engineComposition, filterBillingRows,
  normalizeSegments, radarGuides, radarVertices,
  scatterLayout, sessionScatterLayout, sparklinePaths, tokenComposition, trackColor,
} from "./chartUtils";
import { emptyTotals } from "./tokenHeatmap";

const data = (...values: number[]) =>
  values.map((value, i) => ({ key: String(i), label: String(i), value }));

describe("proportions and donut geometry", () => {
  it("filters merged AGY data, conserves totals and never aliases WorkBuddy to T3", () => {
    const rows = ["antigravity", "agy", "claude", "codex", "workbuddy", "custom"].map(appType => ({
      appType, bucket: "2026-12-01", projectId: null, projectName: "", isRollup: false,
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 7, cacheCreationTokens: 1, messages: 1,
    }));
    const agy = filterBillingRows(rows, "antigravity");
    expect(agy).toEqual(rows.slice(0, 2));
    expect(filterBillingRows(rows, "other")).toEqual(rows.slice(-1));
    expect(filterBillingRows(rows, "all")).toBe(rows);
    expect(normalizeSegments(engineComposition(agy, "billed")).total).toBe(26);
    const { total, segments } = normalizeSegments(engineComposition(rows, "total"));
    expect(total).toBe(120);
    expect(segments.map(s => s.key)).toEqual(["claude", "antigravity", "codex", "workbuddy", "other"]);
    const direct = engineComposition([{ ...rows[0], appType: "t3" }], "total");
    expect(normalizeSegments(direct).segments[0].key).toBe("t3");
  });

  it("keeps segment offsets contiguous and conserves the total", () => {
    const { segments, total } = normalizeSegments(data(0, 1, 2, 3));
    expect(total).toBe(6);
    expect(segments.map(s => s.key)).toEqual(["1", "2", "3"]);
    expect(segments[0].offset).toBe(0);
    expect(segments[1].offset).toBeCloseTo(100 / 6);
    expect(segments[2].offset).toBeCloseTo(50);
    expect(segments.reduce((n, s) => n + s.pct, 0)).toBeCloseTo(100);
  });

  it("does not draw invalid values or manufacture empty shares", () => {
    for (const input of [[], data(0, -4, NaN, Infinity)]) {
      expect(normalizeSegments(input)).toEqual({ total: 0, segments: [] });
    }
    expect(donutArc(0, 0)).toBe("");
    expect(donutArc(0, NaN)).toBe("");
    expect(donutArc(10, 10, -1)).toBe("");
  });

  it("draws both halves of a single uninterrupted full circle", () => {
    const { segments: [s] } = normalizeSegments(data(0, 4, 0));
    expect(s.pct).toBe(100);
    const path = donutArc(s.offset, s.pct, 10);
    expect(path.startsWith("M0 -10")).toBe(true);
    expect(path.match(/A10 10/g)).toHaveLength(2);
    expect(path.endsWith(" -10")).toBe(true);
  });

  it("preserves a tiny slice instead of letting the gap consume it", () => {
    const { segments } = normalizeSegments(data(1e9, 1));
    const small = segments[1];
    expect(small.pct).toBeGreaterThan(0);
    const path = donutArc(small.offset, small.pct);
    expect(path).not.toMatch(/NaN|Infinity/);
    const [start, , end] = path.split(" A42 42 0 0 1 ");
    expect(start.slice(1)).not.toBe(end);
  });

  it("keeps explicit, category and track colors stable", () => {
    const input = data(0, 1, 2);
    const { segments } = normalizeSegments([...input, { ...input[0], value: 5, color: "teal" }]);
    expect(segments[0].color).toBe(CHART_PALETTE[1]);
    expect(segments.at(-1)?.color).toBe("teal");
    expect(trackColor("研发")).toBe(trackColor("研发"));
    expect(CHART_PALETTE).toContain(trackColor("未分组"));
  });

  it("includes each token class exactly once, independently of billed totals", () => {
    const parts = tokenComposition({ ...emptyTotals(), inputTokens: 3, outputTokens: 4,
      cacheReadTokens: 8, cacheCreationTokens: 5, billedTokens: 12 });
    expect(parts.map(p => [p.key, p.value])).toEqual([
      ["input", 3], ["output", 4], ["read", 8], ["write", 5],
    ]);
    expect(normalizeSegments(parts).total).toBe(20);
  });
});

describe("scatter layout", () => {
  const point = (tokens: number, score: number, commits = 0, sessions = 0) =>
    ({ tokens, score, commits, sessions });

  it("compresses outliers and projects the raw median onto the same scale", () => {
    const { bubbles, crossX, crossY, medianX, medianY } = scatterLayout([
      point(10, 20), point(100, 40), point(1e9, 90),
    ]);
    expect(medianX).toBe(100);
    expect(medianY).toBe(40);
    expect(crossX).toBe(bubbles[1].x);
    expect(crossY).toBe(60);
    expect(bubbles[1].x - bubbles[0].x).toBeGreaterThan(5);
    expect(bubbles[2].x).toBeCloseTo(100);
  });

  it("uses sessions only for missing burn and averages the middle pair", () => {
    const { max, medianX, medianY, bubbles } = scatterLayout([
      point(0, -1, 0, 10), point(30, 150, 4, 100),
    ]);
    expect(max).toBe(30);
    expect(medianX).toBe(20);
    expect(medianY).toBe(50);
    expect(bubbles.map(p => p.y)).toEqual([100, 0]);
  });

  it("keeps bubbles bounded and orders their area by commit count", () => {
    const { bubbles } = scatterLayout([point(1, 20, -4), point(1, 20, 3), point(1, 20, 9)]);
    expect(bubbles[0].radius).toBe(5);
    expect(bubbles[1].radius).toBeGreaterThan(5);
    expect(bubbles[1].radius).toBeLessThan(15);
    expect(bubbles[2].radius).toBe(15);
  });

  it("centers an empty X domain and rejects non-finite values", () => {
    expect(scatterLayout([]).bubbles).toEqual([]);
    const { bubbles, crossX } = scatterLayout([point(NaN, Infinity, NaN)]);
    expect(crossX).toBe(50);
    expect(bubbles[0]).toMatchObject({ x: 50, y: 100, radius: 5 });
  });
});

describe("radar geometry", () => {
  it("starts at twelve o'clock, advances clockwise and clamps scores", () => {
    const v = radarVertices([130, 50, -1, NaN], 60);
    expect(v[0]).toMatchObject({ x: 0, y: -60, score: 100 });
    expect(v[1].x).toBeCloseTo(30);
    expect(v[1].y).toBeCloseTo(0);
    expect(v.map(p => p.score)).toEqual([100, 50, 0, 0]);
  });

  it("draws concentric guide polygons for arbitrary axis counts", () => {
    const rings = radarGuides(5, 80);
    expect(rings).toHaveLength(4);
    rings.forEach((ring, i) => {
      expect(ring).toHaveLength(5);
      for (const p of ring) expect(Math.hypot(p.x, p.y)).toBeCloseTo((i + 1) * 20);
    });
    expect(radarVertices([], 50)).toEqual([]);
  });
});

describe("sparkline geometry", () => {
  it("spans the full width and closes the filled area at the baseline", () => {
    expect(sparklinePaths([0, 10, 5], 100, 20)).toEqual({
      points: "0,20 50,0 100,10", area: "M0,20 L0,20 50,0 100,10 L100,20 Z",
    });
  });

  it("handles absent, single and flat thirty-day series", () => {
    expect(sparklinePaths([], 100, 20)).toEqual({ points: "", area: "" });
    expect(sparklinePaths([5], 100, 20).points).toBe("0,0 100,0");
    const flat = sparklinePaths(Array(30).fill(0), 116, 24).points.split(" ");
    expect(flat).toHaveLength(30);
    expect(flat.every(p => p.endsWith(",24"))).toBe(true);
    expect(flat.at(-1)).toBe("116,24");
  });
});

describe("daily engine stacked series and session scatter", () => {
  it("builds per-day stacked engine bars for both cost and tokens with per-row cost resolution", () => {
    const rows = [
      {
        bucket: "2026-12-23", projectId: "p1", projectName: "甲", appType: "claude",
        isRollup: false, inputTokens: 100_000, outputTokens: 10_000, cacheCreationTokens: 0,
        cacheReadTokens: 500_000, messages: 3, costUsd: 2.0,
      },
      {
        bucket: "2026-12-23", projectId: "p1", projectName: "甲", appType: "antigravity",
        isRollup: false, inputTokens: 1_000_000, outputTokens: 0, cacheCreationTokens: 0,
        cacheReadTokens: 0, messages: 2, costUsd: 0,
      },
    ];
    const costSeries = buildDailyEngineSeries({
      rows,
      buckets: ["2026-12-22", "2026-12-23"],
      hasRealCost: true,
      metric: "cost",
      mode: "total",
    });
    expect(costSeries.engines).toEqual(["claude", "antigravity"]);
    expect(costSeries.points[0].totalValue).toBe(0);
    // $2.00 real (claude) + $3.00 estimated (1M input agy) = $5.00
    expect(costSeries.points[1].totalCostUsd).toBeCloseTo(5.0, 5);
    expect(costSeries.points[1].costEstimated).toBe(true);
    expect(costSeries.points[1].segments).toHaveLength(2);
  });

  it("computes log-scaled session scatter coordinates and bounded radii", () => {
    const res = sessionScatterLayout([
      { turns: 2, tokens: 10_000, bloatScore: 10 },
      { turns: 20, tokens: 1_000_000, bloatScore: 50 },
      { turns: 200, tokens: 100_000_000, bloatScore: 95 },
    ]);
    expect(res.medianTurns).toBe(20);
    expect(res.medianTokens).toBe(1_000_000);
    expect(res.bubbles[0].x).toBeLessThan(res.bubbles[1].x);
    expect(res.bubbles[1].x).toBeLessThan(res.bubbles[2].x);
    expect(res.bubbles[2].y).toBeLessThan(res.bubbles[1].y);
    expect(res.bubbles[2].radius).toBeGreaterThan(res.bubbles[0].radius);
  });
});
