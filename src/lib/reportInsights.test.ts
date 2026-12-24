import { describe, expect, it } from "vitest";
import type {
  AgyUsageReport,
  PeriodReport,
  ProjectRankRecord,
  ProjectView,
  RankingsSnapshot,
  SessionRankRecord,
  TokenUsageSeriesOverview,
} from "../types";
import {
  aggregateOverviewGroups,
  buildAntiAmnesiaBuckets,
  buildDailyTrendSeries,
  buildModelUsageBreakdown,
  buildOverviewProjectRows,
  buildProjectTemperatureSummary,
  buildTriageQueue,
  buildUsageTopProjects,
  classifyProjectTemperature,
  computeFocusRhythmSummary,
  computeOverviewHeroKpis,
  filterAndSortOverviewProjects,
  formatAgyQuotaCompact,
  formatAntiAmnesiaMarkdown,
  getLastMonthRange,
  getLastWeekRange,
  getThisMonthRange,
  getThisWeekRange,
  isProjectTriageSnoozed,
  normalizeModelFamily,
} from "./reportInsights";

function makeRankProject(
  overrides: Partial<ProjectRankRecord> & { projectId: string; projectName: string }
): ProjectRankRecord {
  const emptyLens = { score: 0, grade: "B", verdict: "正常", factors: [] };
  return {
    projectPath: `E:/code/${overrides.projectId}`,
    stage: "active",
    effectiveKind: "dev",
    priority: "medium",
    isPinned: false,
    isHidden: false,
    isMissing: false,
    valueTier: null,
    groupName: null,
    currentFocus: "",
    hasCompanionCli: false,
    companionCliCommand: null,
    periodTokens: 0,
    periodBilledTokens: 0,
    periodClaudeTokens: 0,
    periodCodexTokens: 0,
    periodMessages: 0,
    periodCompletedChanges: 0,
    periodCommits: 0,
    periodProgress: 0,
    periodOutputScore: 0,
    tokensPerOutput: null,
    avgCacheHitRate: null,
    burnSharePct: 0,
    lifetimeDoneChanges: 0,
    lifetimeOpenChanges: 0,
    lifetimeInProgressChanges: 0,
    lifetimeDroppedChanges: 0,
    highPriorityOpen: 0,
    lifetimeProgress: 0,
    totalCommits: 0,
    releaseArtifactCount: 0,
    latestTag: null,
    sessionCountInRange: 0,
    claudeSessionsInRange: 0,
    codexSessionsInRange: 0,
    t3SessionsInRange: 0,
    agySessionsInRange: 0,
    enginesWithData: [],
    tokenCoverageIncomplete: false,
    idleDays: null,
    lastActiveTs: null,
    potentialEligible: false,
    potentialSignals: 0,
    value: emptyLens,
    potential: emptyLens,
    archivedRetro: emptyLens,
    roi: emptyLens,
    health: emptyLens,
    risk: { score: 10, grade: "正常", verdict: "健康", factors: [] },
    topSessions: [],
    ...overrides,
  };
}

