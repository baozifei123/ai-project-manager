import {
  PRIORITY_META,
  PRIORITY_ORDER,
  PRIORITY_RANK,
  PROJECT_KIND_META,
  STAGE_META,
  STAGE_ORDER,
  projectTitle,
  type AgentStealthOverview,
  type LifecycleStage,
  type Priority,
  type ProjectView,
} from "../types";
import { getProjectStealthStats } from "./stealthUtils";
import type { HealthFilter } from "./promptBundle";

export type SortKey = "active" | "manual" | "priority" | "changes" | "updated" | "name";
export type GroupByMode = "none" | "custom" | "kind" | "priority" | "stage";
export type KanbanLaneMode = "stage" | "priority" | "custom" | "kind";

export const KANBAN_LANE_OPTIONS: { value: KanbanLaneMode; label: string }[] = [
  { value: "stage", label: "按阶段" },
  { value: "priority", label: "按优先级" },
  { value: "custom", label: "自定义分组" },
  { value: "kind", label: "按类型" },
];

export interface KanbanLane {
  id: string;
  targetValue: string;
  label: string;
  dotClass?: string;
  badgeClass?: string;
  isCustomGroup?: boolean;
  items: ProjectView[];
}

export type ColKey =
  | "project"
  | "priority"
  | "stage"
  | "health"
  | "delivery"
  | "focus"
  | "active"
  | "changes"
  | "actions";

export type ToggleableColKey = Exclude<ColKey, "project" | "actions">;

export const TOGGLEABLE_COLS: { key: ToggleableColKey; label: string }[] = [
  { key: "priority", label: "优先级" },
  { key: "stage", label: "阶段" },
  { key: "health", label: "环境" },
  { key: "delivery", label: "交付" },
  { key: "focus", label: "下一步" },
  { key: "active", label: "活跃" },
  { key: "changes", label: "待改" },
];

export const COL_LIMITS: Record<
  ColKey,
  { defaultWidth: number; min: number; max: number; flex?: boolean }
> = {
  project: { defaultWidth: 204, min: 100, max: 520, flex: true },
  priority: { defaultWidth: 56, min: 52, max: 84 },
  stage: { defaultWidth: 88, min: 68, max: 140 },
  health: { defaultWidth: 92, min: 72, max: 200 },
  delivery: { defaultWidth: 88, min: 68, max: 220 },
  focus: { defaultWidth: 214, min: 90, max: 520, flex: true },
  active: { defaultWidth: 66, min: 54, max: 130 },
  changes: { defaultWidth: 48, min: 40, max: 96 },
  actions: { defaultWidth: 120, min: 116, max: 160 },
};

export const DEFAULT_VISIBLE_COLS: Record<ToggleableColKey, boolean> = {
  priority: true,
  stage: true,
  health: true,
  delivery: true,
  focus: true,
  active: true,
  changes: true,
};

export const GROUP_BY_OPTIONS: { value: GroupByMode; label: string }[] = [
  { value: "none", label: "不分组" },
  { value: "custom", label: "自定义分组" },
  { value: "kind", label: "按类型" },
  { value: "priority", label: "按优先级" },
  { value: "stage", label: "按阶段" },
];

export interface ProjectGroupBucket {
  key: string;
  label: string;
  dotClass?: string;
  badgeClass?: string;
  isCustomGroup?: boolean;
  items: ProjectView[];
}

export function effectiveLastActiveTs(
  project: ProjectView,
  stealthOverview?: AgentStealthOverview | null
): number {
  const base = Math.max(
    project.claudeActivity.lastActiveTs ?? 0,
    project.agyActivity?.lastActiveTs ?? 0
  );
  if (!stealthOverview) return base;
  const stats = getProjectStealthStats(stealthOverview, project.path);
  return Math.max(base, stats.latestActivityTs ?? 0);
}

export function isStealthHiddenProject(
  project: ProjectView,
  stealthOverview?: AgentStealthOverview | null
): boolean {
  if (!stealthOverview) return false;
  const stats = getProjectStealthStats(stealthOverview, project.path);
  return stats.hidden.length > 0 && stats.visible.length === 0;
}

/**
 * True when a non-pinned project previously had Claude sessions (`.jsonl` history)
 * but currently has 0 visible AND 0 stealth-hidden Agent View cards (all deleted via Ctrl+X or cleanup).
 * Never matches brand-new / never-chatted repositories (`sessionCount === 0`) or pinned projects.
 */
export function isDeletedSessionsProject(
  project: ProjectView,
  stealthOverview?: AgentStealthOverview | null
): boolean {
  if (!stealthOverview) return false;
  if (project.isPinned) return false;
  if ((project.claudeActivity?.sessionCount ?? 0) <= 0) return false;
  const stats = getProjectStealthStats(stealthOverview, project.path);
  return stats.visible.length === 0 && stats.hidden.length === 0;
}

