import { describe, expect, it } from "vitest";
import type { PeriodReport } from "../types";
import {
  buildRetroTrackBreakdown,
  formatRetroMarkdown,
  isNoisyBriefingCommit,
} from "./retroMarkdown";

function sampleReport(): PeriodReport {
  return {
    days: 2,
    sinceDate: "2026-12-17",
    untilDate: "2026-12-18",
    activeProjectCount: 3,
    totalCompletedChanges: 1,
    totalProgressEntries: 1,
    totalCommits: 5,
    totalLinesAdded: 420,
    totalLinesDeleted: 80,
    totalFilesChanged: 9,
    totalNewChanges: 2,
    totalTokens: 5_000_000,
    totalBilledTokens: 800_000,
    totalTokenMessages: 40,
    totalCodexTokens: 12_000_000,
    totalSessions: 9,
    sessionOnlyProjectCount: 1,
    tokenCacheHitRate: 0.84,
    newProjects: [
      {
        projectId: "p-new",
        projectName: "审计新插件",
        groupName: "审计工具研发",
        stage: "active",
        reason: "新建/新纳管",
        commitCount: 2,
        linesAdded: 220,
        totalSessions: 3,
      },
    ],
    archivedInPeriod: ["旧工具"],
    dailyActivity: [
      {
        date: "2026-12-17",
        commitCount: 2,
        linesAdded: 200,
        linesDeleted: 30,
        sessionCount: 4,
        tokens: 8_000_000,
        activeProjects: ["审计新插件", "将在外"],
      },
      {
        date: "2026-12-18",
        commitCount: 3,
        linesAdded: 220,
        linesDeleted: 50,
        sessionCount: 5,
        tokens: 9_000_000,
        activeProjects: ["审计新插件", "ZJ铸金股份"],
      },
    ],
    projects: [
      {
        projectId: "p-new",
        projectName: "审计新插件",
        groupName: "审计工具研发",
        stage: "active",
        completedChanges: ["完成导出校验"],
        progressEntries: ["跑通首版原型"],
        commitCount: 2,
        commitSubjects: ["abc1234 feat: initial exporter", "def5678 chore: bump version"],
        linesAdded: 220,
        linesDeleted: 30,
        filesChanged: 5,
        newChangesCount: 2,
        tokenTotal: 2_000_000,
        tokenBilled: 300_000,
        tokenMessages: 15,
        codexTokens: 0,
        claudeSessions: 2,
        codexSessions: 0,
        t3Sessions: 1,
        agySessions: 0,
        totalSessions: 3,
        sessionTurns: 25,
        isNewProject: true,
        newProjectReason: "新建/新纳管",
        isArchivedInPeriod: false,
        sessionOnly: false,
        workloadScore: 42,
      },
      {
        projectId: "p-game",
        projectName: "将在外",
        groupName: "游戏副业",
        stage: "active",
        completedChanges: [],
        progressEntries: [],
        commitCount: 3,
        commitSubjects: ["111aaaa feat: battle ui"],
        linesAdded: 200,
        linesDeleted: 50,
        filesChanged: 4,
        newChangesCount: 0,
        tokenTotal: 3_000_000,
        codexTokens: 10_000_000,
        totalSessions: 4,
        sessionOnly: false,
        workloadScore: 36,
      },
      {
        projectId: "p-client",
        projectName: "ZJ铸金股份",
        groupName: "审计客户",
        stage: "active",
        completedChanges: [],
        progressEntries: [],
        commitCount: 0,
        commitSubjects: [],
        linesAdded: 0,
        linesDeleted: 0,
        filesChanged: 0,
        newChangesCount: 0,
        tokenTotal: 0,
        codexTokens: 2_000_000,
        totalSessions: 2,
        sessionOnly: true,
        workloadScore: 4,
      },
    ],
    markdown: "# AI 项目工作量复盘",
  };
}

describe("retroMarkdown", () => {
  it("filters noisy commits and non-work groups in briefing mode", () => {
    expect(isNoisyBriefingCommit("abc1234 chore: bump version")).toBe(true);
    expect(isNoisyBriefingCommit("abc1234 feat: real feature")).toBe(false);

    const md = formatRetroMarkdown(sampleReport(), "briefing", {
      excludeNonWork: true,
    });
    expect(md).toContain("# 阶段工作汇报");
    expect(md).toContain("审计新插件");
    expect(md).not.toContain("将在外");
    expect(md).not.toContain("chore: bump version");
    expect(md).toContain("feat: initial exporter");
  });

  it("summarizes context switching and session-only tails in audit mode", () => {
    const rep = sampleReport();
    const tracks = buildRetroTrackBreakdown(rep.projects);
    expect(tracks[0].groupLabel).toBe("审计工具研发");

    const audit = formatRetroMarkdown(rep, "audit");
    expect(audit).toContain("上下文切换密度");
    expect(audit).toContain("仅对话/未提交在途项目（1 个）");
    expect(audit).toContain("ZJ铸金股份");
  });
});
