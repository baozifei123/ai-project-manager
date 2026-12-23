import { describe, expect, it } from "vitest";
import type { ShowcaseItem, ShowcaseSnapshot } from "../types";
import {
  applyOptimisticShowcasePatch,
  computeAllTimeShowcaseMetrics,
  filterAndSortShowcaseItems,
  formatShowcaseBriefingSection,
  formatShowcaseHtml,
  formatShowcaseMarkdown,
  groupShowcaseItems,
  selectExportShowcaseItems,
  selectFlagshipItems,
} from "./showcaseUtils";

function makeItem(overrides: Partial<ShowcaseItem> = {}): ShowcaseItem {
  return {
    itemKey: "project:p1",
    itemKind: "project",
    projectId: "p1",
    cliCommand: "zhtb",
    skillName: "tb-cli",
    title: "中汇试算 TB 工作台",
    groupName: "审计效率",
    stage: "active",
    valueTier: "core",
    inclusion: "auto",
    autoQualified: true,
    autoQualifyReasons: ["2 个交付产物", "含伴生 CLI"],
    isIncluded: true,
    isFlagship: false,
    isNonWorkGroup: false,
    category: "desktop",
    inferredCategory: "desktop",
    categoryOverridden: false,
    pitch: "面向审计团队的桌面级试算平衡表装配与核对工具",
    autoPitch: "面向审计团队的桌面级试算平衡表装配与核对工具",
    pitchSource: "readme",
    highlights: ["全组 15 人日常使用", "单项目省 3 小时"],
    coverImage: null,
    coverDataUrl: null,
    latestVersion: "v5.0.0",
    releaseArtifactCount: 2,
    artifacts: [],
    hasCompanionCli: true,
    companionCliCommand: "zhtb",
    companionCliMaturity: 90,
    pairedSkillName: "tb-cli",
    skillCount: 1,
    githubUrl: "https://github.com/example/tb-workbench",
    deliveryDirPath: "E:\\code\\tb-workbench\\release",
    projectPath: "E:\\code\\tb-workbench",
    installCommand: null,
    runCommand: "zhtb --help",
    maturityScore: 92,
    maturityGrade: "S",
    maturityFactors: [],
    totalCommits: 120,
    lifetimeDoneChanges: 34,
    lifetimeProgress: 18,
    periodCommits: 8,
    periodCompletedChanges: 3,
    periodProgress: 2,
    isNewInPeriod: false,
    hasReleaseInPeriod: true,
    hasIterationInPeriod: true,
    lastShippedTs: 1_760_000_000,
    firstSeenTs: 1_700_000_000,
    tagCount: 5,
    ...overrides,
  };
}

function makeSnapshot(items: ShowcaseItem[]): ShowcaseSnapshot {
  return {
    startDate: "2026-12-15",
    endDate: "2026-12-22",
    isAllTime: false,
    generatedAt: "2026-12-22T06:00:00Z",
    elapsedMs: 12,
    summary: {
      totalIncluded: items.filter((i) => i.isIncluded).length,
      flagshipCount: items.filter((i) => i.isIncluded && i.isFlagship).length,
      newInPeriodCount: items.filter((i) => i.isIncluded && i.isNewInPeriod).length,
      upgradedInPeriodCount: items.filter(
        (i) => i.isIncluded && !i.isNewInPeriod && (i.hasReleaseInPeriod || i.hasIterationInPeriod)
      ).length,
      excludedCount: items.filter((i) => i.inclusion === "exclude").length,
      candidateCount: items.filter((i) => !i.isIncluded && i.inclusion !== "exclude").length,
      withArtifactCount: items.filter((i) => i.isIncluded && i.releaseArtifactCount > 0).length,
      withCliCount: items.filter((i) => i.isIncluded && i.hasCompanionCli).length,
      withSkillCount: items.filter((i) => i.isIncluded && i.skillCount > 0).length,
      totalMilestones: 1,
      byCategory: {},
      byKind: {},
    },
    items,
    shipLog: [
      {
        id: "tag:p1:v5.0.0",
        itemKey: "project:p1",
        itemTitle: "中汇试算 TB 工作台",
        itemKind: "project",
        category: "desktop",
        groupName: "审计效率",
        date: "2026-12-20",
        ts: 1_760_000_000,
        eventKind: "tag",
        version: "v5.0.0",
        title: "发布 v5.0.0",
        detail: null,
        isInPeriod: true,
        milestoneId: null,
      },
    ],
    skillCandidates: [],
  };
}

