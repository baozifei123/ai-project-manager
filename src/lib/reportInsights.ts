import type {
  AgyUsageReport,
  PeriodReport,
  ProjectRankRecord,
  ProjectView,
  RankingsSnapshot,
  SessionDrilldownItem,
  SessionRankRecord,
  TokenSeriesRow,
  TokenUsageSeriesOverview,
  UnassignedBurnBucket,
} from "../types";
import { isSandboxOrExperimentalProject } from "./rankingMarkdown";
import {
  addDaysIso,
  addTotals,
  calcCacheHitRate,
  dayCount,
  emptyTotals,
  enumerateDays,
  estimateCostUsd,
  formatTokenCount,
  isIsoDate,
  matchesFilter,
  metricOfTotals,
  parseLocalIso,
  resolveRowsCostUsd,
  rowTotals,
  type MetricMode,
} from "./tokenHeatmap";

export type OverviewProjectFilter = "all" | "active" | "high_burn" | "attention";
export type OverviewSortKey = "tokens" | "commits" | "lines" | "sessions" | "cost" | "name";
export type SortDirection = "asc" | "desc";

export type ProjectTemperatureTier =
  | "hot"
  | "warm"
  | "sleeping"
  | "frozen"
  | "standby"
  | "archived";

export interface TemperatureTierStat {
  tier: ProjectTemperatureTier;
  label: string;
  hint: string;
  count: number;
  pct: number;
  color: string;
}

export interface ProjectTemperatureSummary {
  total: number;
  tiers: TemperatureTierStat[];
}

export type TriageReasonKind =
  | "unfinished"
  | "stalled"
  | "uncommitted"
  | "dormant_undecided";

export interface TriageSnoozeEntry {
  snoozedUntilMs: number;
  dirtyCountAtSnooze: number;
}

export type TriageSnoozeMap = Record<string, TriageSnoozeEntry>;

export interface TriageQueueItem {
  projectId: string;
  projectName: string;
  groupName: string | null;
  stage: string;
  idleDays: number | null;
  temperatureTier: ProjectTemperatureTier;
  primaryReason: TriageReasonKind;
  reasonLabel: string;
  reasonDetail: string;
  urgencyRank: number;
  dirtyCount: number;
  aheadCount: number;
  needsReview: boolean;
  branch: string | null;
  nextChangeTitle: string | null;
  nextChangeStatus: string | null;
  lastCommitSubject: string | null;
  lastPromptPreview: string | null;
  openChanges: number;
  inProgressChanges: number;
  highPriorityOpen: number;
  periodCommits: number;
  periodSessions: number;
  periodTokens: number;
  topSession: SessionDrilldownItem | null;
}

export interface OverviewProjectRow {
  projectId: string;
  projectName: string;
  groupName: string;
  isUngrouped: boolean;
  stage: string;
  isArchived: boolean;
  isHidden: boolean;
  isMissing: boolean;
  isSandbox: boolean;
  isNew: boolean;
  idleDays: number | null;
  temperatureTier: ProjectTemperatureTier;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  sessions: number;
  tokens: number;
  costUsd: number;
  costEstimated: boolean;
  tokenDeltaPct: number | null;
  cacheHitRate: number | null;
  needsAttention: boolean;
  attentionReason: string | null;
  riskScore: number;
  sessionOnly: boolean;
  workloadScore: number;
}

export interface OverviewGroupRow {
  groupKey: string;
  groupName: string;
  projectCount: number;
  activeProjectCount: number;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  sessions: number;
  tokens: number;
  costUsd: number;
  costEstimated: boolean;
  attentionCount: number;
}

export interface DailyTrendPoint {
  date: string;
  shortLabel: string;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  sessions: number;
  tokens: number;
  activeProjects: string[];
}

export interface OverviewHeroKpis {
  activeProjects: number;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  totalTokens: number;
  claudeTokens: number;
  codexTokens: number;
  agyTokens: number;
  costUsd: number;
  costEstimated: boolean;
  tokenDeltaPct: number | null;
  sessions: number;
  completedChanges: number;
  progressEntries: number;
  activeDays: number;
  spanDays: number;
  attentionCount: number;
  stalledCount: number;
  uncommittedCount: number;
  attentionSummary: string | null;
}

export interface StalledProjectReminder {
  projectId: string;
  projectName: string;
  groupName: string | null;
  stage: string;
  idleDays: number;
  openChanges: number;
  inProgressChanges: number;
  highPriorityOpen: number;
  lastActiveTs: number | null;
  topSession: SessionDrilldownItem | null;
}

export interface UncommittedProjectReminder {
  projectId: string;
  projectName: string;
  groupName: string | null;
  sessions: number;
  tokens: number;
  topSession: SessionDrilldownItem | null;
}

export interface UnfinishedProjectReminder {
  projectId: string;
  projectName: string;
  groupName: string | null;
  branch: string | null;
  dirtyCount: number;
  aheadCount: number;
  needsReview: boolean;
  reviewReason: string | null;
  lastCommitSubject: string | null;
}

export interface AntiAmnesiaBuckets {
  stalled: StalledProjectReminder[];
  uncommitted: UncommittedProjectReminder[];
  unfinished: UnfinishedProjectReminder[];
  unmanaged: UnassignedBurnBucket[];
  totalCount: number;
}

export interface FocusRhythmSummary {
  top3SharePct: number | null;
  top3Names: string[];
  avgParallelProjects: number;
  mostFragmentedDay: {
    date: string;
    shortLabel: string;
    count: number;
  } | null;
  newChangesCount: number;
  completedChangesCount: number;
  netTodoDelta: number;
  zeroCommitBurnDays: number;
}

export interface ModelUsageBucket {
  family: string;
  tokens: number;
  pct: number;
  sessions: number;
  messages: number;
  tokensPerTurn: number | null;
  searchTerm: string;
  color: string;
}

export interface UsageTopProjectItem {
  projectId: string | null;
  projectName: string;
  metricTokens: number;
  costUsd: number;
  costEstimated: boolean;
  cacheHitRate: number | null;
  messages: number;
  /** Per-bucket token series aligned to `tokenSeries.buckets` (for Sparklines). */
  dailyTokens?: number[];
  /** Distinct engines seen for this project in the window. */
  engines?: string[];
}


function isSandboxProject(
  rank?: ProjectRankRecord,
  groupName?: string | null
): boolean {
  if (rank && isSandboxOrExperimentalProject(rank)) return true;
  const g = (groupName ?? "").trim().toLowerCase();
  if (!g) return false;
  return (
    g.includes("沙盒") ||
    g.includes("实验") ||
    g.includes("学习") ||
    g.includes("副业") ||
    g.includes("sandbox") ||
    g.includes("demo")
  );
}

