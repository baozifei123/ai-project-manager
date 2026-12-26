import type {
  GovernedMcpItem,
  GovernedSkillItem,
  SkillAutoCategory,
} from "../types";
import { SKILL_CATEGORY_ORDER } from "./aiConfigUtils";
import { STATUS_COLORS } from "./chartUtils";

export type GovernanceViewMode = "grouped" | "flat";
export type GovernanceSortKey =
  | "invokes_desc"
  | "invokes_asc"
  | "last_used"
  | "tokens_desc"
  | "disk_desc"
  | "name_asc";

export type SkillGovStatusFilter =
  | AssetHealth
  | "all"
  | "active"
  | "zero_usage"
  | "missing_dep"
  | "large_disk";

export type McpGovStatusFilter =
  | Exclude<AssetHealth, "agy_ghost">
  | "all"
  | "active"
  | "zero_usage"
  | "duplicate"
  | "drift";

export const SIGNAL_META: Record<
  string,
  { label: string; hint: string; cls: string }
> = {
  zero_usage: {
    label: "0 调用",
    hint: "最近一次历史会话扫描中未检测到真实调用记录",
    cls: "border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]",
  },
  agy_ghost_loaded: {
    label: "AGY 幽灵加载",
    hint: "CC-Switch 已全禁用，但 AGY skills.json 未将其 exclude，仍在注入上下文",
    cls: "border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] font-medium",
  },
  all_disabled: {
    label: "已全禁用",
    hint: "所有引擎均已停用（0 上下文占用）",
    cls: "border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]",
  },
  missing_dependency: {
    label: "依赖缺失",
    hint: "本机未检测到所需的 CLI 或环境变量",
    cls: "border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] text-[var(--tone-warn)]",
  },
  large_disk: {
    label: "大体积",
    hint: "目录磁盘占用超过 5 MB",
    cls: "border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-secondary)]",
  },
  possible_duplicate: {
    label: "疑似重复",
    hint: "存在高度相似命名的 MCP 条目",
    cls: "border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] text-[var(--tone-warn)]",
  },
  config_drift: {
    label: "配置漂移",
    hint: "CC-Switch 记录与各引擎实际配置文件状态不一致",
    cls: "border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] text-[var(--tone-warn)]",
  },
};

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function formatLastUsed(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return iso.slice(0, 10);
}

function anyEngineEnabled(flags: {
  claude: boolean;
  codex: boolean;
  agy: boolean;
  gemini: boolean;
}): boolean {
  return flags.claude || flags.codex || flags.agy || flags.gemini;
}

export const HEALTH_LABELS = {
  used: "活跃使用", unused: "启用未调用", agy_ghost: "AGY 幽灵",
  all_disabled: "已禁用", unknown: "待扫描",
};
type AssetHealth = keyof typeof HEALTH_LABELS;
type Asset = GovernedSkillItem | GovernedMcpItem;

// The original "active" and "zero_usage" filters overlap. Each chart bucket
// must count an asset only once, including before the first history scan.
export function assetHealth(item: Asset): AssetHealth {
  if (!anyEngineEnabled(item.liveEnabled)) return "all_disabled";
  if ("agyGhostLoaded" in item && item.agyGhostLoaded) return "agy_ghost";
  if (item.signals.includes("zero_usage")) return "unused";
  return item.usage?.invokeCount ? "used" : "unknown";
}

export function governanceDistribution(items: readonly Asset[]) {
  const counts = new Map<AssetHealth, number>();
  for (const item of items) {
    const status = assetHealth(item);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const health = (Object.keys(HEALTH_LABELS) as AssetHealth[]).map(key => ({
    key, label: HEALTH_LABELS[key], color: STATUS_COLORS[key], value: counts.get(key) ?? 0,
  }));
  const consumers = items.filter(item => anyEngineEnabled(item.liveEnabled) && item.estimatedTokens > 0)
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens)
    .slice(0, 5);
  return { health, consumers };
}