describe("showcaseUtils", () => {
  it("auto-selects top 3 flagships when none pinned, otherwise honors pinned only", () => {
    const items = [
      makeItem({ itemKey: "project:a", title: "A", maturityScore: 70 }),
      makeItem({ itemKey: "project:b", title: "B", maturityScore: 95 }),
      makeItem({ itemKey: "project:c", title: "C", maturityScore: 85 }),
      makeItem({ itemKey: "project:d", title: "D", maturityScore: 80 }),
    ];
    const auto = selectFlagshipItems(items);
    expect(auto.isAutoSelected).toBe(true);
    expect(auto.items.map((i) => i.title)).toEqual(["B", "C", "D"]);

    items[0].isFlagship = true;
    const pinned = selectFlagshipItems(items);
    expect(pinned.isAutoSelected).toBe(false);
    expect(pinned.items.map((i) => i.title)).toEqual(["A"]);
  });

  it("filters by category, periodOnly, nonWork, and groups cleanly", () => {
    const items = [
      makeItem({ itemKey: "project:p1", title: "工作工具", category: "desktop", isNonWorkGroup: false }),
      makeItem({
        itemKey: "project:p2",
        title: "游戏玩具",
        groupName: "游戏副业",
        category: "web",
        isNonWorkGroup: true,
        hasReleaseInPeriod: false,
        hasIterationInPeriod: false,
      }),
    ];
    const workOnly = filterAndSortShowcaseItems(items, {
      category: "all",
      group: "all",
      periodOnly: false,
      excludeNonWork: true,
      search: "",
      sortBy: "maturity",
    });
    expect(workOnly).toHaveLength(1);
    expect(workOnly[0].title).toBe("工作工具");

    const byCat = groupShowcaseItems(items, "category");
    expect(byCat).toHaveLength(2);
  });

  it("sanitizes local paths and respects work vs portfolio presets in Markdown & HTML exports", () => {
    const snap = makeSnapshot([
      makeItem(),
      makeItem({
        itemKey: "project:game",
        title: "像素小游戏",
        groupName: "个人实验",
        isNonWorkGroup: true,
        projectPath: "E:\\secret\\game",
      }),
      makeItem({
        itemKey: "project:hidden",
        title: "已屏蔽草稿",
        inclusion: "exclude",
        isIncluded: false,
      }),
    ]);

    const workMd = formatShowcaseMarkdown(snap, {
      preset: "work",
      periodOnly: false,
      includeGithub: false,
      includeShipLog: true,
      includeCovers: false,
    });
    expect(workMd).toContain("中汇试算 TB 工作台");
    expect(workMd).not.toContain("像素小游戏");
    expect(workMd).not.toContain("已屏蔽草稿");
    expect(workMd).not.toContain("E:\\code\\tb-workbench");
    expect(workMd).not.toContain("https://github.com/example/tb-workbench");

    const portfolioHtml = formatShowcaseHtml(snap, {
      preset: "portfolio",
      periodOnly: false,
      includeGithub: true,
      includeShipLog: true,
      includeCovers: false,
    });
    expect(portfolioHtml).toContain("<!DOCTYPE html>");
    expect(portfolioHtml).toContain("中汇试算 TB 工作台");
    expect(portfolioHtml).toContain("像素小游戏");
    expect(portfolioHtml).not.toContain("已屏蔽草稿");
    expect(portfolioHtml).not.toContain("E:\\secret\\game");
    expect(portfolioHtml).toContain("https://github.com/example/tb-workbench");

    const briefing = formatShowcaseBriefingSection(snap, true);
    expect(briefing).toContain("本期交付成果清单");
    expect(briefing).toContain("中汇试算 TB 工作台");
    expect(briefing).not.toContain("像素小游戏");
  });

  it("applies 0ms optimistic patches accurately for exclude, undo, flagship, and skill opt-in", () => {
    const snap = makeSnapshot([makeItem({ isFlagship: true })]);
    snap.skillCandidates = [
      {
        skillName: "my-custom-skill",
        skillPath: "C:\\skills\\my-custom-skill",
        summary: "自研审计底稿自动化 Skill",
        customTags: ["自研"],
        isLocalOnly: true,
        alreadyIncluded: false,
        pairedWithProject: false,
        engineCount: 2,
      },
    ];

    // 1. Instant exclude clears flagship & updates summary
    const excluded = applyOptimisticShowcasePatch(snap, {
      itemKey: "project:p1",
      inclusion: "exclude",
    });
    expect(excluded.items[0].isIncluded).toBe(false);
    expect(excluded.items[0].isFlagship).toBe(false);
    expect(excluded.summary.totalIncluded).toBe(0);
    expect(excluded.summary.excludedCount).toBe(1);

    // 2. Undo restores auto-qualified inclusion & flagship
    const restored = applyOptimisticShowcasePatch(excluded, {
      itemKey: "project:p1",
      inclusion: "auto",
      isFlagship: true,
    });
    expect(restored.items[0].isIncluded).toBe(true);
    expect(restored.items[0].isFlagship).toBe(true);
    expect(restored.summary.totalIncluded).toBe(1);

    // 3. Opt-in standalone skill synthesizes ShowcaseItem & flips candidate immediately
    const withSkill = applyOptimisticShowcasePatch(restored, {
      itemKey: "skill:my-custom-skill",
      itemKind: "skill",
      inclusion: "include",
    });
    expect(withSkill.skillCandidates[0].alreadyIncluded).toBe(true);
    expect(withSkill.summary.totalIncluded).toBe(2);
    expect(withSkill.items.some((i) => i.itemKey === "skill:my-custom-skill")).toBe(true);
  });

  it("computes all-time showcase metrics and keeps exports non-empty when isAllTime is true", () => {
    const items = [
      makeItem({
        itemKey: "project:released",
        title: "已发版工具",
        isNewInPeriod: false,
        hasReleaseInPeriod: false,
        hasIterationInPeriod: false,
        latestVersion: "v2.1.0",
        releaseArtifactCount: 1,
        tagCount: 3,
        totalCommits: 40,
        lifetimeDoneChanges: 10,
      }),
      makeItem({
        itemKey: "project:iterated",
        title: "迭代中脚本",
        isNewInPeriod: false,
        hasReleaseInPeriod: false,
        hasIterationInPeriod: false,
        latestVersion: null,
        releaseArtifactCount: 0,
        tagCount: 0,
        totalCommits: 12,
        lifetimeDoneChanges: 2,
      }),
      makeItem({
        itemKey: "project:excluded",
        title: "已移出项",
        inclusion: "exclude",
        isIncluded: false,
        totalCommits: 99,
        lifetimeDoneChanges: 50,
      }),
    ];

    const metrics = computeAllTimeShowcaseMetrics(items);
    expect(metrics).toEqual({
      activeCount: 2,
      releasedCount: 1,
      totalCommits: 52,
      totalDoneChanges: 12,
    });

    const allTimeSnap: ShowcaseSnapshot = {
      ...makeSnapshot(items),
      startDate: "all",
      isAllTime: true,
    };

    const exported = selectExportShowcaseItems(allTimeSnap, {
      preset: "portfolio",
      periodOnly: true,
    });
    expect(exported).toHaveLength(2);

    const briefing = formatShowcaseBriefingSection(allTimeSnap, false);
    expect(briefing).toContain("核心交付成果概览（Top 2）");
  });
});