function buildAttentionInfo(rank?: ProjectRankRecord): {
  needsAttention: boolean;
  reason: string | null;
  riskScore: number;
} {
  if (!rank) {
    return { needsAttention: false, reason: null, riskScore: 0 };
  }
  const score = rank.risk?.score ?? 0;
  const grade = rank.risk?.grade ?? "";
  const isRisky = grade === "高危" || grade === "中危" || score >= 45;
  if (isRisky) {
    const topFactor =
      rank.risk.factors.find((f) => f.tone === "negative") ??
      rank.risk.factors.find((f) => f.tone === "warning") ??
      rank.risk.factors[0];
    return {
      needsAttention: true,
      reason: topFactor?.label || `${grade || "风险"}提示`,
      riskScore: score,
    };
  }
  if (
    rank.avgCacheHitRate !== null &&
    rank.avgCacheHitRate < 0.45 &&
    rank.periodMessages >= 8 &&
    rank.periodTokens >= 500_000
  ) {
    return {
      needsAttention: true,
      reason: `缓存命中偏低 (${Math.round(rank.avgCacheHitRate * 100)}%)`,
      riskScore: Math.max(score, 35),
    };
  }
  return { needsAttention: false, reason: null, riskScore: score };
}

/**
 * Surfaces projects you are most likely to forget:
 * 1) Stalled active/in-progress projects idle >= thresholdDays
 * 2) Uncommitted projects with AI sessions in period but 0 Git commits
 * 3) Unfinished working trees (dirty uncommitted files / unpushed commits / needs review)
 * 4) Unmanaged local directories burning AI tokens
 */
export function buildAntiAmnesiaBuckets(params: {
  report: PeriodReport | null;
  rankings: RankingsSnapshot | null;
  projects?: ProjectView[];
  stalledThresholdDays?: number;
}): AntiAmnesiaBuckets {
  const { report, rankings, projects = [], stalledThresholdDays = 7 } = params;
  const rankProjects = rankings?.projects ?? [];
  const rankById = new Map(rankProjects.map((p) => [p.projectId, p]));

  const stalled: StalledProjectReminder[] = [];
  for (const p of rankProjects) {
    if (p.stage === "archived" || p.stage === "standby" || p.isHidden || p.isMissing) {
      continue;
    }
    if (isSandboxProject(p, p.groupName)) continue;
    const idle = p.idleDays ?? null;
    if (idle === null || idle < stalledThresholdDays) continue;

    const hasCommitment =
      p.stage === "active" ||
      p.lifetimeInProgressChanges > 0 ||
      p.highPriorityOpen > 0;
    if (!hasCommitment) continue;

    stalled.push({
      projectId: p.projectId,
      projectName: p.projectName,
      groupName: p.groupName,
      stage: p.stage,
      idleDays: idle,
      openChanges: p.lifetimeOpenChanges,
      inProgressChanges: p.lifetimeInProgressChanges,
      highPriorityOpen: p.highPriorityOpen,
      lastActiveTs: p.lastActiveTs,
      topSession: p.topSessions[0] ?? null,
    });
  }

  stalled.sort((a, b) => {
    const aUrgent = (a.highPriorityOpen > 0 ? 2 : 0) + (a.inProgressChanges > 0 ? 1 : 0);
    const bUrgent = (b.highPriorityOpen > 0 ? 2 : 0) + (b.inProgressChanges > 0 ? 1 : 0);
    if (aUrgent !== bUrgent) return bUrgent - aUrgent;
    return b.idleDays - a.idleDays;
  });

  const uncommitted: UncommittedProjectReminder[] = [];
  for (const p of report?.projects ?? []) {
    if (p.stage === "archived") continue;
    const rank = rankById.get(p.projectId);
    if (isSandboxProject(rank, p.groupName)) continue;
    const sessions = p.totalSessions ?? rank?.sessionCountInRange ?? 0;
    const tokens =
      (p.tokenTotal ?? 0) + (p.codexTokens ?? 0) + (p.agyTokens ?? 0);
    if (p.commitCount === 0 && (sessions > 0 || tokens > 0)) {
      uncommitted.push({
        projectId: p.projectId,
        projectName: p.projectName,
        groupName: p.groupName ?? rank?.groupName ?? null,
        sessions,
        tokens: Math.max(tokens, rank?.periodTokens ?? 0),
        topSession: rank?.topSessions[0] ?? null,
      });
    }
  }
  uncommitted.sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions);

  const unfinished: UnfinishedProjectReminder[] = [];
  for (const pv of projects) {
    if (pv.stage === "archived" || pv.isHidden || pv.isMissing) continue;
    const rank = rankById.get(pv.id);
    if (isSandboxProject(rank, pv.groupName)) continue;
    const dirtyCount = pv.health?.git?.dirtyCount ?? 0;
    const aheadCount = pv.delivery?.aheadCount ?? 0;
    const needsReview = Boolean(pv.delivery?.needsReview && !pv.skipReviewCheck);
    if (dirtyCount > 0 || aheadCount > 0 || needsReview) {
      unfinished.push({
        projectId: pv.id,
        projectName: pv.displayName?.trim() || pv.folderName,
        groupName: pv.groupName ?? null,
        branch: pv.health?.git?.branch ?? null,
        dirtyCount,
        aheadCount,
        needsReview,
        reviewReason: pv.delivery?.reviewReason ?? null,
        lastCommitSubject: pv.health?.git?.lastCommitSubject ?? null,
      });
    }
  }
  unfinished.sort(
    (a, b) =>
      (b.dirtyCount > 0 ? 4 : 0) +
      (b.aheadCount > 0 ? 2 : 0) +
      (b.needsReview ? 1 : 0) -
      ((a.dirtyCount > 0 ? 4 : 0) +
        (a.aheadCount > 0 ? 2 : 0) +
        (a.needsReview ? 1 : 0)) ||
      b.dirtyCount - a.dirtyCount ||
      b.aheadCount - a.aheadCount
  );

  const unmanaged = [...(rankings?.summary.unassignedBuckets ?? [])].sort(
    (a, b) => b.totalTokens - a.totalTokens
  );

  return {
    stalled,
    uncommitted,
    unfinished,
    unmanaged,
    totalCount:
      stalled.length + uncommitted.length + unfinished.length + unmanaged.length,
  };
}

export function formatAntiAmnesiaMarkdown(buckets: AntiAmnesiaBuckets): string {
  const lines: string[] = ["## 待接续与防遗忘清单"];
  if (buckets.totalCount === 0) {
    lines.push("- 当前无半途搁置、未收尾现场、仅对话未提交或未纳管的遗漏项目。");
    return lines.join("\n");
  }
  if (buckets.unfinished.length > 0) {
    lines.push("", "### 未收尾现场（未提交 / 未推送 / 待复盘）");
    for (const item of buckets.unfinished.slice(0, 10)) {
      const tags: string[] = [];
      if (item.dirtyCount > 0) tags.push(`${item.dirtyCount} 个未提交改动`);
      if (item.aheadCount > 0) tags.push(`${item.aheadCount} 个待推送提交`);
      if (item.needsReview) tags.push("待复盘 Review");
      lines.push(`- [ ] **${item.projectName}**（${tags.join(" · ")}）`);
    }
  }
  if (buckets.stalled.length > 0) {
    lines.push("", "### 半途搁置（活跃/在途但已闲置）");
    for (const item of buckets.stalled.slice(0, 10)) {
      const tags: string[] = [`闲置 ${item.idleDays} 天`];
      if (item.inProgressChanges > 0) tags.push(`${item.inProgressChanges} 进行中待改`);
      if (item.highPriorityOpen > 0) tags.push(`${item.highPriorityOpen} 高优待办`);
      else if (item.openChanges > 0) tags.push(`${item.openChanges} 未结待改`);
      lines.push(`- [ ] **${item.projectName}**（${tags.join(" · ")}）`);
    }
  }
  if (buckets.uncommitted.length > 0) {
    lines.push("", "### 仅聊未落盘（本周期有 AI 会话但 0 提交）");
    for (const item of buckets.uncommitted.slice(0, 10)) {
      const tok = item.tokens > 0 ? ` · ${formatTokenCount(item.tokens)}` : "";
      lines.push(
        `- [ ] **${item.projectName}**（${item.sessions} 次会话${tok}，建议核对是否需提交或沉淀结论）`
      );
    }
  }
  if (buckets.unmanaged.length > 0) {
    lines.push("", "### 未纳管本地目录（产生了 AI 算力）");
    for (const item of buckets.unmanaged.slice(0, 8)) {
      lines.push(
        `- [ ] **${item.folderName}**（${formatTokenCount(item.totalTokens)} · ${item.sessionCount} 会话）`
      );
    }
  }
  return lines.join("\n");
}