function parseTs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function filterAndSortSkills(
  items: GovernedSkillItem[],
  opts: {
    query: string;
    category: SkillAutoCategory | "all";
    status: SkillGovStatusFilter;
    sort: GovernanceSortKey;
  }
): GovernedSkillItem[] {
  const q = opts.query.trim().toLowerCase();
  const filtered = items.filter((s) => {
    if (opts.category !== "all" && s.effectiveCategory !== opts.category) {
      return false;
    }
    const active = anyEngineEnabled(s.liveEnabled);
    switch (opts.status) {
      case "used":
      case "unused":
      case "unknown":
        if (assetHealth(s) !== opts.status) return false;
        break;
      case "active":
        if (!active) return false;
        break;
      case "all_disabled":
        if (active) return false;
        break;
      case "zero_usage":
        if (!s.signals.includes("zero_usage")) return false;
        break;
      case "agy_ghost":
        if (!s.agyGhostLoaded) return false;
        break;
      case "missing_dep":
        if (s.missingDeps.length === 0) return false;
        break;
      case "large_disk":
        if (!s.signals.includes("large_disk")) return false;
        break;
      default:
        break;
    }
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.dirName.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      (s.repo ?? "").toLowerCase().includes(q) ||
      s.customTags.some((t) => t.toLowerCase().includes(q))
    );
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    const invA = a.usage?.invokeCount ?? 0;
    const invB = b.usage?.invokeCount ?? 0;
    switch (opts.sort) {
      case "invokes_desc":
        return invB - invA || b.estimatedTokens - a.estimatedTokens || a.dirName.localeCompare(b.dirName);
      case "invokes_asc":
        return invA - invB || b.estimatedTokens - a.estimatedTokens || a.dirName.localeCompare(b.dirName);
      case "last_used":
        return parseTs(b.usage?.lastUsedAt) - parseTs(a.usage?.lastUsedAt) || invB - invA;
      case "tokens_desc":
        return b.estimatedTokens - a.estimatedTokens || a.dirName.localeCompare(b.dirName);
      case "disk_desc":
        return b.diskBytes - a.diskBytes || a.dirName.localeCompare(b.dirName);
      case "name_asc":
      default:
        return a.name.localeCompare(b.name);
    }
  });
  return sorted;
}

export function filterAndSortMcps(
  items: GovernedMcpItem[],
  opts: {
    query: string;
    category: SkillAutoCategory | "all";
    status: McpGovStatusFilter;
    sort: GovernanceSortKey;
  }
): GovernedMcpItem[] {
  const q = opts.query.trim().toLowerCase();
  const filtered = items.filter((m) => {
    if (opts.category !== "all" && m.effectiveCategory !== opts.category) {
      return false;
    }
    const active = anyEngineEnabled(m.liveEnabled);
    switch (opts.status) {
      case "used":
      case "unused":
      case "unknown":
        if (assetHealth(m) !== opts.status) return false;
        break;
      case "active":
        if (!active) return false;
        break;
      case "all_disabled":
        if (active) return false;
        break;
      case "zero_usage":
        if (!m.signals.includes("zero_usage")) return false;
        break;
      case "duplicate":
        if (!m.possibleDuplicateOf) return false;
        break;
      case "drift":
        if (!m.signals.includes("config_drift")) return false;
        break;
      default:
        break;
    }
    if (!q) return true;
    return (
      m.name.toLowerCase().includes(q) ||
      m.description.toLowerCase().includes(q) ||
      m.targetSummary.toLowerCase().includes(q) ||
      m.customTags.some((t) => t.toLowerCase().includes(q))
    );
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    const invA = a.usage?.invokeCount ?? 0;
    const invB = b.usage?.invokeCount ?? 0;
    switch (opts.sort) {
      case "invokes_desc":
        return invB - invA || b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name);
      case "invokes_asc":
        return invA - invB || b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name);
      case "last_used":
        return parseTs(b.usage?.lastUsedAt) - parseTs(a.usage?.lastUsedAt) || invB - invA;
      case "tokens_desc":
      case "disk_desc":
        return b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name);
      case "name_asc":
      default:
        return a.name.localeCompare(b.name);
    }
  });
  return sorted;
}

export function groupByCategory<T extends { effectiveCategory: SkillAutoCategory }>(
  items: T[]
): Array<{ category: SkillAutoCategory; items: T[] }> {
  const buckets = new Map<SkillAutoCategory, T[]>();
  for (const cat of SKILL_CATEGORY_ORDER) {
    buckets.set(cat, []);
  }
  for (const it of items) {
    const cat = buckets.has(it.effectiveCategory) ? it.effectiveCategory : "other";
    buckets.get(cat)!.push(it);
  }
  return SKILL_CATEGORY_ORDER.map((cat) => ({
    category: cat,
    items: buckets.get(cat) ?? [],
  })).filter((g) => g.items.length > 0);
}

export function computeSkillBatchSavings(
  skills: GovernedSkillItem[],
  selectedDirs: Set<string>
): { count: number; tokens: number; bytes: number } {
  let count = 0;
  let tokens = 0;
  let bytes = 0;
  for (const s of skills) {
    if (!selectedDirs.has(s.dirName)) continue;
    count += 1;
    if (anyEngineEnabled(s.liveEnabled)) {
      tokens += s.estimatedTokens;
    }
    bytes += s.diskBytes;
  }
  return { count, tokens, bytes };
}

export function computeMcpBatchSavings(
  mcps: GovernedMcpItem[],
  selectedNames: Set<string>
): { count: number; tokens: number } {
  let count = 0;
  let tokens = 0;
  for (const m of mcps) {
    if (!selectedNames.has(m.name)) continue;
    count += 1;
    if (anyEngineEnabled(m.liveEnabled)) {
      tokens += m.estimatedTokens;
    }
  }
  return { count, tokens };
}