/**
 * Combined predicate for the Overview auto-collapse switch:
 * collapses projects whose Agent View sessions are either all hidden in stealth vault
 * or all deleted (while keeping pinned projects and never-chatted repos visible).
 */
export function isClearedSessionsProject(
  project: ProjectView,
  stealthOverview?: AgentStealthOverview | null
): boolean {
  return (
    isStealthHiddenProject(project, stealthOverview) ||
    isDeletedSessionsProject(project, stealthOverview)
  );
}

export function sortProjects(
  list: ProjectView[],
  sortKey: SortKey,
  stealthOverview?: AgentStealthOverview | null
): ProjectView[] {
  const liveCache = new Map<string, { tier: number; activeTs: number }>();
  for (const p of list) {
    const stats = stealthOverview
      ? getProjectStealthStats(stealthOverview, p.path)
      : null;
    const tier = stats
      ? stats.workingLiveCount > 0
        ? 2
        : stats.liveCount > 0
        ? 1
        : 0
      : 0;
    const activeTs = Math.max(
      p.claudeActivity.lastActiveTs ?? 0,
      stats?.latestActivityTs ?? 0
    );
    liveCache.set(p.id, { tier, activeTs });
  }

  return [...list].sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;

    if (sortKey === "manual") {
      const aOrd = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
      const bOrd = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
      if (aOrd !== bOrd) return aOrd - bOrd;
      const aLive = liveCache.get(a.id)!;
      const bLive = liveCache.get(b.id)!;
      if (aLive.activeTs !== bLive.activeTs) return bLive.activeTs - aLive.activeTs;
      return projectTitle(a).localeCompare(projectTitle(b), "zh-CN");
    }

    if (sortKey === "active") {
      const aLive = liveCache.get(a.id)!;
      const bLive = liveCache.get(b.id)!;
      if (aLive.tier !== bLive.tier) return bLive.tier - aLive.tier;
      if (aLive.activeTs !== bLive.activeTs) return bLive.activeTs - aLive.activeTs;
      const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pr !== 0) return pr;
      return b.updatedAt.localeCompare(a.updatedAt);
    }

    const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pr !== 0) return pr;

    switch (sortKey) {
      case "priority": {
        const aLive = liveCache.get(a.id)!;
        const bLive = liveCache.get(b.id)!;
        if (aLive.tier !== bLive.tier) return bLive.tier - aLive.tier;
        if (aLive.activeTs !== bLive.activeTs) return bLive.activeTs - aLive.activeTs;
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      case "changes": {
        const aCnt = a.openChangeCount + a.inProgressChangeCount;
        const bCnt = b.openChangeCount + b.inProgressChangeCount;
        if (aCnt !== bCnt) return bCnt - aCnt;
        if (a.highPriorityCount !== b.highPriorityCount) {
          return b.highPriorityCount - a.highPriorityCount;
        }
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      case "name":
        return projectTitle(a).localeCompare(projectTitle(b), "zh-CN");
      case "updated":
      default:
        return b.updatedAt.localeCompare(a.updatedAt);
    }
  });
}

export function buildProjectGroups(
  items: ProjectView[],
  mode: GroupByMode
): ProjectGroupBucket[] {
  if (mode === "none") {
    return [{ key: "__all__", label: "全部", items }];
  }

  if (mode === "kind") {
    const dev = items.filter((p) => (p.projectKind ?? "dev") === "dev");
    const general = items.filter((p) => p.projectKind === "general");
    const buckets: ProjectGroupBucket[] = [];
    if (dev.length > 0) {
      buckets.push({
        key: "kind:dev",
        label: `${PROJECT_KIND_META.dev.label}项目`,
        badgeClass: PROJECT_KIND_META.dev.badgeClass,
        items: dev,
      });
    }
    if (general.length > 0) {
      buckets.push({
        key: "kind:general",
        label: `${PROJECT_KIND_META.general.label}项目`,
        badgeClass: PROJECT_KIND_META.general.badgeClass,
        items: general,
      });
    }
    return buckets;
  }

  if (mode === "priority") {
    const buckets: ProjectGroupBucket[] = [];
    for (const pr of PRIORITY_ORDER as Priority[]) {
      const subset = items.filter((p) => p.priority === pr);
      if (subset.length > 0) {
        buckets.push({
          key: `priority:${pr}`,
          label: `${PRIORITY_META[pr].label}优先级`,
          dotClass: PRIORITY_META[pr].dotClass,
          items: subset,
        });
      }
    }
    return buckets;
  }

  if (mode === "stage") {
    const buckets: ProjectGroupBucket[] = [];
    for (const st of STAGE_ORDER as LifecycleStage[]) {
      const subset = items.filter((p) => p.stage === st);
      if (subset.length > 0) {
        buckets.push({
          key: `stage:${st}`,
          label: STAGE_META[st].label,
          dotClass: STAGE_META[st].dotClass,
          items: subset,
        });
      }
    }
    return buckets;
  }

  // mode === "custom"
  const byName = new Map<string, ProjectView[]>();
  const ungrouped: ProjectView[] = [];
  for (const p of items) {
    const g = p.groupName?.trim() ?? "";
    if (!g) {
      ungrouped.push(p);
    } else {
      const arr = byName.get(g);
      if (arr) arr.push(p);
      else byName.set(g, [p]);
    }
  }
  const names = [...byName.keys()].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const buckets: ProjectGroupBucket[] = names.map((name) => ({
    key: `custom:${name}`,
    label: name,
    isCustomGroup: true,
    items: byName.get(name) ?? [],
  }));
  if (ungrouped.length > 0) {
    buckets.push({
      key: "custom:__ungrouped__",
      label: "未分组",
      isCustomGroup: false,
      items: ungrouped,
    });
  }
  return buckets;
}

