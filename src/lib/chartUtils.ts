import type { TokenSeriesAppFilter, TokenSeriesRow } from "../types";
import {
  APP_FILTER_LABELS,
  estimateCostUsd,
  metricOfTotals,
  rowTotals,
  type MetricMode,
  type UsageTotals,
} from "./tokenHeatmap";

export const CHART_PALETTE = [
  "#5686df", "#26a38e", "#9574db", "#da9447",
  "#d46f87", "#419ebf", "#93a450", "#8793a6",
] as const;

export const ENGINE_COLORS = {
  claude: "#db825d", antigravity: "#26a38e", codex: "#5686df",
  t3: "#9574db", workbuddy: "#da9447", other: "#8793a6",
};

export const STATUS_COLORS = {
  used: "#26a38e", unused: "#da9447", agy_ghost: "#d46f87",
  all_disabled: "#8793a6", unknown: "#5686df",
};

export type BillingEngine = Exclude<TokenSeriesAppFilter, "all"> | "t3";
export const ENGINE_ORDER: BillingEngine[] = ["claude", "antigravity", "codex", "t3", "workbuddy", "other"];

export function billingEngine(app: string): BillingEngine {
  const low = app.trim().toLowerCase();
  if (low === "agy" || low === "antigravity") return "antigravity";
  return ENGINE_ORDER.find(k => k === low) ?? "other";
}

export function engineChartLabel(key: BillingEngine): string {
  return key === "t3" ? "T3" : key === "antigravity" ? "AGY" : APP_FILTER_LABELS[key];
}

export interface DailyEngineSegment {
  engine: BillingEngine;
  label: string;
  color: string;
  value: number;
  tokens: number;
  costUsd: number;
  costEstimated: boolean;
}

export interface DailyEngineBarPoint {
  bucket: string;
  totalValue: number;
  totalTokens: number;
  totalCostUsd: number;
  costEstimated: boolean;
  messages: number;
  segments: DailyEngineSegment[];
}

export function buildDailyEngineSeries(params: {
  rows: readonly TokenSeriesRow[];
  buckets: readonly string[];
  hasRealCost: boolean;
  metric: "tokens" | "cost";
  mode: MetricMode;
}): { points: DailyEngineBarPoint[]; engines: BillingEngine[]; maxValue: number } {
  const { rows, buckets, hasRealCost, metric, mode } = params;
  const byBucket = new Map<
    string,
    Map<
      BillingEngine,
      { tokens: number; costUsd: number; costEstimated: boolean; messages: number }
    >
  >();
  const activeEngines = new Set<BillingEngine>();

  for (const row of rows) {
    const eng = billingEngine(row.appType);
    const t = rowTotals(row);
    const tok = metricOfTotals(t, mode);
    let cost = 0;
    let est = false;
    if (hasRealCost && t.costUsd > 0) {
      cost = t.costUsd;
    } else if (t.totalTokens > 0) {
      cost = estimateCostUsd(t);
      est = true;
    }
    if (tok <= 0 && cost <= 0) continue;
    activeEngines.add(eng);
    let bMap = byBucket.get(row.bucket);
    if (!bMap) {
      bMap = new Map();
      byBucket.set(row.bucket, bMap);
    }
    const cur = bMap.get(eng) ?? { tokens: 0, costUsd: 0, costEstimated: false, messages: 0 };
    cur.tokens += tok;
    cur.costUsd += cost;
    if (est && cost > 0) cur.costEstimated = true;
    cur.messages += t.messages;
    bMap.set(eng, cur);
  }

  const engines = ENGINE_ORDER.filter(e => activeEngines.has(e));
  let maxValue = 0;
  const points: DailyEngineBarPoint[] = buckets.map(bucket => {
    const bMap = byBucket.get(bucket);
    const segments: DailyEngineSegment[] = [];
    let totalValue = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    let costEstimated = false;
    let messages = 0;
    if (bMap) {
      for (const eng of engines) {
        const entry = bMap.get(eng);
        if (!entry) continue;
        const val = metric === "cost" ? entry.costUsd : entry.tokens;
        if (val <= 0) continue;
        segments.push({
          engine: eng,
          label: engineChartLabel(eng),
          color: ENGINE_COLORS[eng],
          value: val,
          tokens: entry.tokens,
          costUsd: entry.costUsd,
          costEstimated: entry.costEstimated,
        });
        totalValue += val;
        totalTokens += entry.tokens;
        totalCostUsd += entry.costUsd;
        if (entry.costEstimated && entry.costUsd > 0) costEstimated = true;
        messages += entry.messages;
      }
    }
    if (totalValue > maxValue) maxValue = totalValue;
    return {
      bucket,
      totalValue,
      totalTokens,
      totalCostUsd,
      costEstimated,
      messages,
      segments,
    };
  });

  return { points, engines, maxValue: maxValue > 0 ? maxValue : 1 };
}

