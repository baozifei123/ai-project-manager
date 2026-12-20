import { formatTokenCount } from "./tokenHeatmap";
import { formatContextTokensCompact } from "./t3codeUtils";
import type {
  GroupChampionItem,
  GroupRankingLens,
  GroupRankRecord,
  LensScore,
  LifecycleStage,
  ProjectRankingLens,
  ProjectRankRecord,
  ProjectValueTier,
  RankingsSnapshot,
  SessionRankingLens,
  SessionRankRecord,
} from "../types";

export interface ProjectLensMeta {
  id: ProjectRankingLens;
  group: "strategic" | "engineering";
  label: string;
  shortLabel: string;
  description: string;
  scored: boolean;
  isRisk?: boolean;
}

export interface SessionLensMeta {
  id: SessionRankingLens;
  label: string;
  shortLabel: string;
  description: string;
  scored: boolean;
  isRisk?: boolean;
}

export interface GroupLensMeta {
  id: GroupRankingLens;
  label: string;
  shortLabel: string;
  description: string;
  mappedProjectLens: ProjectRankingLens;
}

export const GROUP_LENSES: GroupLensMeta[] = [
  {
    id: "burn",
    label: "算力投入",
    shortLabel: "算力",
    description: "按各业务赛道总 Token 消耗与占比排行，一眼看清主业 vs 基建 vs 副业投入比例",
    mappedProjectLens: "burn",
  },
  {
    id: "roi",
    label: "投入产出 ROI",
    shortLabel: "ROI",
    description: "按赛道内活跃项目平均 ROI、区间提交与待改完成量横向对比",
    mappedProjectLens: "roi",
  },
  {
    id: "value",
    label: "资产价值",
    shortLabel: "价值",
    description: "按赛道平均价值分与 A/S 级核心主力项目数量对比，识别核心护城河赛道",
    mappedProjectLens: "value",
  },
  {
    id: "health",
    label: "健康与风险",
    shortLabel: "健康",
    description: "按赛道平均工程成熟度与中高风险项目数对比，发现最需整顿的业务线",
    mappedProjectLens: "health",
  },
];

export const PROJECT_LENSES: ProjectLensMeta[] = [
  {
    id: "value",
    group: "strategic",
    label: "价值榜",
    shortLabel: "价值",
    description: "个人核心资产：真实交付 + 持久复利 + 需求兑现 + 可选价值档位轻校准",
    scored: true,
  },
  {
    id: "potential",
    group: "strategic",
    label: "潜力榜",
    shortLabel: "潜力",
    description: "反空壳真遗珠：低投高萌芽 + 蓝图清晰 + 需求牵引 + 沉睡待唤醒",
    scored: true,
  },
  {
    id: "archived",
    group: "strategic",
    label: "归档复盘榜",
    shortLabel: "归档复盘",
    description: "生命周期盖棺定论：待改闭环率 + 收尾洁净度 + 成果沉淀 + 投入收敛度",
    scored: true,
  },
  {
    id: "roi",
    group: "engineering",
    label: "投入产出榜",
    shortLabel: "ROI",
    description: "合并 Claude + Codex + Antigravity(T3) Token 对照同期提交/待改/进度与缓存纪律",
    scored: true,
  },
  {
    id: "burn",
    group: "engineering",
    label: "重投入榜",
    shortLabel: "重投入",
    description: "纯量纲排行：统计区间内累计 Token、四引擎会话数与消息占比",
    scored: false,
  },
  {
    id: "health",
    group: "engineering",
    label: "工程与交付榜",
    shortLabel: "工程交付",
    description: "代码项目评基建+交付闭环；通用项目自动切换轻量文档与维护口径",
    scored: true,
  },
  {
    id: "risk",
    group: "engineering",
    label: "风险预警榜",
    shortLabel: "风险预警",
    description: "反面榜（高危靠前）：高烧零产出、高优积压、AI 文档/索引滞后与未审代码",
    scored: true,
    isRisk: true,
  },
];