export function classifyProjectTemperature(
  stage: string,
  idleDays: number | null
): ProjectTemperatureTier {
  if (stage === "archived") return "archived";
  if (stage === "standby") return "standby";
  if (idleDays !== null && idleDays <= 7) return "hot";
  if (idleDays !== null && idleDays <= 14) return "warm";
  if (idleDays !== null && idleDays <= 30) return "sleeping";
  return "frozen";
}

function estimateIdleDaysFromProjectView(
  pv?: ProjectView,
  nowMs: number = Date.now()
): number | null {
  if (!pv) return null;
  const candidates = [
    pv.health?.git?.lastCommitTs ?? null,
    pv.claudeActivity?.lastActiveTs ?? null,
    pv.codexActivity?.lastActiveTs ?? null,
    pv.agyActivity?.lastActiveTs ?? null,
  ].filter((ts): ts is number => typeof ts === "number" && ts > 0);
  if (candidates.length === 0) return null;
  const maxTs = Math.max(...candidates);
  const diffDays = Math.floor((nowMs / 1000 - maxTs) / 86_400);
  return Math.max(0, diffDays);
}

/**
 * Merges PeriodReport, RankingsSnapshot, ProjectView[], and TokenUsageSeriesOverview
 * into a single clean per-project table dataset with accurate cost, temperature & attention signals.
 */
export function buildOverviewProjectRows(params: {
  report: PeriodReport | null;
  rankings: RankingsSnapshot | null;
  tokenSeries: TokenUsageSeriesOverview | null;
  projects?: ProjectView[];
}): OverviewProjectRow[] {
  const { report, rankings, tokenSeries, projects = [] } = params;
  const reportById = new Map(
    (report?.projects ?? []).map((p) => [p.projectId, p])
  );
  const rankById = new Map(
    (rankings?.projects ?? []).map((p) => [p.projectId, p])
  );
  const viewById = new Map(projects.map((p) => [p.id, p]));

  const hasRealCost = tokenSeries?.activeSource === "cc_switch";
  const seriesRowsByProject = new Map<string, TokenSeriesRow[]>();
  const costTotalsByProject = new Map<string, ReturnType<typeof emptyTotals>>();
  for (const row of tokenSeries?.rows ?? []) {
    if (!row.projectId) continue;
    let bucket = costTotalsByProject.get(row.projectId);
    if (!bucket) {
      bucket = emptyTotals();
      costTotalsByProject.set(row.projectId, bucket);
    }
    addTotals(bucket, rowTotals(row));
    let list = seriesRowsByProject.get(row.projectId);
    if (!list) {
      list = [];
      seriesRowsByProject.set(row.projectId, list);
    }
    list.push(row);
  }

  const allIds = new Set<string>([
    ...reportById.keys(),
    ...rankById.keys(),
    ...viewById.keys(),
  ]);

  const rows: OverviewProjectRow[] = [];
  for (const id of allIds) {
    const rep = reportById.get(id);
    const rank = rankById.get(id);
    const pv = viewById.get(id);
    if (!rep && !rank && !pv) continue;

    const rawGroup = (
      rep?.groupName ??
      rank?.groupName ??
      pv?.groupName ??
      ""
    ).trim();
    const isUngrouped = rawGroup.length === 0;
    const groupName = isUngrouped ? "未分组" : rawGroup;
    const stage = pv?.stage ?? rank?.stage ?? rep?.stage ?? "active";
    const isArchived = stage === "archived" || Boolean(rep?.isArchivedInPeriod);
    const isHidden = Boolean(rank?.isHidden ?? pv?.isHidden);
    const isMissing = Boolean(rank?.isMissing ?? pv?.isMissing);
    const isSandbox = isSandboxProject(rank, rawGroup);

    const commits = rep?.commitCount ?? rank?.periodCommits ?? 0;
    const linesAdded = rep?.linesAdded ?? 0;
    const linesDeleted = rep?.linesDeleted ?? 0;
    const sessions = rep?.totalSessions ?? rank?.sessionCountInRange ?? 0;

    const repTokens =
      (rep?.tokenTotal ?? 0) +
      (rep?.codexTokens ?? 0) +
      (rep?.agyTokens ?? 0);
    const tokens = Math.max(repTokens, rank?.periodTokens ?? 0);

    const seriesTotals = costTotalsByProject.get(id);
    const seriesRows = seriesRowsByProject.get(id);
    let costUsd = 0;
    let costEstimated = false;
    if (seriesRows && seriesRows.length > 0) {
      const resolved = resolveRowsCostUsd(seriesRows, hasRealCost);
      costUsd = resolved.usd;
      costEstimated = resolved.estimated;
    } else if (tokens > 0) {
      // `rep.tokenBilled` is Claude-only (0 for Codex/AGY-only projects), so only trust > 0
      const billed =
        (rep?.tokenBilled ?? 0) > 0
          ? rep!.tokenBilled!
          : (rank?.periodBilledTokens ?? 0) > 0
          ? rank!.periodBilledTokens!
          : Math.round(tokens * 0.2);
      const cached = Math.max(0, tokens - billed);
      costUsd = estimateCostUsd({
        inputTokens: billed * 0.8,
        outputTokens: billed * 0.2,
        cacheCreationTokens: 0,
        cacheReadTokens: cached,
      });
      costEstimated = true;
    }

    const attention = buildAttentionInfo(rank);
    const cacheHitRate = seriesTotals
      ? calcCacheHitRate(seriesTotals)
      : rank?.avgCacheHitRate ?? null;

    const idleDays =
      rank?.idleDays !== undefined && rank.idleDays !== null
        ? rank.idleDays
        : commits > 0 || sessions > 0
        ? 0
        : estimateIdleDaysFromProjectView(pv);
    const temperatureTier = classifyProjectTemperature(stage, idleDays);

    rows.push({
      projectId: id,
      projectName:
        rep?.projectName ??
        rank?.projectName ??
        pv?.displayName?.trim() ??
        pv?.folderName ??
        id,
      groupName,
      isUngrouped,
      stage,
      isArchived,
      isHidden,
      isMissing,
      isSandbox,
      isNew: Boolean(rep?.isNewProject || rank?.isNewInPeriod),
      idleDays,
      temperatureTier,
      commits,
      linesAdded,
      linesDeleted,
      sessions,
      tokens,
      costUsd,
      costEstimated,
      tokenDeltaPct:
        typeof rank?.tokenDeltaPct === "number" ? rank.tokenDeltaPct : null,
      cacheHitRate,
      needsAttention: attention.needsAttention,
      attentionReason: attention.reason,
      riskScore: attention.riskScore,
      sessionOnly: Boolean(rep?.sessionOnly) || (commits === 0 && sessions > 0),
      workloadScore: rep?.workloadScore ?? commits * 3 + sessions,
    });
  }

  return rows;
}