// Some sources merge AGY turns after querying the other apps, even for an AGY-only request.
export function filterBillingRows(rows: TokenSeriesRow[], filter: TokenSeriesAppFilter) {
  return filter === "all" ? rows : rows.filter(row => billingEngine(row.appType) === filter);
}

export function engineComposition(rows: readonly TokenSeriesRow[], mode: MetricMode) {
  const byApp = new Map<BillingEngine, number>();
  for (const row of rows) {
    const key = billingEngine(row.appType);
    const val = metricOfTotals(rowTotals(row), mode);
    byApp.set(key, (byApp.get(key) ?? 0) + val);
  }
  return ENGINE_ORDER.map(key => ({
    key, value: byApp.get(key) ?? 0, color: ENGINE_COLORS[key],
    label: key === "t3" ? "T3" : key === "antigravity" ? "AGY" : APP_FILTER_LABELS[key],
  }));
}

export interface ChartDatum<K extends string = string> {
  key: K;
  label: string;
  value: number;
  color?: string;
}

// The same track keeps its color when the board is sorted or filtered.
export function trackColor(key: string) {
  let hash = 0;
  for (const ch of key) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  return CHART_PALETTE[hash % CHART_PALETTE.length];
}

export function tokenComposition(t: UsageTotals): ChartDatum[] {
  return [
    { key: "input", label: "输入", value: t.inputTokens, color: CHART_PALETTE[0] },
    { key: "output", label: "输出", value: t.outputTokens, color: CHART_PALETTE[2] },
    { key: "read", label: "缓存读取", value: t.cacheReadTokens, color: CHART_PALETTE[1] },
    { key: "write", label: "缓存写入", value: t.cacheCreationTokens, color: CHART_PALETTE[3] },
  ];
}

const positive = (n: number) => Number.isFinite(n) && n > 0 ? n : 0;
const score = (n: number) => Math.min(100, positive(n));

export function normalizeSegments<K extends string>(data: readonly ChartDatum<K>[]) {
  const total = data.reduce((sum, d) => sum + positive(d.value), 0);
  let offset = 0;
  const segments = data.flatMap((d, index) => {
    if (!positive(d.value)) return [];
    const pct = (d.value / total) * 100;
    const segment = { ...d, pct, offset, color: d.color ?? CHART_PALETTE[index % CHART_PALETTE.length] };
    offset += pct;
    return [segment];
  });
  return { total, segments };
}

const turn = Math.PI * 2;

function polar(fraction: number, radius: number) {
  const angle = fraction * turn;
  return { x: Math.sin(angle) * radius, y: -Math.cos(angle) * radius };
}