export const SESSION_LENSES: SessionLensMeta[] = [
  {
    id: "burn",
    label: "高耗榜",
    shortLabel: "高耗",
    description: "Claude/Codex/T3(AGY) 按累计 Token；其他 T3 线程按当前上下文窗口水位（标注窗口口径）",
    scored: false,
  },
  {
    id: "discipline",
    label: "高效纪律榜",
    shortLabel: "高效纪律",
    description: "缓存命中纪律 + 收敛度 + 置顶/备注精华标杆加权",
    scored: true,
  },
  {
    id: "bloat",
    label: "膨胀预警榜",
    shortLabel: "膨胀预警",
    description: "反面榜：高耗、低缓存命中、T3 上下文红黄线及超长未收尾轮次",
    scored: true,
    isRisk: true,
  },
  {
    id: "activity",
    label: "深度活跃榜",
    shortLabel: "深度活跃",
    description: "按消息轮次 / AGY 步数 / 线程条目排行，覆盖无 Token 引擎",
    scored: false,
  },
];

export const VALUE_TIER_OPTIONS: {
  value: ProjectValueTier | null;
  label: string;
  badgeCls: string;
}[] = [
  {
    value: null,
    label: "自动",
    badgeCls:
      "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]",
  },
  {
    value: "core",
    label: "核心高频",
    badgeCls:
      "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
  },
  {
    value: "utility",
    label: "实用工具",
    badgeCls:
      "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  },
  {
    value: "milestone",
    label: "阶段产出",
    badgeCls:
      "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
  },
  {
    value: "experimental",
    label: "实验探索",
    badgeCls:
      "border-zinc-500/35 bg-zinc-500/12 text-zinc-600 dark:text-zinc-300",
  },
];

export function valueTierLabel(tier: ProjectValueTier | null | undefined): string {
  return VALUE_TIER_OPTIONS.find((o) => o.value === (tier ?? null))?.label ?? "自动";
}

export function getProjectLensScore(
  p: ProjectRankRecord,
  lens: ProjectRankingLens
): LensScore | null {
  switch (lens) {
    case "value":
      return p.value;
    case "potential":
      return p.potential;
    case "archived":
      return p.archivedRetro;
    case "roi":
      return p.roi;
    case "health":
      return p.health;
    case "risk":
      return p.risk;
    case "burn":
      return null;
  }
}

export type ArchiveFilterMode = "exclude" | "include" | "only";

export interface ProjectFilterOptions {
  lens: ProjectRankingLens;
  archiveMode: ArchiveFilterMode;
  includeMaintainedInArchived?: boolean;
  stageFilter?: LifecycleStage | "all";
  groupFilter?: string | "all";
  excludeSandbox?: boolean;
  search?: string;
}

const SANDBOX_NAME_PATTERN =
  /^(ai测试区|测试区|sandbox|playground|code|tmp|temp|scratch|demo)$/i;

export function isSandboxOrExperimentalProject(p: ProjectRankRecord): boolean {
  if (p.valueTier === "experimental") return true;
  const name = p.projectName.trim();
  if (SANDBOX_NAME_PATTERN.test(name)) return true;
  if (name.includes("测试区") || name.toLowerCase().includes("sandbox")) return true;
  return false;
}

export function formatTokenDeltaBadge(
  p: ProjectRankRecord
): { label: string; tone: "up" | "down" | "new" | "flat" } | null {
  if (p.isNewInPeriod && p.periodTokens > 0) {
    return { label: "新进", tone: "new" };
  }
  if (p.tokenDeltaPct == null) return null;
  const pct = p.tokenDeltaPct;
  if (Math.abs(pct) < 5) {
    return { label: "持平", tone: "flat" };
  }
  if (pct > 0) {
    return {
      label: `↑${pct >= 999 ? "999+" : Math.round(pct)}%`,
      tone: "up",
    };
  }
  return {
    label: `↓${Math.round(Math.abs(pct))}%`,
    tone: "down",
  };
}

export interface PortfolioQuadrantSummary {
  stars: ProjectRankRecord[];
  potentials: ProjectRankRecord[];
  watch: ProjectRankRecord[];
  archivedWins: ProjectRankRecord[];
}

export const RISK_ENTRY_THRESHOLD = 35;
export const BLOAT_ENTRY_THRESHOLD = 35;
export const STAR_VALUE_THRESHOLD = 75;

export function buildPortfolioQuadrants(
  projects: ProjectRankRecord[],
  excludeSandbox = false
): PortfolioQuadrantSummary {
  const pool = projects.filter((p) => {
    if (p.isHidden || p.isMissing) return false;
    if (excludeSandbox && isSandboxOrExperimentalProject(p)) return false;
    return true;
  });
  const stars = pool
    .filter((p) => p.stage !== "archived" && p.value.score >= STAR_VALUE_THRESHOLD)
    .sort((a, b) => b.value.score - a.value.score || b.roi.score - a.roi.score);
  const potentials = pool
    .filter((p) => p.potentialEligible)
    .sort(
      (a, b) =>
        b.potential.score - a.potential.score ||
        b.potentialSignals - a.potentialSignals
    );
  const watch = pool
    .filter(
      (p) =>
        p.stage !== "archived" && p.risk.score >= RISK_ENTRY_THRESHOLD
    )
    .sort((a, b) => b.risk.score - a.risk.score || b.periodTokens - a.periodTokens);
  const archivedWins = pool
    .filter((p) => p.stage === "archived")
    .sort(
      (a, b) =>
        b.archivedRetro.score - a.archivedRetro.score ||
        b.lifetimeDoneChanges - a.lifetimeDoneChanges
    );
  return { stars, potentials, watch, archivedWins };
}

export function filterAndSortProjects(
  projects: ProjectRankRecord[],
  opts: ProjectFilterOptions
): ProjectRankRecord[] {
  const q = (opts.search ?? "").trim().toLowerCase();
  const filtered = projects.filter((p) => {
    if (p.isHidden || p.isMissing) return false;
    if (opts.excludeSandbox && isSandboxOrExperimentalProject(p)) return false;

    // Strict entry gates so zero-burn / zero-risk / zero-output projects don't pad leaderboards
    if (opts.lens === "potential" && !p.potentialEligible) return false;
    if (
      opts.lens === "burn" &&
      p.periodTokens <= 0 &&
      p.sessionCountInRange <= 0
    ) {
      return false;
    }
    if (
      opts.lens === "roi" &&
      p.periodTokens <= 0 &&
      p.periodOutputScore <= 0 &&
      p.periodCommits <= 0 &&
      p.periodCompletedChanges <= 0
    ) {
      return false;
    }
    if (opts.lens === "risk" && p.risk.score < RISK_ENTRY_THRESHOLD) {
      return false;
    }

    if (opts.lens === "archived") {
      if (opts.includeMaintainedInArchived) {
        if (p.stage !== "archived" && p.stage !== "maintained") return false;
      } else if (p.stage !== "archived") {
        return false;
      }
    } else if (opts.archiveMode === "only") {
      if (p.stage !== "archived") return false;
    } else if (opts.archiveMode === "exclude") {
      if (p.stage === "archived") return false;
    }

    if (opts.stageFilter && opts.stageFilter !== "all" && p.stage !== opts.stageFilter) {
      return false;
    }

    if (opts.groupFilter && opts.groupFilter !== "all") {
      const normalizedGroup = p.groupName?.trim() || "__ungrouped__";
      if (normalizedGroup !== opts.groupFilter) return false;
    }

    if (q) {
      const hay = `${p.projectName} ${p.groupName ?? ""} ${p.currentFocus} ${p.projectPath}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    switch (opts.lens) {
      case "value":
        return (
          b.value.score - a.value.score ||
          b.periodTokens - a.periodTokens ||
          a.projectName.localeCompare(b.projectName)
        );
      case "potential":
        return (
          b.potential.score - a.potential.score ||
          b.potentialSignals - a.potentialSignals ||
          a.projectName.localeCompare(b.projectName)
        );
      case "archived":
        return (
          b.archivedRetro.score - a.archivedRetro.score ||
          b.lifetimeDoneChanges - a.lifetimeDoneChanges ||
          b.totalCommits - a.totalCommits
        );
      case "roi":
        return (
          b.roi.score - a.roi.score ||
          b.periodOutputScore - a.periodOutputScore ||
          b.periodTokens - a.periodTokens
        );
      case "burn":
        return (
          b.periodTokens - a.periodTokens ||
          b.sessionCountInRange - a.sessionCountInRange ||
          b.periodMessages - a.periodMessages
        );
      case "health":
        return (
          b.health.score - a.health.score ||
          a.projectName.localeCompare(b.projectName)
        );
      case "risk":
        return (
          b.risk.score - a.risk.score ||
          b.highPriorityOpen - a.highPriorityOpen ||
          b.periodTokens - a.periodTokens
        );
    }
  });
  return sorted;
}

export interface SessionFilterOptions {
  lens: SessionRankingLens;
  engineFilter: "all" | "claude" | "codex" | "t3" | "agy";
  archiveFilter: "all" | "active" | "archived";
  onlyGems: boolean;
  hideUnassigned: boolean;
  search?: string;
  limit: number;
}

export function filterAndSortSessions(
  sessions: SessionRankRecord[],
  opts: SessionFilterOptions
): SessionRankRecord[] {
  const q = (opts.search ?? "").trim().toLowerCase();
  const filtered = sessions.filter((s) => {
    if (opts.engineFilter !== "all" && s.engine !== opts.engineFilter) return false;
    if (opts.archiveFilter === "active" && s.isArchived) return false;
    if (opts.archiveFilter === "archived" && !s.isArchived) return false;
    if (opts.onlyGems && !s.isGem) return false;
    if (opts.hideUnassigned && s.isUnassigned) return false;
    if (opts.lens === "bloat" && s.bloat.score < BLOAT_ENTRY_THRESHOLD) return false;
    if (opts.lens === "burn" && s.metricTokens <= 0) return false;
    if (q) {
      const hay = `${s.title} ${s.projectName} ${s.engine} ${s.model ?? ""} ${s.notePreview ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    switch (opts.lens) {
      case "burn":
        return (
          b.metricTokens - a.metricTokens ||
          b.activityUnits - a.activityUnits ||
          b.lastActiveTs - a.lastActiveTs
        );
      case "discipline":
        return (
          b.discipline.score - a.discipline.score ||
          Number(b.isGem) - Number(a.isGem) ||
          b.lastActiveTs - a.lastActiveTs
        );
      case "bloat":
        return (
          b.bloat.score - a.bloat.score ||
          b.metricTokens - a.metricTokens ||
          b.activityUnits - a.activityUnits
        );
      case "activity":
        return (
          b.activityUnits - a.activityUnits ||
          b.lastActiveTs - a.lastActiveTs
        );
    }
  });

  return sorted.slice(0, Math.max(1, opts.limit));
}

export interface GroupFilterOptions {
  lens: GroupRankingLens;
  archiveMode: ArchiveFilterMode;
  excludeSandbox?: boolean;
  search?: string;
}

export function buildGroupRankings(
  projects: ProjectRankRecord[],
  opts: GroupFilterOptions
): GroupRankRecord[] {
  const q = (opts.search ?? "").trim().toLowerCase();
  const byGroup = new Map<string, { label: string; members: ProjectRankRecord[] }>();
  let grandTokens = 0;

  for (const p of projects) {
    if (p.isHidden || p.isMissing) continue;
    if (opts.excludeSandbox && isSandboxOrExperimentalProject(p)) continue;
    if (opts.archiveMode === "only" && p.stage !== "archived") continue;
    if (opts.archiveMode === "exclude" && p.stage === "archived") continue;

    grandTokens += p.periodTokens;
    const raw = p.groupName?.trim();
    const key = raw ? raw : "__ungrouped__";
    const label = raw ? raw : "未分类";
    const bucket = byGroup.get(key) ?? { label, members: [] };
    bucket.members.push(p);
    byGroup.set(key, bucket);
  }

  const out: GroupRankRecord[] = [];
  for (const [groupKey, { label: groupLabel, members }] of byGroup.entries()) {
    if (q) {
      const hitGroup = groupLabel.toLowerCase().includes(q);
      const hitMember = members.some((m) =>
        m.projectName.toLowerCase().includes(q)
      );
      if (!hitGroup && !hitMember) continue;
    }

    let activeCount = 0;
    let maintainedCount = 0;
    let pausedCount = 0;
    let archivedCount = 0;
    let otherCount = 0;
    let totalTokens = 0;
    let prevTokensSum = 0;
    let hasPrev = false;
    let totalSessions = 0;
    let totalCommits = 0;
    let totalCompletedChanges = 0;
    let totalProgress = 0;
    let valueSum = 0;
    let highValueCount = 0;
    let roiSum = 0;
    let roiN = 0;
    let healthSum = 0;
    let healthN = 0;
    let highRiskCount = 0;

    for (const p of members) {
      if (p.stage === "active") activeCount++;
      else if (p.stage === "maintained") maintainedCount++;
      else if (p.stage === "paused") pausedCount++;
      else if (p.stage === "archived") archivedCount++;
      else otherCount++;

      totalTokens += p.periodTokens;
      if (p.prevPeriodTokens != null) {
        hasPrev = true;
        prevTokensSum += p.prevPeriodTokens;
      }
      totalSessions += p.sessionCountInRange;
      totalCommits += p.periodCommits;
      totalCompletedChanges += p.periodCompletedChanges;
      totalProgress += p.periodProgress;
      valueSum += p.value.score;
      if (p.value.score >= 75) highValueCount++;
      if (p.periodTokens > 0 || p.periodOutputScore > 0) {
        roiSum += p.roi.score;
        roiN++;
      }
      if (!p.isMissing) {
        healthSum += p.health.score;
        healthN++;
      }
      if (p.risk.score >= 40) highRiskCount++;
    }

    const sortedMembers = [...members].sort((a, b) => {
      switch (opts.lens) {
        case "roi":
          return b.roi.score - a.roi.score || b.periodOutputScore - a.periodOutputScore;
        case "value":
          return b.value.score - a.value.score || b.periodTokens - a.periodTokens;
        case "health":
          return b.health.score - a.health.score || a.risk.score - b.risk.score;
        default:
          return b.periodTokens - a.periodTokens || b.sessionCountInRange - a.sessionCountInRange;
      }
    });

    const champions: GroupChampionItem[] = sortedMembers.slice(0, 3).map((p) => {
      if (opts.lens === "roi") {
        return {
          projectId: p.projectId,
          projectName: p.projectName,
          stage: p.stage,
          score: p.roi.score,
          grade: p.roi.grade,
          metricLabel: `${p.roi.score}分 · 产出${p.periodOutputScore}`,
          periodTokens: p.periodTokens,
        };
      }
      if (opts.lens === "value") {
        return {
          projectId: p.projectId,
          projectName: p.projectName,
          stage: p.stage,
          score: p.value.score,
          grade: p.value.grade,
          metricLabel: `${p.value.score}分 · ${p.value.verdict}`,
          periodTokens: p.periodTokens,
        };
      }
      if (opts.lens === "health") {
        return {
          projectId: p.projectId,
          projectName: p.projectName,
          stage: p.stage,
          score: p.health.score,
          grade: p.health.grade,
          metricLabel: `${p.health.score}分 · 风险${p.risk.score}`,
          periodTokens: p.periodTokens,
        };
      }
      return {
        projectId: p.projectId,
        projectName: p.projectName,
        stage: p.stage,
        score: p.value.score,
        grade: p.value.grade,
        metricLabel: `${formatTokenCount(p.periodTokens)} · ${p.sessionCountInRange}会话`,
        periodTokens: p.periodTokens,
      };
    });

    const tokenDeltaPct =
      hasPrev && prevTokensSum > 0
        ? Math.round(
            Math.max(
              -100,
              Math.min(9999, ((totalTokens - prevTokensSum) / prevTokensSum) * 100)
            ) * 10
          ) / 10
        : null;

    out.push({
      groupKey,
      groupLabel,
      projectCount: members.length,
      activeCount,
      maintainedCount,
      pausedCount,
      archivedCount,
      otherCount,
      totalTokens,
      prevTotalTokens: hasPrev ? prevTokensSum : null,
      tokenDeltaPct,
      burnSharePct: grandTokens > 0 ? (totalTokens * 100) / grandTokens : 0,
      totalSessions,
      totalCommits,
      totalCompletedChanges,
      totalProgress,
      avgValueScore: members.length > 0 ? Math.round(valueSum / members.length) : 0,
      highValueCount,
      avgRoiScore: roiN > 0 ? Math.round(roiSum / roiN) : 0,
      avgHealthScore: healthN > 0 ? Math.round(healthSum / healthN) : 0,
      highRiskCount,
      champions,
    });
  }

  out.sort((a, b) => {
    switch (opts.lens) {
      case "roi":
        return b.avgRoiScore - a.avgRoiScore || b.totalCommits - a.totalCommits;
      case "value":
        return b.avgValueScore - a.avgValueScore || b.highValueCount - a.highValueCount;
      case "health":
        return b.avgHealthScore - a.avgHealthScore || a.highRiskCount - b.highRiskCount;
      default:
        return b.totalTokens - a.totalTokens || b.totalSessions - a.totalSessions;
    }
  });
  return out;
}

export function formatGroupRankingMarkdown(
  snapshot: RankingsSnapshot,
  lens: GroupRankingLens,
  rows: GroupRankRecord[]
): string {
  const meta = GROUP_LENSES.find((l) => l.id === lens);
  const rangeLabel = snapshot.isAllTime
    ? `全部历史 ~ ${snapshot.endDate}`
    : `${snapshot.startDate} ~ ${snapshot.endDate}`;
  const lines: string[] = [
    `## 项目赛道榜 · ${meta?.label ?? lens}（${rangeLabel}）`,
    "",
    `- 共 ${rows.length} 条赛道 · 区间总 Token ${formatTokenCount(snapshot.summary.totalTokensInRange)}`,
    "",
  ];
  if (rows.length === 0) {
    lines.push("暂无匹配赛道记录。");
    return lines.join("\n");
  }
  lines.push("| # | 赛道 | 项目数 | 算力占比 | 均价值/ROI/工程 | 赛道 Top 3 冠军 |");
  lines.push("|---:|---|---:|---:|---|---|");
  rows.forEach((g, idx) => {
    const champs = g.champions
      .map((c) => `${escapeMd(c.projectName)}(${c.metricLabel})`)
      .join(" / ");
    lines.push(
      `| ${idx + 1} | ${escapeMd(g.groupLabel)} | ${g.projectCount} | ${formatTokenCount(g.totalTokens)} (${g.burnSharePct.toFixed(1)}%) | ${g.avgValueScore} / ${g.avgRoiScore} / ${g.avgHealthScore} | ${champs || "—"} |`
    );
  });
  return lines.join("\n");
}

function escapeMd(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function formatProjectRankingMarkdown(
  snapshot: RankingsSnapshot,
  lens: ProjectRankingLens,
  rows: ProjectRankRecord[],
  limit = 15
): string {
  const meta = PROJECT_LENSES.find((l) => l.id === lens);
  const rangeLabel = snapshot.isAllTime
    ? `全部历史 ~ ${snapshot.endDate}`
    : `${snapshot.startDate} ~ ${snapshot.endDate}`;
  const top = rows.slice(0, limit);
  const lines: string[] = [
    `## 项目${meta?.label ?? lens}（${rangeLabel}）`,
    "",
    `- 统计范围：共 ${rows.length} 个符合条件项目（展示 Top ${top.length}）· 区间总 Token ${formatTokenCount(snapshot.summary.totalTokensInRange)}`,
    "",
  ];

  if (top.length === 0) {
    lines.push("暂无符合当前口径的项目记录。");
    return lines.join("\n");
  }

  if (lens === "burn") {
    lines.push("| # | 项目 | 阶段 | 总 Token | 占比 | 会话数 | Claude / Codex / AGY |");
    lines.push("|---:|---|---|---:|---:|---:|---|");
    top.forEach((p, idx) => {
      lines.push(
        `| ${idx + 1} | ${escapeMd(p.projectName)} | ${p.stage} | ${formatTokenCount(p.periodTokens)} | ${p.burnSharePct.toFixed(1)}% | ${p.sessionCountInRange} | ${formatTokenCount(p.periodClaudeTokens)} / ${formatTokenCount(p.periodCodexTokens)} / ${formatTokenCount(p.periodAgyTokens ?? 0)} |`
      );
    });
  } else {
    lines.push("| # | 项目 | 阶段 | 评级 | 分数 | 结论 | 关键指标 |");
    lines.push("|---:|---|---|---|---:|---|---|");
    top.forEach((p, idx) => {
      const ls = getProjectLensScore(p, lens);
      const keyMetric =
        lens === "value"
          ? `档位:${valueTierLabel(p.valueTier)} · 完成${p.lifetimeDoneChanges} · 提交${p.totalCommits}`
          : lens === "potential"
          ? `信号${p.potentialSignals}/5 · 高优待改${p.highPriorityOpen} · 闲置${p.idleDays ?? "-"}天`
          : lens === "archived"
          ? `闭环${p.lifetimeDoneChanges}/${p.lifetimeDoneChanges + p.lifetimeOpenChanges + p.lifetimeInProgressChanges} · 放弃${p.lifetimeDroppedChanges} · 产物${p.releaseArtifactCount}`
          : lens === "roi"
          ? `耗${formatTokenCount(p.periodTokens)} · 产出${p.periodOutputScore}${p.tokenCoverageIncomplete ? "(缺部分引擎)" : ""}`
          : lens === "health"
          ? `${p.effectiveKind === "general" ? "通用口径" : "代码口径"} · 产物${p.releaseArtifactCount}`
          : `高优待改${p.highPriorityOpen} · 耗${formatTokenCount(p.periodTokens)}`;
      lines.push(
        `| ${idx + 1} | ${escapeMd(p.projectName)} | ${p.stage} | ${ls?.grade ?? "—"} | ${ls?.score ?? 0} | ${escapeMd(ls?.verdict ?? "")} | ${escapeMd(keyMetric)} |`
      );
    });
  }

  return lines.join("\n");
}

export function formatSessionRankingMarkdown(
  snapshot: RankingsSnapshot,
  lens: SessionRankingLens,
  rows: SessionRankRecord[],
  limit = 15
): string {
  const meta = SESSION_LENSES.find((l) => l.id === lens);
  const rangeLabel = snapshot.isAllTime
    ? `全部历史 ~ ${snapshot.endDate}`
    : `${snapshot.startDate} ~ ${snapshot.endDate}`;
  const top = rows.slice(0, limit);
  const lines: string[] = [
    `## 会话${meta?.label ?? lens}（${rangeLabel}）`,
    "",
    `- 统计范围：区间共 ${snapshot.summary.totalSessionsInRange} 个会话（含 ${snapshot.summary.archivedSessionsInRange} 个已归档，${snapshot.summary.gemSessionsInRange} 个精华标杆）`,
    "",
  ];

  if (top.length === 0) {
    lines.push("暂无符合当前口径的会话记录。");
    return lines.join("\n");
  }

  lines.push("| # | 引擎 | 会话标题 | 归属项目 | 核心指标 | 状态 |");
  lines.push("|---:|---|---|---|---|---|");
  top.forEach((s, idx) => {
    const metric =
      lens === "discipline"
        ? `${s.discipline.grade} ${s.discipline.score}分 (${s.discipline.verdict})`
        : lens === "bloat"
        ? `${s.bloat.grade} ${s.bloat.score}分 (${s.bloat.verdict})`
        : lens === "activity"
        ? s.activityUnitLabel
        : s.isContextWindowOnly
        ? `${formatContextTokensCompact(s.metricTokens)} (窗口)`
        : formatTokenCount(s.metricTokens);
    const flags = [
      s.isGem ? "★精华" : null,
      s.isArchived ? "已归档" : null,
      s.isUnassigned ? "未归属" : null,
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(
      `| ${idx + 1} | ${s.engine.toUpperCase()} | ${escapeMd(s.title.slice(0, 48))} | ${escapeMd(s.projectName)} | ${escapeMd(metric)} | ${flags || "正常"} |`
    );
  });

  return lines.join("\n");
}

/** Compact multi-lens digest suitable for appending to a periodic Markdown report. */
export function formatRankingsDigestMarkdown(snapshot: RankingsSnapshot): string {
  const rangeLabel = snapshot.isAllTime
    ? `全部历史 ~ ${snapshot.endDate}`
    : `${snapshot.startDate} ~ ${snapshot.endDate}`;
  const lines: string[] = [
    "## 多口径榜单与效能摘要",
    "",
    `- 区间：\`${rangeLabel}\` · 项目 ${snapshot.summary.totalProjects} 个（归档 ${snapshot.summary.archivedProjects} · 高潜 ${snapshot.summary.potentialCandidates} · 风险预警 ${snapshot.summary.highRiskProjects}）`,
    `- 算力：总 Token **${formatTokenCount(snapshot.summary.totalTokensInRange)}**（Claude ${formatTokenCount(snapshot.summary.totalClaudeTokens)} + Codex ${formatTokenCount(snapshot.summary.totalCodexTokens)} + AGY ${formatTokenCount(snapshot.summary.totalAgyTokens ?? 0)}）· 会话 ${snapshot.summary.totalSessionsInRange} 个（含归档 ${snapshot.summary.archivedSessionsInRange}）`,
  ];

  const topGroups = buildGroupRankings(snapshot.projects, {
    lens: "burn",
    archiveMode: snapshot.isAllTime ? "include" : "exclude",
  }).slice(0, 6);
  if (topGroups.length > 0) {
    lines.push(
      "",
      "### 各赛道算力与产出分布",
      "| 赛道 | 项目数 | 总 Token | 占比 | 会话 | 提交/完成待改 | 赛道冠军 |",
      "|---|---:|---:|---:|---:|---|---|"
    );
    for (const g of topGroups) {
      const champ = g.champions[0] ? escapeMd(g.champions[0].projectName) : "—";
      lines.push(
        `| ${escapeMd(g.groupLabel)} | ${g.projectCount} | ${formatTokenCount(g.totalTokens)} | ${g.burnSharePct.toFixed(1)}% | ${g.totalSessions} | ${g.totalCommits}/${g.totalCompletedChanges} | ${champ} |`
      );
    }
  }

  const topRoi = filterAndSortProjects(snapshot.projects, {
    lens: "roi",
    archiveMode: snapshot.isAllTime ? "include" : "exclude",
  })
    .filter((p) => p.periodTokens > 0 || p.periodOutputScore > 0)
    .slice(0, 5);
  if (topRoi.length > 0) {
    lines.push("", "### 投入产出 Top 5", "| 项目 | 评级 | 分数 | 消耗 | 产出(待改/提交/日志) | 结论 |", "|---|---|---:|---:|---|---|");
    for (const p of topRoi) {
      lines.push(
        `| ${escapeMd(p.projectName)} | ${p.roi.grade} | ${p.roi.score} | ${formatTokenCount(p.periodTokens)} | ${p.periodCompletedChanges}/${p.periodCommits}/${p.periodProgress} | ${p.roi.verdict} |`
      );
    }
  }

  const topValue = filterAndSortProjects(snapshot.projects, {
    lens: "value",
    archiveMode: "include",
  }).slice(0, 5);
  if (topValue.length > 0) {
    lines.push("", "### 核心价值 Top 5", "| 项目 | 评级 | 分数 | 价值档位 | 累计完成/提交 |", "|---|---|---:|---|---|");
    for (const p of topValue) {
      lines.push(
        `| ${escapeMd(p.projectName)} | ${p.value.grade} | ${p.value.score} | ${valueTierLabel(p.valueTier)} | ${p.lifetimeDoneChanges} / ${p.totalCommits} |`
      );
    }
  }

  const topPotential = filterAndSortProjects(snapshot.projects, {
    lens: "potential",
    archiveMode: "exclude",
  }).slice(0, 3);
  if (topPotential.length > 0) {
    lines.push("", "### 潜力遗珠 Top 3", ...topPotential.map((p) => `- **${escapeMd(p.projectName)}**（${p.potential.grade} ${p.potential.score}分 · ${p.potential.verdict}）：${escapeMd(p.currentFocus || `待改 ${p.lifetimeOpenChanges} 项`)}`));
  }

  const topBloat = filterAndSortSessions(snapshot.sessions, {
    lens: "bloat",
    engineFilter: "all",
    archiveFilter: "all",
    onlyGems: false,
    hideUnassigned: false,
    limit: 5,
  }).filter((s) => s.bloat.score >= 30);
  if (topBloat.length > 0) {
    lines.push("", "### 需关注膨胀会话", ...topBloat.map((s) => `- [${s.engine.toUpperCase()}] **${escapeMd(s.title.slice(0, 42))}**（${escapeMd(s.projectName)} · 风险 ${s.bloat.score}分 · ${s.bloat.verdict}）`));
  }

  return lines.join("\n");
}