export function filterAndSortOverviewProjects(
  rows: OverviewProjectRow[],
  opts: {
    filter: OverviewProjectFilter;
    includeArchived: boolean;
    excludeSandbox: boolean;
    groupFilter?: string | null;
    temperatureFilter?: ProjectTemperatureTier | null;
    search: string;
    sortKey: OverviewSortKey;
    sortDir: SortDirection;
  }
): OverviewProjectRow[] {
  const q = opts.search.trim().toLowerCase();
  const hasTempFilter = Boolean(opts.temperatureFilter);

  const filtered = rows.filter((row) => {
    if (row.isHidden || row.isMissing) return false;
    if (opts.excludeSandbox && row.isSandbox) return false;

    if (hasTempFilter) {
      if (row.temperatureTier !== opts.temperatureFilter) return false;
    } else if (!opts.includeArchived && row.isArchived) {
      return false;
    }

    if (opts.groupFilter) {
      const key = row.isUngrouped ? "__ungrouped__" : row.groupName;
      if (key !== opts.groupFilter) return false;
    }
    if (q) {
      const hay =
        `${row.projectName} ${row.groupName} ${row.attentionReason ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }

    if (hasTempFilter) {
      // Temperature drilldown intentionally reveals zero-activity projects so zero blind spots exist
      if (opts.filter === "attention") return row.needsAttention;
      if (opts.filter === "high_burn") return row.tokens > 0;
      return true;
    }

    switch (opts.filter) {
      case "active":
        return row.commits > 0 || row.sessions > 0 || row.tokens > 0;
      case "high_burn":
        return row.tokens > 0;
      case "attention":
        return row.needsAttention;
      case "all":
      default:
        if (
          !q &&
          row.commits === 0 &&
          row.sessions === 0 &&
          row.tokens === 0 &&
          !row.needsAttention
        ) {
          return false;
        }
        return true;
    }
  });

  const dir = opts.sortDir === "asc" ? 1 : -1;
  return [...filtered].sort((a, b) => {
    let cmp = 0;
    switch (opts.sortKey) {
      case "name":
        cmp = a.projectName.localeCompare(b.projectName, "zh-CN");
        break;
      case "commits":
        cmp =
          a.commits - b.commits ||
          a.linesAdded + a.linesDeleted - (b.linesAdded + b.linesDeleted);
        break;
      case "lines":
        cmp = a.linesAdded + a.linesDeleted - (b.linesAdded + b.linesDeleted);
        break;
      case "sessions":
        cmp = a.sessions - b.sessions;
        break;
      case "cost":
        cmp = a.costUsd - b.costUsd || a.tokens - b.tokens;
        break;
      case "tokens":
      default:
        cmp = a.tokens - b.tokens || a.commits - b.commits;
        break;
    }
    if (cmp !== 0) return cmp * dir;
    return a.projectName.localeCompare(b.projectName, "zh-CN");
  });
}

export function aggregateOverviewGroups(
  rows: OverviewProjectRow[],
  sortKey: OverviewSortKey,
  sortDir: SortDirection
): OverviewGroupRow[] {
  const map = new Map<string, OverviewGroupRow>();
  for (const r of rows) {
    const key = r.isUngrouped ? "__ungrouped__" : r.groupName;
    let group = map.get(key);
    if (!group) {
      group = {
        groupKey: key,
        groupName: r.groupName,
        projectCount: 0,
        activeProjectCount: 0,
        commits: 0,
        linesAdded: 0,
        linesDeleted: 0,
        sessions: 0,
        tokens: 0,
        costUsd: 0,
        costEstimated: false,
        attentionCount: 0,
      };
      map.set(key, group);
    }
    group.projectCount += 1;
    if (r.commits > 0 || r.sessions > 0 || r.tokens > 0) {
      group.activeProjectCount += 1;
    }
    group.commits += r.commits;
    group.linesAdded += r.linesAdded;
    group.linesDeleted += r.linesDeleted;
    group.sessions += r.sessions;
    group.tokens += r.tokens;
    group.costUsd += r.costUsd;
    if (r.costEstimated && r.costUsd > 0) {
      group.costEstimated = true;
    }
    if (r.needsAttention) {
      group.attentionCount += 1;
    }
  }

  const dir = sortDir === "asc" ? 1 : -1;
  return [...map.values()].sort((a, b) => {
    let cmp = 0;
    switch (sortKey) {
      case "name":
        cmp = a.groupName.localeCompare(b.groupName, "zh-CN");
        break;
      case "commits":
        cmp = a.commits - b.commits;
        break;
      case "lines":
        cmp = a.linesAdded + a.linesDeleted - (b.linesAdded + b.linesDeleted);
        break;
      case "sessions":
        cmp = a.sessions - b.sessions;
        break;
      case "cost":
        cmp = a.costUsd - b.costUsd || a.tokens - b.tokens;
        break;
      case "tokens":
      default:
        cmp = a.tokens - b.tokens || a.commits - b.commits;
        break;
    }
    if (cmp !== 0) return cmp * dir;
    return a.groupName.localeCompare(b.groupName, "zh-CN");
  });
}

export function buildDailyTrendSeries(params: {
  report: PeriodReport | null;
  startDate: string;
  endDate: string;
}): DailyTrendPoint[] {
  const { report, startDate, endDate } = params;
  const byDate = new Map(
    (report?.dailyActivity ?? []).map((d) => [d.date, d])
  );

  let dates: string[] = [];
  if (isIsoDate(startDate) && isIsoDate(endDate) && startDate <= endDate) {
    const span = dayCount(startDate, endDate);
    if (span <= 90) {
      dates = enumerateDays(startDate, endDate);
    } else {
      dates = [...byDate.keys()].sort();
    }
  } else {
    dates = [...byDate.keys()].sort();
  }

  return dates.map((date) => {
    const d = byDate.get(date);
    return {
      date,
      shortLabel: `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`,
      commits: d?.commitCount ?? 0,
      linesAdded: d?.linesAdded ?? 0,
      linesDeleted: d?.linesDeleted ?? 0,
      sessions: d?.sessionCount ?? 0,
      tokens: d?.tokens ?? 0,
      activeProjects: d?.activeProjects ?? [],
    };
  });
}

export function computeOverviewHeroKpis(params: {
  report: PeriodReport | null;
  rankings: RankingsSnapshot | null;
  tokenSeries: TokenUsageSeriesOverview | null;
  visibleProjects: OverviewProjectRow[];
  antiAmnesia?: AntiAmnesiaBuckets | null;
  spanDays: number;
}): OverviewHeroKpis {
  const { report, rankings, tokenSeries, visibleProjects, antiAmnesia, spanDays } =
    params;

  const activeProjects = visibleProjects.filter(
    (p) => p.commits > 0 || p.sessions > 0 || p.tokens > 0
  ).length;
  const commits = visibleProjects.reduce((s, p) => s + p.commits, 0);
  const linesAdded = visibleProjects.reduce((s, p) => s + p.linesAdded, 0);
  const linesDeleted = visibleProjects.reduce((s, p) => s + p.linesDeleted, 0);
  const sessions = visibleProjects.reduce((s, p) => s + p.sessions, 0);

  const visibleIdSet = new Set(visibleProjects.map((p) => p.projectId));
  const reportProjects = (report?.projects ?? []).filter((p) =>
    visibleIdSet.has(p.projectId)
  );
  const useReportTotalsFallback =
    visibleProjects.length === 0 && (report?.projects.length ?? 0) === 0;
  const claudeTokens = useReportTotalsFallback
    ? report?.totalTokens ?? 0
    : reportProjects.reduce((s, p) => s + (p.tokenTotal ?? 0), 0);
  const codexTokens = useReportTotalsFallback
    ? report?.totalCodexTokens ?? 0
    : reportProjects.reduce((s, p) => s + (p.codexTokens ?? 0), 0);
  const agyTokens = useReportTotalsFallback
    ? report?.totalAgyTokens ?? 0
    : reportProjects.reduce((s, p) => s + (p.agyTokens ?? 0), 0);
  const completedChanges = useReportTotalsFallback
    ? report?.totalCompletedChanges ?? 0
    : reportProjects.reduce((s, p) => s + p.completedChanges.length, 0);
  const progressEntries = useReportTotalsFallback
    ? report?.totalProgressEntries ?? 0
    : reportProjects.reduce((s, p) => s + p.progressEntries.length, 0);

  const hasRealCost = tokenSeries?.activeSource === "cc_switch";
  const filterSeriesRow = (row: TokenSeriesRow) =>
    row.projectId
      ? visibleIdSet.has(row.projectId)
      : visibleIdSet.size > 0 || useReportTotalsFallback;
  const scopedCurrentSeriesRows = (tokenSeries?.rows ?? []).filter(filterSeriesRow);
  const scopedPreviousSeriesRows = (tokenSeries?.previousRows ?? []).filter(filterSeriesRow);

  const curTotals = emptyTotals();
  for (const row of scopedCurrentSeriesRows) addTotals(curTotals, rowTotals(row));
  const prevTotals = emptyTotals();
  for (const row of scopedPreviousSeriesRows) addTotals(prevTotals, rowTotals(row));

  const projectTokenSum = visibleProjects.reduce((s, p) => s + p.tokens, 0);
  const totalTokens = Math.max(projectTokenSum, curTotals.totalTokens);

  let costUsd = 0;
  let costEstimated = false;
  if (scopedCurrentSeriesRows.length > 0 && curTotals.totalTokens > 0) {
    const resolved = resolveRowsCostUsd(scopedCurrentSeriesRows, hasRealCost);
    costUsd = resolved.usd;
    costEstimated = resolved.estimated;
  } else {
    costUsd = visibleProjects.reduce((s, p) => s + p.costUsd, 0);
    costEstimated = visibleProjects.some((p) => p.costEstimated && p.costUsd > 0);
  }

  let tokenDeltaPct: number | null = null;
  if (
    tokenSeries?.previousStartLabel &&
    prevTotals.totalTokens > 0 &&
    curTotals.totalTokens >= 0
  ) {
    tokenDeltaPct =
      ((curTotals.totalTokens - prevTotals.totalTokens) / prevTotals.totalTokens) *
      100;
  }

  const activeDays = (report?.dailyActivity ?? []).filter(
    (d) => d.commitCount > 0 || d.sessionCount > 0 || d.tokens > 0
  ).length;

  const attentionProjects = visibleProjects.filter((p) => p.needsAttention);
  const bloatedSessions = rankings?.summary.bloatedSessionsInRange ?? 0;
  const stalledCount = antiAmnesia?.stalled.length ?? 0;
  const uncommittedCount = antiAmnesia?.uncommitted.length ?? 0;
  const unfinishedCount = antiAmnesia?.unfinished.length ?? 0;
  const attentionCount =
    attentionProjects.length +
    (bloatedSessions > 0 ? 1 : 0);

  let attentionSummary: string | null = null;
  if (unfinishedCount > 0 || stalledCount > 0 || uncommittedCount > 0) {
    const parts: string[] = [];
    if (unfinishedCount > 0) parts.push(`${unfinishedCount} 个未收尾`);
    if (stalledCount > 0) parts.push(`${stalledCount} 个搁置`);
    if (uncommittedCount > 0) parts.push(`${uncommittedCount} 个仅对话`);
    if (attentionProjects.length > 0 && parts.length < 3) {
      parts.push(`${attentionProjects.length} 项风险`);
    }
    attentionSummary = parts.join(" · ");
  } else if (attentionProjects.length > 0) {
    attentionSummary = attentionProjects[0].attentionReason
      ? `${attentionProjects[0].projectName}：${attentionProjects[0].attentionReason}`
      : `${attentionProjects.length} 个项目待关注`;
  } else if (bloatedSessions > 0) {
    attentionSummary = `${bloatedSessions} 个上下文偏长会话`;
  }

  return {
    activeProjects,
    commits,
    linesAdded,
    linesDeleted,
    totalTokens,
    claudeTokens,
    codexTokens,
    agyTokens,
    costUsd,
    costEstimated,
    tokenDeltaPct,
    sessions,
    completedChanges,
    progressEntries,
    activeDays,
    spanDays: spanDays > 0 ? spanDays : Math.max(activeDays, 1),
    attentionCount,
    stalledCount,
    uncommittedCount,
    attentionSummary,
  };
}

export function buildUsageTopProjects(params: {
  tokenSeries: TokenUsageSeriesOverview | null;
  projectFilter: string;
  mode: MetricMode;
  limit?: number | null;
  includeDailySeries?: boolean;
}): UsageTopProjectItem[] {
  const {
    tokenSeries,
    projectFilter,
    mode,
    limit = 6,
    includeDailySeries = false,
  } = params;
  if (!tokenSeries) return [];
  const hasRealCost = tokenSeries.activeSource === "cc_switch";
  const rows = tokenSeries.rows.filter((r) => matchesFilter(r, projectFilter));
  const buckets = tokenSeries.buckets;

  const map = new Map<
    string,
    {
      projectId: string | null;
      projectName: string;
      totals: ReturnType<typeof emptyTotals>;
      rows: TokenSeriesRow[];
      byBucket: Map<string, number>;
      engines: Set<string>;
    }
  >();

  for (const r of rows) {
    const key = r.projectId ?? `unassigned:${r.projectName}`;
    let item = map.get(key);
    if (!item) {
      item = {
        projectId: r.projectId,
        projectName: r.projectName,
        totals: emptyTotals(),
        rows: [],
        byBucket: new Map(),
        engines: new Set(),
      };
      map.set(key, item);
    }
    const rt = rowTotals(r);
    addTotals(item.totals, rt);
    item.rows.push(r);
    if (r.appType) item.engines.add(r.appType);
    if (includeDailySeries) {
      item.byBucket.set(
        r.bucket,
        (item.byBucket.get(r.bucket) ?? 0) + metricOfTotals(rt, mode)
      );
    }
  }

  const all = [...map.values()]
    .map((item) => {
      const resolved = resolveRowsCostUsd(item.rows, hasRealCost);
      return {
        projectId: item.projectId,
        projectName: item.projectName,
        metricTokens: metricOfTotals(item.totals, mode),
        costUsd: resolved.usd,
        costEstimated: resolved.estimated,
        cacheHitRate: calcCacheHitRate(item.totals),
        messages: item.totals.messages,
        engines: [...item.engines],
        ...(includeDailySeries
          ? { dailyTokens: buckets.map((b) => item.byBucket.get(b) ?? 0) }
          : {}),
      };
    })
    .filter((i) => i.metricTokens > 0)
    .sort((a, b) => b.metricTokens - a.metricTokens);

  if (limit === null || limit <= 0) {
    return all;
  }
  return all.slice(0, limit);
}

export function formatAgyQuotaCompact(report: AgyUsageReport | null): {
  status: "ok" | "signed_out" | "unavailable" | "error";
  text: string;
} {
  if (!report) {
    return { status: "unavailable", text: "正在检查 Antigravity 配额..." };
  }
  if (!report.available) {
    return {
      status: "unavailable",
      text: "未检测到 agy CLI，暂无法读取配额",
    };
  }
  if (!report.signedIn) {
    return {
      status: "signed_out",
      text: "Antigravity CLI 尚未登录",
    };
  }
  if (report.error && !report.summaryText && !report.rawJson) {
    return { status: "error", text: report.error };
  }

  if (report.summaryText && report.summaryText.trim()) {
    const firstLine = report.summaryText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(" · ");
    if (firstLine) {
      return { status: "ok", text: firstLine };
    }
  }

  if (report.rawJson && typeof report.rawJson === "object") {
    const entries = Object.entries(report.rawJson)
      .filter(
        ([, v]) =>
          v !== null &&
          v !== undefined &&
          v !== "" &&
          typeof v !== "object"
      )
      .slice(0, 3)
      .map(([k, v]) => `${k}: ${String(v)}`);
    if (entries.length > 0) {
      return { status: "ok", text: entries.join(" · ") };
    }
  }

  return { status: "ok", text: "账号已登录，配额正常" };
}

// ============================================================================
// Natural Calendar Range Helpers (Monday-first week & calendar months)
// ============================================================================

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIsoDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function getThisWeekRange(today: string): {
  startDate: string;
  endDate: string;
} {
  const d = parseLocalIso(today);
  const offsetFromMonday = (d.getDay() + 6) % 7;
  return {
    startDate: addDaysIso(today, -offsetFromMonday),
    endDate: today,
  };
}

export function getLastWeekRange(today: string): {
  startDate: string;
  endDate: string;
} {
  const thisWeekStart = getThisWeekRange(today).startDate;
  return {
    startDate: addDaysIso(thisWeekStart, -7),
    endDate: addDaysIso(thisWeekStart, -1),
  };
}

export function getThisMonthRange(today: string): {
  startDate: string;
  endDate: string;
} {
  const d = parseLocalIso(today);
  const first = new Date(d.getFullYear(), d.getMonth(), 1);
  return {
    startDate: toIsoDate(first),
    endDate: today,
  };
}

export function getLastMonthRange(today: string): {
  startDate: string;
  endDate: string;
} {
  const d = parseLocalIso(today);
  const first = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  const last = new Date(d.getFullYear(), d.getMonth(), 0);
  return {
    startDate: toIsoDate(first),
    endDate: toIsoDate(last),
  };
}

// ============================================================================
// Focus & Rhythm Summary (Concentration + Context Switching + Todo Net Delta)
// ============================================================================

export function computeFocusRhythmSummary(params: {
  report: PeriodReport | null;
  projectRows: OverviewProjectRow[];
  trendPoints: DailyTrendPoint[];
}): FocusRhythmSummary {
  const { report, projectRows, trendPoints } = params;

  const activeRows = projectRows.filter(
    (r) => r.tokens > 0 || r.commits > 0 || r.sessions > 0
  );
  const totalTokens = activeRows.reduce((s, r) => s + r.tokens, 0);
  let top3SharePct: number | null = null;
  let top3Names: string[] = [];

  if (totalTokens > 0) {
    const sorted = [...activeRows].sort((a, b) => b.tokens - a.tokens);
    const top3 = sorted.slice(0, 3);
    top3SharePct = (top3.reduce((s, r) => s + r.tokens, 0) / totalTokens) * 100;
    top3Names = top3.map((r) => r.projectName);
  } else if (activeRows.length > 0) {
    const totalScore = activeRows.reduce((s, r) => s + r.workloadScore, 0);
    if (totalScore > 0) {
      const sorted = [...activeRows].sort(
        (a, b) => b.workloadScore - a.workloadScore
      );
      const top3 = sorted.slice(0, 3);
      top3SharePct =
        (top3.reduce((s, r) => s + r.workloadScore, 0) / totalScore) * 100;
      top3Names = top3.map((r) => r.projectName);
    }
  }

  const activeDays = trendPoints.filter((d) => d.activeProjects.length > 0);
  const avgParallelProjects =
    activeDays.length > 0
      ? activeDays.reduce((s, d) => s + d.activeProjects.length, 0) /
        activeDays.length
      : 0;

  let mostFragmentedDay: FocusRhythmSummary["mostFragmentedDay"] = null;
  for (const d of activeDays) {
    if (
      !mostFragmentedDay ||
      d.activeProjects.length > mostFragmentedDay.count
    ) {
      mostFragmentedDay = {
        date: d.date,
        shortLabel: d.shortLabel,
        count: d.activeProjects.length,
      };
    }
  }

  const zeroCommitBurnDays = trendPoints.filter(
    (d) => d.commits === 0 && (d.tokens >= 200_000 || d.sessions >= 2)
  ).length;

  const newChangesCount = report?.totalNewChanges ?? 0;
  const completedChangesCount = report?.totalCompletedChanges ?? 0;

  return {
    top3SharePct,
    top3Names,
    avgParallelProjects,
    mostFragmentedDay,
    newChangesCount,
    completedChangesCount,
    netTodoDelta: newChangesCount - completedChangesCount,
    zeroCommitBurnDays,
  };
}

// ============================================================================
// Model Family Usage Breakdown (from cross-engine session telemetry)
// ============================================================================

const MODEL_PALETTE = [
  "#3b82f6",
  "#8b5cf6",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#64748b",
];

export function normalizeModelFamily(rawModel: string | null | undefined): {
  family: string;
  searchTerm: string;
} {
  const raw = (rawModel ?? "").trim();
  if (!raw) return { family: "未标注模型", searchTerm: "" };

  const low = raw.toLowerCase();
  // Strip provider prefixes like "anthropic/", "openai/", "google/"
  const bare = low.includes("/") ? low.slice(low.lastIndexOf("/") + 1) : low;

  // Claude families (strip trailing YYYYMMDD / [1m] / -thinking suffixes; minor version is 1-2 digits, never an 8-digit date)
  const claudeMatch = bare.match(
    /claude-(opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2})(?!\d))?/
  );
  if (claudeMatch) {
    const tier =
      claudeMatch[1][0].toUpperCase() + claudeMatch[1].slice(1);
    const ver = claudeMatch[3]
      ? `${claudeMatch[2]}.${claudeMatch[3]}`
      : claudeMatch[2];
    return {
      family: `Claude ${tier} ${ver}`,
      searchTerm: `claude-${claudeMatch[1]}-${claudeMatch[2]}`,
    };
  }
  const claudeLegacy = bare.match(/claude-(\d+)(?:[-.](\d{1,2})(?!\d))?-(opus|sonnet|haiku)/);
  if (claudeLegacy) {
    const tier =
      claudeLegacy[3][0].toUpperCase() + claudeLegacy[3].slice(1);
    const ver = claudeLegacy[2]
      ? `${claudeLegacy[1]}.${claudeLegacy[2]}`
      : claudeLegacy[1];
    return {
      family: `Claude ${tier} ${ver}`,
      searchTerm: claudeLegacy[3],
    };
  }

  // GPT / Codex families
  const gptMatch = bare.match(/gpt-(\d+(?:\.\d+)?)(-[a-z0-9]+)?/);
  if (gptMatch) {
    const suffix =
      gptMatch[2] && !/^-\d{4}/.test(gptMatch[2]) ? gptMatch[2] : "";
    const label = `GPT-${gptMatch[1]}${suffix}`;
    return { family: label, searchTerm: `gpt-${gptMatch[1]}` };
  }
  const oSeries = bare.match(/^(o[134](?:-mini|-pro)?)(?:-\d{4}.*)?$/);
  if (oSeries) {
    return { family: oSeries[1], searchTerm: oSeries[1] };
  }

  // Gemini families
  const gemMatch = bare.match(/gemini-(\d+(?:\.\d+)?)-([a-z]+)/);
  if (gemMatch) {
    const tier = gemMatch[2][0].toUpperCase() + gemMatch[2].slice(1);
    return {
      family: `Gemini ${gemMatch[1]} ${tier}`,
      searchTerm: `gemini-${gemMatch[1]}-${gemMatch[2]}`,
    };
  }

  // Fallback: strip trailing -YYYYMMDD dates
  const cleaned = bare.replace(/-\d{8}$/, "");
  return { family: cleaned, searchTerm: cleaned };
}

export function buildModelUsageBreakdown(
  sessions: SessionRankRecord[],
  limit: number | null = 7
): ModelUsageBucket[] {
  const map = new Map<
    string,
    {
      family: string;
      searchTerm: string;
      tokens: number;
      sessions: number;
      messages: number;
    }
  >();

  let grandTokens = 0;
  for (const s of sessions) {
    if (s.isContextWindowOnly) continue;
    if (s.metricTokens <= 0 && !s.model) continue;
    const { family, searchTerm } = normalizeModelFamily(s.model);
    let bucket = map.get(family);
    if (!bucket) {
      bucket = { family, searchTerm, tokens: 0, sessions: 0, messages: 0 };
      map.set(family, bucket);
    }
    bucket.tokens += s.metricTokens;
    bucket.sessions += 1;
    bucket.messages += s.messages > 0 ? s.messages : s.activityUnits;
    grandTokens += s.metricTokens;
  }

  if (grandTokens <= 0) return [];

  const sorted = [...map.values()]
    .filter((b) => b.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions);

  let head = sorted;
  if (limit !== null && limit > 0 && sorted.length > limit) {
    head = sorted.slice(0, limit - 1);
    const tail = sorted.slice(limit - 1);
    if (tail.length === 1) {
      head.push(tail[0]);
    } else if (tail.length > 1) {
      head.push({
        family: "其他模型",
        searchTerm: "",
        tokens: tail.reduce((s, b) => s + b.tokens, 0),
        sessions: tail.reduce((s, b) => s + b.sessions, 0),
        messages: tail.reduce((s, b) => s + b.messages, 0),
      });
    }
  }

  return head.map((b, idx) => ({
    family: b.family,
    tokens: b.tokens,
    pct: (b.tokens / grandTokens) * 100,
    sessions: b.sessions,
    messages: b.messages,
    tokensPerTurn: b.messages > 0 ? Math.round(b.tokens / b.messages) : null,
    searchTerm: b.searchTerm,
    color: MODEL_PALETTE[idx % MODEL_PALETTE.length],
  }));
}

// ============================================================================
// Full-Portfolio Temperature Strip & 3-Minute Smart Triage Queue
// ============================================================================

const TEMPERATURE_TIER_META: {
  tier: ProjectTemperatureTier;
  label: string;
  hint: string;
  color: string;
}[] = [
  { tier: "hot", label: "活跃", hint: "7 天内有推进", color: "#10b981" },
  { tier: "warm", label: "温热", hint: "闲置 8–14 天", color: "#3b82f6" },
  { tier: "sleeping", label: "沉睡", hint: "闲置 15–30 天", color: "#f59e0b" },
  { tier: "frozen", label: "冰封", hint: "超 30 天或未动过", color: "#6366f1" },
  { tier: "standby", label: "待命", hint: "低频维护或暂缓待命", color: "#94a3b8" },
  { tier: "archived", label: "已归档", hint: "已收官归档", color: "#cbd5e1" },
];

export function buildProjectTemperatureSummary(
  rows: OverviewProjectRow[],
  excludeSandbox: boolean
): ProjectTemperatureSummary {
  const counts = new Map<ProjectTemperatureTier, number>();
  let total = 0;
  for (const r of rows) {
    if (r.isHidden || r.isMissing) continue;
    if (excludeSandbox && r.isSandbox) continue;
    counts.set(r.temperatureTier, (counts.get(r.temperatureTier) ?? 0) + 1);
    total += 1;
  }
  return {
    total,
    tiers: TEMPERATURE_TIER_META.map((m) => {
      const count = counts.get(m.tier) ?? 0;
      return {
        ...m,
        count,
        pct: total > 0 ? (count / total) * 100 : 0,
      };
    }),
  };
}

const TRIAGE_SNOOZE_STORAGE_KEY = "ai-pm-triage-snooze-v1";
export const TRIAGE_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export function loadTriageSnoozes(): TriageSnoozeMap {
  try {
    const raw = window.localStorage.getItem(TRIAGE_SNOOZE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as TriageSnoozeMap;
  } catch {
    return {};
  }
}

export function saveTriageSnoozes(map: TriageSnoozeMap): void {
  try {
    window.localStorage.setItem(TRIAGE_SNOOZE_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

export function isProjectTriageSnoozed(
  projectId: string,
  currentDirtyCount: number,
  snoozes: TriageSnoozeMap,
  nowMs: number = Date.now()
): boolean {
  const entry = snoozes[projectId];
  if (!entry) return false;
  if (entry.snoozedUntilMs <= nowMs) return false;
  // Wake up immediately if new uncommitted changes appeared since snoozing
  if (currentDirtyCount > entry.dirtyCountAtSnooze) return false;
  return true;
}

export function buildTriageQueue(params: {
  report: PeriodReport | null;
  rankings: RankingsSnapshot | null;
  projects: ProjectView[];
  snoozes: TriageSnoozeMap;
  excludeSandbox?: boolean;
  nowMs?: number;
}): TriageQueueItem[] {
  const {
    report,
    rankings,
    projects,
    snoozes,
    excludeSandbox = true,
    nowMs = Date.now(),
  } = params;

  const rankById = new Map(
    (rankings?.projects ?? []).map((p) => [p.projectId, p])
  );
  const reportById = new Map(
    (report?.projects ?? []).map((p) => [p.projectId, p])
  );
  const viewById = new Map(projects.map((p) => [p.id, p]));

  const allIds = new Set<string>([
    ...viewById.keys(),
    ...rankById.keys(),
    ...reportById.keys(),
  ]);

  const items: TriageQueueItem[] = [];

  for (const id of allIds) {
    const pv = viewById.get(id);
    const rank = rankById.get(id);
    const rep = reportById.get(id);
    if (!pv && !rank && !rep) continue;

    const stage = pv?.stage ?? rank?.stage ?? rep?.stage ?? "active";
    if (stage === "archived" || stage === "standby") continue;
    if (rank?.isHidden || pv?.isHidden || rank?.isMissing || pv?.isMissing) {
      continue;
    }

    const groupName = pv?.groupName ?? rank?.groupName ?? rep?.groupName ?? null;
    if (excludeSandbox && isSandboxProject(rank, groupName)) continue;

    const dirtyCount = pv?.health?.git?.dirtyCount ?? 0;
    const aheadCount = pv?.delivery?.aheadCount ?? 0;
    const needsReview = Boolean(pv?.delivery?.needsReview && !pv?.skipReviewCheck);

    if (isProjectTriageSnoozed(id, dirtyCount, snoozes, nowMs)) continue;

    const periodCommits = rep?.commitCount ?? rank?.periodCommits ?? 0;
    const periodSessions = rep?.totalSessions ?? rank?.sessionCountInRange ?? 0;
    const periodTokens = Math.max(
      (rep?.tokenTotal ?? 0) + (rep?.codexTokens ?? 0) + (rep?.agyTokens ?? 0),
      rank?.periodTokens ?? 0
    );

    const idleDays =
      rank?.idleDays !== undefined && rank.idleDays !== null
        ? rank.idleDays
        : periodCommits > 0 || periodSessions > 0
        ? 0
        : estimateIdleDaysFromProjectView(pv, nowMs);
    const temperatureTier = classifyProjectTemperature(stage, idleDays);

    const openChanges = rank?.lifetimeOpenChanges ?? pv?.openChangeCount ?? 0;
    const inProgressChanges =
      rank?.lifetimeInProgressChanges ?? pv?.inProgressChangeCount ?? 0;
    const highPriorityOpen =
      rank?.highPriorityOpen ?? pv?.highPriorityCount ?? 0;

    let primaryReason: TriageReasonKind | null = null;
    let reasonLabel = "";
    let reasonDetail = "";
    let urgencyRank = 99;

    // 1. Unfinished working tree (highest urgency)
    if (dirtyCount > 0 || aheadCount > 0 || needsReview) {
      primaryReason = "unfinished";
      reasonLabel = "未收尾现场";
      reasonDetail = [
        dirtyCount > 0 ? `${dirtyCount} 个未提交改动` : null,
        aheadCount > 0 ? `${aheadCount} 个待推送提交` : null,
        needsReview ? "待代码复盘" : null,
      ]
        .filter(Boolean)
        .join(" · ");
      urgencyRank = 1;
    }
    // 2. Stalled active/committed project (>= 7d idle)
    else if (
      idleDays !== null &&
      idleDays >= 7 &&
      (stage === "active" || inProgressChanges > 0 || highPriorityOpen > 0)
    ) {
      primaryReason = "stalled";
      reasonLabel = "半途搁置";
      const extras = [
        `已闲置 ${idleDays} 天`,
        inProgressChanges > 0 ? `${inProgressChanges} 进行中` : null,
        highPriorityOpen > 0 ? `${highPriorityOpen} 高优待办` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      reasonDetail = extras;
      urgencyRank = 2;
    }
    // 3. Chat-only uncommitted in period
    else if (periodCommits === 0 && (periodSessions > 0 || periodTokens > 0)) {
      primaryReason = "uncommitted";
      reasonLabel = "仅聊未落盘";
      reasonDetail = `${periodSessions} 次会话${
        periodTokens > 0 ? ` · ${formatTokenCount(periodTokens)}` : ""
      } · 本期 0 提交`;
      urgencyRank = 3;
    }
    // 4. Dormant undecided inbox (>= 15d idle or never touched)
    else if (
      stage === "inbox" &&
      (idleDays === null || idleDays >= 15)
    ) {
      primaryReason = "dormant_undecided";
      reasonLabel = idleDays === null ? "长期未动" : "沉睡未表态";
      reasonDetail =
        idleDays === null
          ? `阶段「${stage}」，尚无提交或会话记录`
          : `阶段「${stage}」，已沉睡 ${idleDays} 天`;
      urgencyRank = 4;
    }

    if (!primaryReason) continue;

    items.push({
      projectId: id,
      projectName:
        pv?.displayName?.trim() ||
        pv?.folderName ||
        rank?.projectName ||
        rep?.projectName ||
        id,
      groupName,
      stage,
      idleDays,
      temperatureTier,
      primaryReason,
      reasonLabel,
      reasonDetail,
      urgencyRank,
      dirtyCount,
      aheadCount,
      needsReview,
      branch: pv?.health?.git?.branch ?? null,
      nextChangeTitle: pv?.nextChange?.title ?? null,
      nextChangeStatus: pv?.nextChange?.status ?? null,
      lastCommitSubject: pv?.health?.git?.lastCommitSubject?.trim() || null,
      lastPromptPreview: pv?.claudeActivity?.lastPromptPreview?.trim() || null,
      openChanges,
      inProgressChanges,
      highPriorityOpen,
      periodCommits,
      periodSessions,
      periodTokens,
      topSession: rank?.topSessions[0] ?? null,
    });
  }

  items.sort((a, b) => {
    if (a.urgencyRank !== b.urgencyRank) return a.urgencyRank - b.urgencyRank;
    if (a.dirtyCount !== b.dirtyCount) return b.dirtyCount - a.dirtyCount;
    if (a.highPriorityOpen !== b.highPriorityOpen) {
      return b.highPriorityOpen - a.highPriorityOpen;
    }
    if ((b.idleDays ?? 999) !== (a.idleDays ?? 999)) {
      return (b.idleDays ?? 999) - (a.idleDays ?? 999);
    }
    return b.periodTokens - a.periodTokens;
  });

  return items;
}