// Center at (0, 0). Two half arcs also cover a complete circle without a seam.
export function donutArc(offset: number, pct: number, radius = 42) {
  if (!positive(pct) || !positive(radius) || !Number.isFinite(offset)) return "";
  const span = Math.min(100, pct) / 100;
  const gap = span === 1 ? 0 : Math.min(0.005, span / 5);
  const start = polar(offset / 100 + gap / 2, radius);
  const mid = polar(offset / 100 + span / 2, radius);
  const end = polar(offset / 100 + span - gap / 2, radius);
  const arc = `A${radius} ${radius} 0 0 1`;
  return `M${start.x} ${start.y} ${arc} ${mid.x} ${mid.y} ${arc} ${end.x} ${end.y}`;
}

function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}

export interface ScatterValue {
  tokens: number;
  sessions: number;
  commits: number;
  score: number;
}

export function scatterLayout<T extends ScatterValue>(points: readonly T[]) {
  const values = points.map(p => positive(p.tokens) || positive(p.sessions));
  const scores = points.map(p => score(p.score));
  const max = values.reduce((a, b) => Math.max(a, b), 0);
  const medianX = median(values);
  const medianY = median(scores);
  // Compress the long tail, while keeping small projects apart.
  const unit = Math.max(1, medianX / 5);
  const scaleX = (x: number) => max ? 100 * Math.log1p(x / unit) / Math.log1p(max / unit) : 50;
  const maxCommits = points.reduce((n, p) => Math.max(n, positive(p.commits)), 1);
  return {
    medianX, medianY, crossX: scaleX(medianX), crossY: 100 - medianY, max,
    bubbles: points.map((point, i) => ({
      point, x: scaleX(values[i]), y: 100 - scores[i],
      radius: Math.sqrt(25 + 200 * positive(point.commits) / maxCommits),
    })),
  };
}

export function radarVertices(values: readonly number[], radius: number) {
  return values.map((value, i) => ({
    ...polar(i / values.length, positive(radius) * score(value) / 100),
    score: score(value),
  }));
}

export function radarGuides(count: number, radius: number, rings = 4) {
  return Array.from({ length: rings }, (_, i) =>
    radarVertices(Array(count).fill(100 * (i + 1) / rings), radius)
  );
}

export interface SessionScatterValue {
  turns: number;
  tokens: number;
  bloatScore: number;
}

export function sessionScatterLayout<T extends SessionScatterValue>(points: readonly T[]) {
  const turnsArr = points.map(p => Math.max(1, positive(p.turns)));
  const tokensArr = points.map(p => positive(p.tokens));
  const maxTurns = turnsArr.reduce((a, b) => Math.max(a, b), 1);
  const maxTokens = tokensArr.reduce((a, b) => Math.max(a, b), 1);
  const medianTurns = median(turnsArr);
  const medianTokens = median(tokensArr);
  const unitX = Math.max(1, medianTurns / 4);
  const unitY = Math.max(1, medianTokens / 5);
  const scaleX = (v: number) =>
    maxTurns > 0 ? (100 * Math.log1p(v / unitX)) / Math.log1p(maxTurns / unitX) : 50;
  const scaleY = (v: number) =>
    maxTokens > 0 ? 100 - (100 * Math.log1p(v / unitY)) / Math.log1p(maxTokens / unitY) : 50;
  return {
    medianTurns,
    medianTokens,
    maxTurns,
    maxTokens,
    crossX: scaleX(medianTurns),
    crossY: scaleY(medianTokens),
    bubbles: points.map((point, i) => ({
      point,
      x: scaleX(turnsArr[i]),
      y: scaleY(tokensArr[i]),
      radius: 4 + (Math.min(100, positive(point.bloatScore)) / 100) * 6,
    })),
  };
}

export function sparklinePaths(values: readonly number[], width: number, height: number) {
  if (!values.length) return { points: "", area: "" };
  const max = values.reduce((n, v) => Math.max(n, positive(v)), 1);
  const series = values.length === 1 ? [values[0], values[0]] : values;
  const points = series.map((v, i) =>
    `${width * i / (series.length - 1)},${height - positive(v) / max * height}`
  ).join(" ");
  return { points, area: `M0,${height} L${points} L${width},${height} Z` };
}
