import { describe, expect, it } from "vitest";
import type { ProjectRankRecord, RankingsSnapshot, SessionRankRecord } from "../types";
import {
  buildGroupRankings,
  buildPortfolioQuadrants,
  filterAndSortProjects,
  filterAndSortSessions,
  formatGroupRankingMarkdown,
  formatProjectRankingMarkdown,
  formatRankingsDigestMarkdown,
  formatSessionRankingMarkdown,
  formatTokenDeltaBadge,
} from "./rankingMarkdown";

function makeProject(overrides: Partial<ProjectRankRecord>): ProjectRankRecord {
  const baseScore = { score: 70, grade: "B", verdict: "正常", factors: [] };
  return {
    projectId: "p1",
    projectName: "Demo",
    projectPath: "E:/code/Demo",
    stage: "active",
    effectiveKind: "dev",
    priority: "medium",
    isPinned: false,
    isHidden: false,
    isMissing: false,
    valueTier: null,
    groupName: null,
    currentFocus: "ship v1",
    hasCompanionCli: false,
    companionCliCommand: null,
    periodTokens: 1_000_000,
    periodBilledTokens: 200_000,
    periodClaudeTokens: 800_000,
    periodCodexTokens: 200_000,
    periodMessages: 20,
    periodCompletedChanges: 2,
    periodCommits: 5,
    periodProgress: 1,
    periodOutputScore: 10,
    tokensPerOutput: 100_000,
    avgCacheHitRate: 0.85,
    burnSharePct: 50,
    lifetimeDoneChanges: 6,
    lifetimeOpenChanges: 2,
    lifetimeInProgressChanges: 1,
    lifetimeDroppedChanges: 0,
    highPriorityOpen: 1,
    lifetimeProgress: 4,
    totalCommits: 20,
    releaseArtifactCount: 1,
    latestTag: "v1.0.0",
    sessionCountInRange: 3,
    claudeSessionsInRange: 2,
    codexSessionsInRange: 1,
    t3SessionsInRange: 0,
    agySessionsInRange: 0,
    enginesWithData: ["claude", "codex"],
    tokenCoverageIncomplete: false,
    idleDays: 1,
    lastActiveTs: 1_766_000_000,
    potentialEligible: true,
    potentialSignals: 4,
    value: { ...baseScore, score: 80, grade: "A", verdict: "高价值主力" },
    potential: { ...baseScore, score: 78, grade: "A", verdict: "高潜遗珠" },
    archivedRetro: { ...baseScore, score: 82, grade: "A", verdict: "功成身退" },
    roi: { ...baseScore, score: 85, grade: "A", verdict: "高产高效" },
    health: { ...baseScore, score: 90, grade: "S", verdict: "标杆工程" },
    risk: { ...baseScore, score: 15, grade: "关注", verdict: "轻度关注" },
    topSessions: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionRankRecord>): SessionRankRecord {
  const baseScore = { score: 80, grade: "A", verdict: "高效顺滑", factors: [] };
  return {
    id: "claude:s1",
    engine: "claude",
    title: "Refactor ranking engine",
    projectId: "p1",
    projectName: "Demo",
    projectPath: "E:/code/Demo",
    isUnassigned: false,
    metricTokens: 1_200_000,
    isContextWindowOnly: false,
    billedTokens: 150_000,
    cacheHitRate: 0.88,
    messages: 18,
    activityUnits: 18,
    activityUnitLabel: "18 轮",
    lastActiveTs: 1_766_000_000,
    isArchived: false,
    isSettled: false,
    isPinned: false,
    hasNote: false,
    notePreview: null,
    isGem: true,
    contextStatus: null,
    provider: "claude",
    model: null,
    sessionId: "s1",
    t3ThreadId: null,
    burnSharePct: 60,
    discipline: baseScore,
    bloat: { score: 10, grade: "健康", verdict: "状态可控", factors: [] },
    ...overrides,
  };
}

describe("rankingMarkdown helpers", () => {
  it("filters archived projects properly across lenses", () => {
    const active = makeProject({ projectId: "a", projectName: "ActiveApp", stage: "active" });
    const archived = makeProject({
      projectId: "b",
      projectName: "DoneApp",
      stage: "archived",
      potentialEligible: false,
      archivedRetro: { score: 92, grade: "S", verdict: "功成身退", factors: [] },
    });

    const excluded = filterAndSortProjects([active, archived], {
      lens: "value",
      archiveMode: "exclude",
    });
    expect(excluded.map((p) => p.projectId)).toEqual(["a"]);

    const archivedOnly = filterAndSortProjects([active, archived], {
      lens: "archived",
      archiveMode: "include",
    });
    expect(archivedOnly.map((p) => p.projectId)).toEqual(["b"]);

    const potentialOnly = filterAndSortProjects([active, archived], {
      lens: "potential",
      archiveMode: "include",
    });
    expect(potentialOnly.map((p) => p.projectId)).toEqual(["a"]);
  });

  it("filters and sorts sessions including archived, gems, and AGY activity", () => {
    const claude = makeSession({ id: "c1", engine: "claude", metricTokens: 2_000_000, activityUnits: 12, isGem: false });
    const agy = makeSession({
      id: "a1",
      engine: "agy",
      metricTokens: 0,
      activityUnits: 65,
      activityUnitLabel: "65 步",
      isArchived: false,
      isGem: true,
    });
    const codexArchived = makeSession({
      id: "x1",
      engine: "codex",
      metricTokens: 800_000,
      isArchived: true,
      isUnassigned: true,
      isGem: true,
    });

    const byActivity = filterAndSortSessions([claude, agy, codexArchived], {
      lens: "activity",
      engineFilter: "all",
      archiveFilter: "all",
      onlyGems: false,
      hideUnassigned: false,
      limit: 10,
    });
    expect(byActivity[0].id).toBe("a1");

    const gemsNoUnassigned = filterAndSortSessions([claude, agy, codexArchived], {
      lens: "discipline",
      engineFilter: "all",
      archiveFilter: "all",
      onlyGems: true,
      hideUnassigned: true,
      limit: 10,
    });
    expect(gemsNoUnassigned.map((s) => s.id)).toEqual(["a1"]);
  });

  it("formats markdown tables for projects, sessions, and report digest", () => {
    const p1 = makeProject({ valueTier: "core" });
    const s1 = makeSession({ isArchived: true, isGem: true });
    const snapshot: RankingsSnapshot = {
      startDate: "2026-12-05",
      endDate: "2026-12-18",
      isAllTime: false,
      spanDays: 14,
      generatedAt: "2026-12-18T00:00:00Z",
      elapsedMs: 12,
      summary: {
        totalProjects: 1,
        archivedProjects: 0,
        potentialCandidates: 1,
        highRiskProjects: 0,
        totalTokensInRange: 1_000_000,
        totalClaudeTokens: 800_000,
        totalCodexTokens: 200_000,
        totalSessionsInRange: 1,
        archivedSessionsInRange: 1,
        gemSessionsInRange: 1,
        bloatedSessionsInRange: 0,
      },
      projects: [p1],
      sessions: [s1],
    };

    const projMd = formatProjectRankingMarkdown(snapshot, "value", [p1]);
    expect(projMd).toContain("项目价值榜");
    expect(projMd).toContain("核心高频");

    const sessMd = formatSessionRankingMarkdown(snapshot, "discipline", [s1]);
    expect(sessMd).toContain("会话高效纪律榜");
    expect(sessMd).toContain("★精华");
    expect(sessMd).toContain("已归档");

    const digest = formatRankingsDigestMarkdown(snapshot);
    expect(digest).toContain("## 多口径榜单与效能摘要");
    expect(digest).toContain("### 核心价值 Top 5");
  });

  it("supports sandbox exclusion, group filter, delta badges, and 4-quadrant summary", () => {
    const core = makeProject({
      projectId: "core",
      projectName: "AI项目管理器",
      groupName: "效率工具",
      tokenDeltaPct: 48.2,
    });
    const sandbox = makeProject({
      projectId: "sb",
      projectName: "AI测试区",
      groupName: "实验",
      isNewInPeriod: true,
    });
    const risky = makeProject({
      projectId: "rk",
      projectName: "RiskyRepo",
      groupName: "效率工具",
      risk: { score: 62, grade: "中危", verdict: "中度预警", factors: [] },
    });

    const filtered = filterAndSortProjects([core, sandbox, risky], {
      lens: "value",
      archiveMode: "exclude",
      excludeSandbox: true,
      groupFilter: "效率工具",
    });
    expect(filtered.map((p) => p.projectId)).toEqual(["core", "rk"]);

    expect(formatTokenDeltaBadge(core)?.label).toBe("↑48%");
    expect(formatTokenDeltaBadge(sandbox)?.label).toBe("新进");

    const quads = buildPortfolioQuadrants([core, sandbox, risky], true);
    expect(quads.stars[0].projectId).toBe("core");
    expect(quads.watch.map((p) => p.projectId)).toEqual(["rk"]);
  });

  it("aggregates projects into category tracks with shares and top champions", () => {
    const p1 = makeProject({
      projectId: "p1",
      projectName: "试算TB优化",
      groupName: "审计工具研发",
      periodTokens: 3_000_000,
    });
    const p2 = makeProject({
      projectId: "p2",
      projectName: "将在外",
      groupName: "游戏副业",
      periodTokens: 7_000_000,
    });
    const p3 = makeProject({
      projectId: "p3",
      projectName: "独立小工具",
      groupName: null,
      periodTokens: 0,
    });

    const tracks = buildGroupRankings([p1, p2, p3], {
      lens: "burn",
      archiveMode: "exclude",
    });
    expect(tracks.map((t) => t.groupLabel)).toEqual(["游戏副业", "审计工具研发", "未分类"]);
    expect(tracks[0].burnSharePct).toBeCloseTo(70, 1);
    expect(tracks[0].champions[0].projectName).toBe("将在外");

    const snap: RankingsSnapshot = {
      startDate: "2026-12-05",
      endDate: "2026-12-18",
      isAllTime: false,
      spanDays: 14,
      generatedAt: "2026-12-18T00:00:00Z",
      elapsedMs: 5,
      summary: {
        totalProjects: 3,
        archivedProjects: 0,
        potentialCandidates: 1,
        highRiskProjects: 0,
        totalTokensInRange: 10_000_000,
        totalClaudeTokens: 10_000_000,
        totalCodexTokens: 0,
        totalSessionsInRange: 3,
        archivedSessionsInRange: 0,
        gemSessionsInRange: 0,
        bloatedSessionsInRange: 0,
      },
      projects: [p1, p2, p3],
      sessions: [],
    };
    const md = formatGroupRankingMarkdown(snap, "burn", tracks);
    expect(md).toContain("## 项目赛道榜");
    expect(md).toContain("游戏副业");
    expect(md).toContain("70.0%");
  });

  it("enforces strict entry gates, excludes hidden/missing projects, and searches session models", () => {
    const healthy = makeProject({
      projectId: "h",
      projectName: "ZeroBurnHealthy",
      periodTokens: 0,
      sessionCountInRange: 0,
      periodCommits: 0,
      periodOutputScore: 0,
      periodCompletedChanges: 0,
      risk: { score: 10, grade: "正常", verdict: "健康", factors: [] },
      value: { score: 50, grade: "C", verdict: "常规", factors: [] },
    });
    const hidden = makeProject({
      projectId: "hid",
      projectName: "HiddenRepo",
      isHidden: true,
      risk: { score: 80, grade: "高危", verdict: "高危", factors: [] },
    });
    const risky = makeProject({
      projectId: "r",
      projectName: "RealRisk",
      risk: { score: 55, grade: "中危", verdict: "中危", factors: [] },
      value: { score: 88, grade: "A", verdict: "核心", factors: [] },
    });

    expect(
      filterAndSortProjects([healthy, hidden, risky], {
        lens: "burn",
        archiveMode: "exclude",
      }).map((p) => p.projectId)
    ).toEqual(["r"]);

    expect(
      filterAndSortProjects([healthy, hidden, risky], {
        lens: "risk",
        archiveMode: "exclude",
      }).map((p) => p.projectId)
    ).toEqual(["r"]);

    const quads = buildPortfolioQuadrants([healthy, hidden, risky], false);
    expect(quads.stars.map((p) => p.projectId)).toEqual(["r"]);
    expect(quads.watch.map((p) => p.projectId)).toEqual(["r"]);

    const opusSession = makeSession({
      id: "opus1",
      model: "claude-opus-4-6-20260205",
      bloat: { score: 68, grade: "高危", verdict: "偏长", factors: [] },
    });
    const cleanSession = makeSession({
      id: "sonnet1",
      model: "claude-sonnet-4-5",
      bloat: { score: 12, grade: "健康", verdict: "正常", factors: [] },
    });

    expect(
      filterAndSortSessions([opusSession, cleanSession], {
        lens: "burn",
        engineFilter: "all",
        archiveFilter: "all",
        onlyGems: false,
        hideUnassigned: false,
        search: "claude-opus-4",
        limit: 10,
      }).map((s) => s.id)
    ).toEqual(["opus1"]);

    expect(
      filterAndSortSessions([opusSession, cleanSession], {
        lens: "bloat",
        engineFilter: "all",
        archiveFilter: "all",
        onlyGems: false,
        hideUnassigned: false,
        limit: 10,
      }).map((s) => s.id)
    ).toEqual(["opus1"]);
  });
});
