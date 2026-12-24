import type { TokenSeriesAppFilter, TokenSeriesRow } from "../types";
import { APP_FILTER_LABELS, metricOfTotals, rowTotals, type MetricMode, type UsageTotals } from "./tokenHeatmap";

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

type BillingEngine = Exclude<TokenSeriesAppFilter, "all"> | "t3";
const ENGINE_ORDER: BillingEngine[] = ["claude", "antigravity", "codex", "t3", "workbuddy", "other"];

function billingEngine(app: string): BillingEngine {
  if (app === "agy") return "antigravity";
  return ENGINE_ORDER.find(k => k === app) ?? "other";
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

export function sparklinePaths(values: readonly number[], width: number, height: number) {
  if (!values.length) return { points: "", area: "" };
  const max = values.reduce((n, v) => Math.max(n, positive(v)), 1);
  const series = values.length === 1 ? [values[0], values[0]] : values;
  const points = series.map((v, i) =>
    `${width * i / (series.length - 1)},${height - positive(v) / max * height}`
  ).join(" ");
  return { points, area: `M0,${height} L${points} L${width},${height} Z` };
}