describe("reportInsights", () => {
  it("merges report, rankings, and real cc-switch costs into unified project rows", () => {
    const report: PeriodReport = {
      days: 7,
      sinceDate: "2026-12-14",
      untilDate: "2026-12-20",
      activeProjectCount: 2,
      totalCompletedChanges: 3,
      totalProgressEntries: 2,
      totalCommits: 12,
      totalLinesAdded: 800,
      totalLinesDeleted: 120,
      projects: [
        {
          projectId: "p1",
          projectName: "主项目",
          groupName: "核心产品",
          stage: "active",
          completedChanges: ["完成重构"],
          progressEntries: [],
          commitCount: 10,
          commitSubjects: [],
          linesAdded: 700,
          linesDeleted: 100,
          totalSessions: 6,
          tokenTotal: 2_000_000,
          isNewProject: true,
        },
        {
          projectId: "p2",
          projectName: "实验 Demo",
          groupName: "沙盒",
          stage: "active",
          completedChanges: [],
          progressEntries: [],
          commitCount: 2,
          commitSubjects: [],
          linesAdded: 100,
          linesDeleted: 20,
          totalSessions: 1,
          tokenTotal: 200_000,
        },
      ],
      markdown: "",
    };

    const rankings: RankingsSnapshot = {
      startDate: "2026-12-14",
      endDate: "2026-12-20",
      isAllTime: false,
      spanDays: 7,
      generatedAt: "2026-12-20T00:00:00Z",
      elapsedMs: 12,
      summary: {
        totalProjects: 2,
        archivedProjects: 0,
        potentialCandidates: 0,
        highRiskProjects: 1,
        totalTokensInRange: 2_200_000,
        totalClaudeTokens: 2_200_000,
        totalCodexTokens: 0,
        totalSessionsInRange: 7,
        archivedSessionsInRange: 0,
        gemSessionsInRange: 0,
        bloatedSessionsInRange: 1,
      },
      projects: [
        makeRankProject({
          projectId: "p1",
          projectName: "主项目",
          groupName: "核心产品",
          periodTokens: 2_000_000,
          risk: {
            score: 62,
            grade: "高危",
            verdict: "需关注",
            factors: [
              {
                key: "dirty_git",
                label: "工作区有未提交变更",
                points: 25,
                maxPoints: 30,
                detail: "",
                tone: "negative",
              },
            ],
          },
        }),
        makeRankProject({
          projectId: "p2",
          projectName: "实验 Demo",
          groupName: "沙盒",
          valueTier: "experimental",
          periodTokens: 200_000,
        }),
      ],
      sessions: [],
    };

    const tokenSeries: TokenUsageSeriesOverview = {
      preset: "custom",
      granularity: "day",
      activeSource: "cc_switch",
      ccSwitchAvailable: true,
      appFilter: "all",
      availableApps: ["claude"],
      buckets: ["2026-12-14", "2026-12-20"],
      startLabel: "2026-12-14",
      endLabel: "2026-12-20",
      previousStartLabel: "2026-12-07",
      previousEndLabel: "2026-12-13",
      rows: [
        {
          bucket: "2026-12-20",
          projectId: "p1",
          projectName: "主项目",
          appType: "claude",
          isRollup: false,
          inputTokens: 100_000,
          outputTokens: 50_000,
          cacheCreationTokens: 50_000,
          cacheReadTokens: 1_800_000,
          messages: 10,
          costUsd: 4.5,
        },
      ],
      previousRows: [
        {
          bucket: "2026-12-10",
          projectId: "p1",
          projectName: "主项目",
          appType: "claude",
          isRollup: false,
          inputTokens: 50_000,
          outputTokens: 50_000,
          cacheCreationTokens: 0,
          cacheReadTokens: 900_000,
          messages: 5,
          costUsd: 2.0,
        },
      ],
      coverage: {
        sourceExists: true,
        discoveredFiles: 1,
        parsedFiles: 1,
        cachedFiles: 0,
        failedFiles: 0,
        changingFiles: 0,
        malformedUsageLines: 0,
        cacheError: false,
        elapsedMs: 5,
      },
    };

    const rows = buildOverviewProjectRows({ report, rankings, tokenSeries });
    expect(rows).toHaveLength(2);
    const main = rows.find((r) => r.projectId === "p1")!;
    expect(main.costUsd).toBeCloseTo(4.5, 4);
    expect(main.costEstimated).toBe(false);
    expect(main.needsAttention).toBe(true);
    expect(main.attentionReason).toBe("工作区有未提交变更");
    expect(main.isNew).toBe(true);

    const noSandbox = filterAndSortOverviewProjects(rows, {
      filter: "all",
      includeArchived: false,
      excludeSandbox: true,
      search: "",
      sortKey: "commits",
      sortDir: "desc",
    });
    expect(noSandbox.map((r) => r.projectId)).toEqual(["p1"]);

    const groups = aggregateOverviewGroups(rows, "tokens", "desc");
    expect(groups.map((g) => g.groupName)).toEqual(["核心产品", "沙盒"]);

    const kpis = computeOverviewHeroKpis({
      report,
      rankings,
      tokenSeries,
      visibleProjects: rows,
      spanDays: 7,
    });
    expect(kpis.commits).toBe(12);
    expect(kpis.costUsd).toBeCloseTo(4.5, 4);
    expect(kpis.tokenDeltaPct).toBeCloseTo(100, 1);
    expect(kpis.attentionCount).toBe(2);
  });

  it("fills quiet days in short daily trend series", () => {
    const report = {
      dailyActivity: [
        {
          date: "2026-12-18",
          commitCount: 4,
          linesAdded: 120,
          linesDeleted: 20,
          sessionCount: 3,
          tokens: 500_000,
          activeProjects: ["项目A"],
        },
      ],
    } as unknown as PeriodReport;

    const series = buildDailyTrendSeries({
      report,
      startDate: "2026-12-17",
      endDate: "2026-12-20",
    });
    expect(series.map((d) => d.date)).toEqual([
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
    ]);
    expect(series[0].commits).toBe(0);
    expect(series[1].commits).toBe(4);
    expect(series[1].shortLabel).toBe("12/18");
  });

  it("formats compact AGY quota summary", () => {
    const agyOk: AgyUsageReport = {
      available: true,
      signedIn: true,
      binaryVersion: "1.2.3",
      summaryText: "Pro Plan · 剩余 82% 配额\n重置时间 00:00",
      rawJson: null,
      error: null,
      fetchedAt: "2026-12-20T00:00:00Z",
    };
    expect(formatAgyQuotaCompact(agyOk)).toEqual({
      status: "ok",
      text: "Pro Plan · 剩余 82% 配额 · 重置时间 00:00",
    });
  });

  it("surfaces stalled, uncommitted, and unmanaged projects for anti-amnesia review", () => {
    const report = {
      projects: [
        {
          projectId: "p-chat",
          projectName: "只聊没写代码",
          groupName: "产品",
          stage: "active",
          completedChanges: [],
          progressEntries: [],
          commitCount: 0,
          commitSubjects: [],
          totalSessions: 4,
          tokenTotal: 1_200_000,
        },
      ],
    } as unknown as PeriodReport;

    const rankings = {
      projects: [
        makeRankProject({
          projectId: "p-stalled",
          projectName: "搁置两周的核心项目",
          groupName: "核心产品",
          stage: "active",
          idleDays: 14,
          lifetimeInProgressChanges: 2,
          highPriorityOpen: 1,
        }),
        makeRankProject({
          projectId: "p-sandbox",
          projectName: "测试区",
          stage: "active",
          idleDays: 30,
          valueTier: "experimental",
        }),
      ],
      summary: {
        unassignedBuckets: [
          {
            cwd: "E:/tmp/new-idea",
            folderName: "new-idea",
            totalTokens: 900_000,
            sessionCount: 3,
            engines: ["claude"],
          },
        ],
      },
    } as unknown as RankingsSnapshot;

    const buckets = buildAntiAmnesiaBuckets({ report, rankings });
    expect(buckets.stalled.map((s) => s.projectId)).toEqual(["p-stalled"]);
    expect(buckets.uncommitted.map((u) => u.projectId)).toEqual(["p-chat"]);
    expect(buckets.unmanaged).toHaveLength(1);
    expect(buckets.totalCount).toBe(3);

    const md = formatAntiAmnesiaMarkdown(buckets);
    expect(md).toContain("## 待接续与防遗忘清单");
    expect(md).toContain("搁置两周的核心项目");
    expect(md).toContain("只聊没写代码");
    expect(md).toContain("new-idea");

    const top = buildUsageTopProjects({
      tokenSeries: {
        preset: "custom",
        granularity: "day",
        activeSource: "cc_switch",
        ccSwitchAvailable: true,
        appFilter: "all",
        availableApps: ["claude"],
        buckets: ["2026-12-20"],
        startLabel: "2026-12-20",
        endLabel: "2026-12-20",
        previousStartLabel: null,
        previousEndLabel: null,
        rows: [
          {
            bucket: "2026-12-20",
            projectId: "p1",
            projectName: "项目甲",
            appType: "claude",
            isRollup: false,
            inputTokens: 100_000,
            outputTokens: 50_000,
            cacheCreationTokens: 50_000,
            cacheReadTokens: 800_000,
            messages: 10,
            costUsd: 2.5,
          },
        ],
        previousRows: [],
        coverage: {
          sourceExists: true,
          discoveredFiles: 1,
          parsedFiles: 1,
          cachedFiles: 0,
          failedFiles: 0,
          changingFiles: 0,
          malformedUsageLines: 0,
          cacheError: false,
          elapsedMs: 1,
        },
      },
      projectFilter: "__all__",
      mode: "total",
    });
    expect(top).toHaveLength(1);
    expect(top[0].projectName).toBe("项目甲");
    expect(top[0].costUsd).toBeCloseTo(2.5, 4);
    expect(top[0].cacheHitRate).toBeCloseTo(800_000 / 950_000, 4);
  });

  it("detects unfinished working trees (dirty / unpushed / needs review)", () => {
    const projects = [
      {
        id: "p-dirty",
        folderName: "dirty-repo",
        displayName: "未提交项目",
        stage: "active",
        groupName: "核心产品",
        isHidden: false,
        isMissing: false,
        skipReviewCheck: false,
        health: {
          git: {
            initialized: true,
            state: "dirty",
            branch: "main",
            dirtyCount: 4,
            hasRemote: true,
            lastCommitTs: 1000,
            lastCommitSubject: "feat: wip",
          },
        },
        delivery: { aheadCount: 2, needsReview: false },
      },
      {
        id: "p-archived",
        folderName: "old-repo",
        displayName: "已归档脏库",
        stage: "archived",
        groupName: null,
        isHidden: false,
        isMissing: false,
        skipReviewCheck: false,
        health: { git: { dirtyCount: 9 } },
        delivery: { aheadCount: 1, needsReview: true },
      },
    ] as unknown as ProjectView[];

    const buckets = buildAntiAmnesiaBuckets({
      report: null,
      rankings: null,
      projects,
    });
    expect(buckets.unfinished).toHaveLength(1);
    expect(buckets.unfinished[0].projectId).toBe("p-dirty");
    expect(buckets.unfinished[0].dirtyCount).toBe(4);
    expect(buckets.unfinished[0].aheadCount).toBe(2);

    const md = formatAntiAmnesiaMarkdown(buckets);
    expect(md).toContain("未收尾现场");
    expect(md).toContain("4 个未提交改动");
    expect(md).toContain("2 个待推送提交");
  });

  it("computes natural calendar ranges (Monday-first week & months)", () => {
    // 2026-12-20 is Sunday
    expect(getThisWeekRange("2026-12-20")).toEqual({
      startDate: "2026-12-14",
      endDate: "2026-12-20",
    });
    expect(getLastWeekRange("2026-12-20")).toEqual({
      startDate: "2026-12-07",
      endDate: "2026-12-13",
    });
    expect(getThisMonthRange("2026-12-20")).toEqual({
      startDate: "2026-12-01",
      endDate: "2026-12-20",
    });
    expect(getLastMonthRange("2026-01-15")).toEqual({
      startDate: "2025-12-01",
      endDate: "2025-12-31",
    });
  });

  it("computes focus concentration, parallel switching, and todo delta", () => {
    const report = {
      totalNewChanges: 5,
      totalCompletedChanges: 8,
    } as unknown as PeriodReport;

    const projectRows = [
      { projectId: "1", projectName: "A", tokens: 600_000, commits: 4, sessions: 3, workloadScore: 10 },
      { projectId: "2", projectName: "B", tokens: 200_000, commits: 2, sessions: 2, workloadScore: 6 },
      { projectId: "3", projectName: "C", tokens: 100_000, commits: 1, sessions: 1, workloadScore: 3 },
      { projectId: "4", projectName: "D", tokens: 100_000, commits: 1, sessions: 1, workloadScore: 3 },
    ] as unknown as ReturnType<typeof buildOverviewProjectRows>;

    const trendPoints = [
      { date: "2026-12-18", shortLabel: "12/18", commits: 4, linesAdded: 0, linesDeleted: 0, sessions: 2, tokens: 300_000, activeProjects: ["A", "B"] },
      { date: "2026-12-19", shortLabel: "12/19", commits: 0, linesAdded: 0, linesDeleted: 0, sessions: 3, tokens: 500_000, activeProjects: ["A", "B", "C", "D"] },
      { date: "2026-12-20", shortLabel: "12/20", commits: 0, linesAdded: 0, linesDeleted: 0, sessions: 0, tokens: 0, activeProjects: [] },
    ];

    const summary = computeFocusRhythmSummary({ report, projectRows, trendPoints });
    expect(summary.top3SharePct).toBeCloseTo(90, 1);
    expect(summary.avgParallelProjects).toBeCloseTo(3, 1);
    expect(summary.mostFragmentedDay?.date).toBe("2026-12-19");
    expect(summary.mostFragmentedDay?.count).toBe(4);
    expect(summary.netTodoDelta).toBe(-3);
    expect(summary.zeroCommitBurnDays).toBe(1);
  });

  it("normalizes model families and aggregates model usage breakdown", () => {
    expect(normalizeModelFamily("claude-opus-4-6-20260205").family).toBe("Claude Opus 4.6");
    expect(normalizeModelFamily("anthropic/claude-sonnet-4-5-20250929[1m]").family).toBe("Claude Sonnet 4.5");
    expect(normalizeModelFamily("gpt-5.4").family).toBe("GPT-5.4");
    expect(normalizeModelFamily("gemini-2.5-pro-preview-06-05").family).toBe("Gemini 2.5 Pro");

    const sessions = [
      { id: "1", model: "claude-opus-4-6-20260205", metricTokens: 1_500_000, messages: 15, activityUnits: 15 },
      { id: "2", model: "claude-opus-4-6", metricTokens: 500_000, messages: 5, activityUnits: 5 },
      { id: "3", model: "gpt-5.4", metricTokens: 1_000_000, messages: 20, activityUnits: 20 },
    ] as unknown as SessionRankRecord[];

    const breakdown = buildModelUsageBreakdown(sessions);
    expect(breakdown).toHaveLength(2);
    expect(breakdown[0].family).toBe("Claude Opus 4.6");
    expect(breakdown[0].tokens).toBe(2_000_000);
    expect(breakdown[0].sessions).toBe(2);
    expect(breakdown[0].tokensPerTurn).toBe(100_000);
    expect(breakdown[0].pct).toBeCloseTo(66.67, 1);
    expect(breakdown[1].family).toBe("GPT-5.4");
    expect(breakdown[1].tokensPerTurn).toBe(50_000);
  });

  it("classifies 6-tier project temperature map and filters zero-activity cold projects", () => {
    expect(classifyProjectTemperature("active", 3)).toBe("hot");
    expect(classifyProjectTemperature("active", 10)).toBe("warm");
    expect(classifyProjectTemperature("inbox", 20)).toBe("sleeping");
    expect(classifyProjectTemperature("inbox", null)).toBe("frozen");
    expect(classifyProjectTemperature("standby", 45)).toBe("standby");
    expect(classifyProjectTemperature("archived", 2)).toBe("archived");

    const rankings = {
      projects: [
        makeRankProject({ projectId: "p-hot", projectName: "热项", stage: "active", idleDays: 1 }),
        makeRankProject({ projectId: "p-sleep", projectName: "沉睡项", stage: "inbox", idleDays: 22 }),
        makeRankProject({ projectId: "p-frozen", projectName: "冰封项", stage: "inbox", idleDays: null }),
        makeRankProject({ projectId: "p-standby", projectName: "待命项", stage: "standby", idleDays: 40 }),
        makeRankProject({ projectId: "p-arch", projectName: "归档项", stage: "archived", idleDays: 5 }),
      ],
      sessions: [],
      summary: {},
    } as unknown as RankingsSnapshot;

    const rows = buildOverviewProjectRows({
      report: null,
      rankings,
      tokenSeries: null,
    });
    const tempSummary = buildProjectTemperatureSummary(rows, false);
    expect(tempSummary.total).toBe(5);
    expect(tempSummary.tiers.find((t) => t.tier === "standby")?.count).toBe(1);
    expect(tempSummary.tiers.find((t) => t.tier === "frozen")?.count).toBe(1);

    // Clicking "frozen" tier reveals zero-activity idea project that default "all" hides
    const frozenOnly = filterAndSortOverviewProjects(rows, {
      filter: "all",
      includeArchived: false,
      excludeSandbox: false,
      temperatureFilter: "frozen",
      search: "",
      sortKey: "name",
      sortDir: "asc",
    });
    expect(frozenOnly.map((r) => r.projectId)).toEqual(["p-frozen"]);

    // Clicking "archived" tier reveals archived project even when includeArchived is false
    const archOnly = filterAndSortOverviewProjects(rows, {
      filter: "all",
      includeArchived: false,
      excludeSandbox: false,
      temperatureFilter: "archived",
      search: "",
      sortKey: "name",
      sortDir: "asc",
    });
    expect(archOnly.map((r) => r.projectId)).toEqual(["p-arch"]);
  });

  it("builds prioritized triage queue and wakes snoozed projects on new dirty files", () => {
    const nowMs = 1_800_000_000_000;
    const snoozes = {
      "p-snoozed-clean": { snoozedUntilMs: nowMs + 86_400_000, dirtyCountAtSnooze: 0 },
      "p-snoozed-woken": { snoozedUntilMs: nowMs + 86_400_000, dirtyCountAtSnooze: 1 },
    };

    expect(isProjectTriageSnoozed("p-snoozed-clean", 0, snoozes, nowMs)).toBe(true);
    expect(isProjectTriageSnoozed("p-snoozed-woken", 3, snoozes, nowMs)).toBe(false);

    const projects = [
      {
        id: "p-snoozed-clean",
        folderName: "snoozed-clean",
        displayName: "已免打扰沉睡项",
        stage: "inbox",
        isHidden: false,
        isMissing: false,
        skipReviewCheck: false,
        health: { git: { dirtyCount: 0 } },
        delivery: { aheadCount: 0, needsReview: false },
      },
      {
        id: "p-snoozed-woken",
        folderName: "snoozed-woken",
        displayName: "新脏改动唤醒项",
        stage: "active",
        isHidden: false,
        isMissing: false,
        skipReviewCheck: false,
        health: { git: { dirtyCount: 3, branch: "feat/x" } },
        delivery: { aheadCount: 0, needsReview: false },
      },
      {
        id: "p-dormant",
        folderName: "dormant-inbox",
        displayName: "沉睡点子",
        stage: "inbox",
        isHidden: false,
        isMissing: false,
        skipReviewCheck: false,
        health: { git: { dirtyCount: 0 } },
        delivery: { aheadCount: 0, needsReview: false },
      },
      {
        id: "p-standby",
        folderName: "standby-proj",
        displayName: "待命项目",
        stage: "standby",
        isHidden: false,
        isMissing: false,
        skipReviewCheck: false,
        health: { git: { dirtyCount: 2 } },
        delivery: { aheadCount: 0, needsReview: false },
      },
    ] as unknown as ProjectView[];

    const rankings = {
      projects: [
        makeRankProject({ projectId: "p-snoozed-clean", projectName: "已免打扰沉睡项", stage: "inbox", idleDays: 25 }),
        makeRankProject({ projectId: "p-snoozed-woken", projectName: "新脏改动唤醒项", stage: "active", idleDays: 2 }),
        makeRankProject({ projectId: "p-dormant", projectName: "沉睡点子", stage: "inbox", idleDays: 20 }),
        makeRankProject({ projectId: "p-standby", projectName: "待命项目", stage: "standby", idleDays: 30 }),
      ],
      sessions: [],
      summary: {},
    } as unknown as RankingsSnapshot;

    const queue = buildTriageQueue({
      report: null,
      rankings,
      projects,
      snoozes,
      nowMs,
    });
    expect(queue.map((q) => q.projectId)).toEqual(["p-snoozed-woken", "p-dormant"]);
    expect(queue[0].primaryReason).toBe("unfinished");
    expect(queue[1].primaryReason).toBe("dormant_undecided");
  });

  it("handles Claude 4 dated model IDs, filters context-window-only sessions, and keeps mixed costEstimated accurate", () => {
    expect(normalizeModelFamily("claude-sonnet-4-20250514").family).toBe(
      "Claude Sonnet 4"
    );
    expect(normalizeModelFamily("claude-opus-4-5-20251101").family).toBe(
      "Claude Opus 4.5"
    );
    expect(normalizeModelFamily("claude-3-5-sonnet-20241022").family).toBe(
      "Claude Sonnet 3.5"
    );

    const breakdown = buildModelUsageBreakdown([
      {
        id: "s1",
        source: "claude",
        model: "claude-sonnet-4-20250514",
        metricTokens: 1_000_000,
        isContextWindowOnly: false,
        messages: 10,
        activityUnits: 10,
      } as unknown as SessionRankRecord,
      {
        id: "s2",
        source: "t3",
        model: "gpt-5",
        metricTokens: 180_000,
        isContextWindowOnly: true,
        messages: 1,
        activityUnits: 1,
      } as unknown as SessionRankRecord,
    ]);
    expect(breakdown).toHaveLength(1);
    expect(breakdown[0].family).toBe("Claude Sonnet 4");
    expect(breakdown[0].tokens).toBe(1_000_000);

    // Group aggregation: mixing 1 exact ($1.00) + 1 estimated (~$10.00) MUST remain costEstimated = true
    const baseRow = {
      groupName: "核心",
      isUngrouped: false,
      stage: "active",
      isArchived: false,
      isHidden: false,
      isMissing: false,
      isSandbox: false,
      isNew: false,
      commits: 1,
      linesAdded: 10,
      linesDeleted: 2,
      sessions: 1,
      tokenDeltaPct: null,
      cacheHitRate: 0.8,
      idleDays: 0,
      temperatureTier: "hot" as const,
      workloadScore: 1,
      needsAttention: false,
      attentionReason: null,
      riskScore: 0,
      sessionOnly: false,
      rankProject: null,
      reportProject: null,
      projectView: null,
    };
    const groups = aggregateOverviewGroups(
      [
        {
          ...baseRow,
          projectId: "p1",
          projectName: "甲",
          tokens: 100_000,
          costUsd: 1.0,
          costEstimated: false,
        },
        {
          ...baseRow,
          projectId: "p2",
          projectName: "乙",
          tokens: 2_000_000,
          costUsd: 10.0,
          costEstimated: true,
          cacheHitRate: null,
        },
      ],
      "tokens",
      "desc"
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].costUsd).toBeCloseTo(11.0, 5);
    expect(groups[0].costEstimated).toBe(true);
  });
});