export function buildKanbanLanes(
  items: ProjectView[],
  mode: KanbanLaneMode,
  options?: {
    showArchived?: boolean;
    extraCustomGroups?: string[];
  }
): KanbanLane[] {
  const showArchived = options?.showArchived ?? false;
  const extraCustomGroups = options?.extraCustomGroups ?? [];

  if (mode === "stage") {
    const stages = STAGE_ORDER.filter((s) => showArchived || s !== "archived");
    return stages.map((stage) => ({
      id: `stage:${stage}`,
      targetValue: stage,
      label: STAGE_META[stage].label,
      dotClass: STAGE_META[stage].dotClass,
      items: items.filter((p) => p.stage === stage),
    }));
  }

  if (mode === "priority") {
    return (PRIORITY_ORDER as Priority[]).map((pr) => ({
      id: `priority:${pr}`,
      targetValue: pr,
      label: `${PRIORITY_META[pr].label}优先级`,
      dotClass: PRIORITY_META[pr].dotClass,
      items: items.filter((p) => p.priority === pr),
    }));
  }

  if (mode === "kind") {
    return [
      {
        id: "kind:dev",
        targetValue: "dev",
        label: `${PROJECT_KIND_META.dev.label}项目`,
        badgeClass: PROJECT_KIND_META.dev.badgeClass,
        items: items.filter((p) => (p.projectKind ?? "dev") === "dev"),
      },
      {
        id: "kind:general",
        targetValue: "general",
        label: `${PROJECT_KIND_META.general.label}项目`,
        badgeClass: PROJECT_KIND_META.general.badgeClass,
        items: items.filter((p) => p.projectKind === "general"),
      },
    ];
  }

  // mode === "custom"
  const byName = new Map<string, ProjectView[]>();
  for (const extra of extraCustomGroups) {
    const clean = extra.trim();
    if (clean && !byName.has(clean)) {
      byName.set(clean, []);
    }
  }
  const ungrouped: ProjectView[] = [];
  for (const p of items) {
    const g = p.groupName?.trim() ?? "";
    if (!g) {
      ungrouped.push(p);
    } else {
      const arr = byName.get(g);
      if (arr) arr.push(p);
      else byName.set(g, [p]);
    }
  }
  const names = [...byName.keys()].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const lanes: KanbanLane[] = names.map((name) => ({
    id: `custom:${name}`,
    targetValue: name,
    label: name,
    isCustomGroup: true,
    items: byName.get(name) ?? [],
  }));
  lanes.push({
    id: "custom:__ungrouped__",
    targetValue: "",
    label: "未分组",
    isCustomGroup: false,
    items: ungrouped,
  });
  return lanes;
}

export function hasAnyHealthAttention(p: ProjectView): boolean {
  if (p.isMissing) return true;
  if (!p.health.aiInit.initialized || Boolean(p.health.aiInit.stale)) {
    return true;
  }
  if (p.projectKind === "general") return false;
  if (p.health.git.state === "dirty") return true;
  if (p.health.codegraph.state === "stale") return true;
  if (p.delivery.alertsActive) {
    if (!p.skipGithubCheck && p.delivery.githubState === "ahead") return true;
    if (!p.skipReviewCheck && p.delivery.needsReview) return true;
  }
  return false;
}

export function isProjectDormant(
  p: ProjectView,
  stealthOverview?: AgentStealthOverview | null,
  nowSec: number = Math.floor(Date.now() / 1000),
  thresholdDays = 14
): boolean {
  if (p.isHidden || p.isMissing) return false;
  if (p.stage !== "active" && p.stage !== "maintained") return false;
  const stats = stealthOverview
    ? getProjectStealthStats(stealthOverview, p.path)
    : null;
  if (stats && stats.liveCount > 0) return false;
  const lastActivity = Math.max(
    effectiveLastActiveTs(p, stealthOverview),
    p.health.git.lastCommitTs ?? 0
  );
  const cutoff = nowSec - thresholdDays * 86400;
  if (lastActivity > 0) {
    return lastActivity <= cutoff;
  }
  const createdSec = Math.floor(Date.parse(p.createdAt) / 1000);
  return Number.isFinite(createdSec) && createdSec <= cutoff;
}

const TAG_CHIP_PALETTE = [
  "bg-sky-500/12 text-sky-700 border-sky-500/25 dark:text-sky-300",
  "bg-emerald-500/12 text-emerald-700 border-emerald-500/25 dark:text-emerald-300",
  "bg-violet-500/12 text-violet-700 border-violet-500/25 dark:text-violet-300",
  "bg-amber-500/12 text-amber-700 border-amber-500/25 dark:text-amber-300",
  "bg-rose-500/12 text-rose-700 border-rose-500/25 dark:text-rose-300",
  "bg-indigo-500/12 text-indigo-700 border-indigo-500/25 dark:text-indigo-300",
] as const;

export function tagChipClass(tag: string): string {
  let hash = 0;
  for (let i = 0; i < tag.length; i++) {
    hash = (hash * 31 + tag.charCodeAt(i)) >>> 0;
  }
  return TAG_CHIP_PALETTE[hash % TAG_CHIP_PALETTE.length];
}

export interface OverviewSavedView {
  id: string;
  name: string;
  builtin?: boolean;
  search?: string;
  stageFilter?: LifecycleStage | "all";
  healthFilter?: HealthFilter | null;
  attentionOnly?: boolean;
  dormantOnly?: boolean;
  agentFilter?: "live" | "in_agent_view" | "hidden" | null;
  tagFilter?: string | null;
  groupBy?: GroupByMode;
  sortKey?: SortKey;
  viewMode?: "table" | "card" | "kanban";
}

export const BUILTIN_OVERVIEW_VIEWS: OverviewSavedView[] = [
  {
    id: "builtin:all",
    name: "全部",
    builtin: true,
    stageFilter: "all",
    healthFilter: null,
    attentionOnly: false,
    dormantOnly: false,
    agentFilter: null,
    tagFilter: null,
  },
  {
    id: "builtin:active_core",
    name: "进行中",
    builtin: true,
    stageFilter: "active",
    healthFilter: null,
    attentionOnly: false,
    dormantOnly: false,
    agentFilter: null,
    tagFilter: null,
  },
  {
    id: "builtin:live_agents",
    name: "对话中",
    builtin: true,
    stageFilter: "all",
    healthFilter: null,
    attentionOnly: false,
    dormantOnly: false,
    agentFilter: "live",
    tagFilter: null,
  },
  {
    id: "builtin:needs_attention",
    name: "需维护",
    builtin: true,
    stageFilter: "all",
    healthFilter: null,
    attentionOnly: true,
    dormantOnly: false,
    agentFilter: null,
    tagFilter: null,
  },
  {
    id: "builtin:dormant",
    name: "沉睡",
    builtin: true,
    stageFilter: "all",
    healthFilter: null,
    attentionOnly: false,
    dormantOnly: true,
    agentFilter: null,
    tagFilter: null,
  },
];

export interface OverviewFilterSnapshot {
  search: string;
  stageFilter: LifecycleStage | "all";
  healthFilter: HealthFilter | null;
  attentionOnly: boolean;
  dormantOnly: boolean;
  agentFilter: "live" | "in_agent_view" | "hidden" | null;
  tagFilter: string | null;
  groupBy: GroupByMode;
  sortKey: SortKey;
  viewMode: "table" | "card" | "kanban";
}

export function matchesSavedView(
  cur: OverviewFilterSnapshot,
  view: OverviewSavedView
): boolean {
  if ((view.search ?? "") !== cur.search.trim()) return false;
  if (view.stageFilter !== undefined && view.stageFilter !== cur.stageFilter) {
    return false;
  }
  if (
    view.healthFilter !== undefined &&
    view.healthFilter !== cur.healthFilter
  ) {
    return false;
  }
  if (Boolean(view.attentionOnly) !== cur.attentionOnly) return false;
  if (Boolean(view.dormantOnly) !== cur.dormantOnly) return false;
  if (view.agentFilter !== undefined && view.agentFilter !== cur.agentFilter) {
    return false;
  }
  if (view.tagFilter !== undefined && view.tagFilter !== cur.tagFilter) {
    return false;
  }
  if (view.groupBy !== undefined && view.groupBy !== cur.groupBy) return false;
  if (view.sortKey !== undefined && view.sortKey !== cur.sortKey) return false;
  if (view.viewMode !== undefined && view.viewMode !== cur.viewMode) {
    return false;
  }
  return true;
}
