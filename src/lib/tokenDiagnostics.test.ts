import { describe, expect, it } from "vitest";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  formatDiagnosticsMarkdown,
  generateTokenDiagnostics,
} from "./tokenDiagnostics";
import type { PeriodReport, ProjectView, TokenSessionRank } from "../types";

const projA = {
  id: "p-a",
  path: "E:\\code\\alpha",
  folderName: "alpha",
  displayName: "Alpha",
  health: {
    aiInit: { initialized: true, stale: true },
    codegraph: { exists: false, state: "missing" },
  },
} as unknown as ProjectView;

describe("tokenDiagnostics", () => {
  it("flags low cache hit rate, high-burn low-output ROI, and missing codegraph", () => {
    const claudeSessions: TokenSessionRank[] = [
      {
        sessionId: "s-1",
        jsonlPath: "E:\\logs\\s-1.jsonl",
        title: "Huge refactor loop",
        projectId: "p-a",
        projectName: "Alpha",
        projectPath: "E:\\code\\alpha",
        inputTokens: 4_000_000,
        outputTokens: 500_000,
        cacheCreationTokens: 3_000_000,
        cacheReadTokens: 2_000_000,
        totalTokens: 9_500_000,
        billedTokens: 7_500_000,
        cacheHitRate: 2 / 9,
        messages: 72,
        lastActiveTs: 1_700_000_000,
      },
    ];

    const report = {
      days: 7,
      sinceDate: "2026-12-10",
      untilDate: "2026-12-16",
      activeProjectCount: 1,
      totalCompletedChanges: 0,
      totalProgressEntries: 1,
      totalCommits: 0,
      projects: [
        {
          projectId: "p-a",
          projectName: "Alpha",
          completedChanges: [],
          progressEntries: ["exploring"],
          commitCount: 0,
          commitSubjects: [],
          tokenTotal: 9_500_000,
          tokenBilled: 7_500_000,
          tokenMessages: 72,
        },
      ],
      markdown: "",
    } as PeriodReport;

    const cross = buildCrossEngineTopSessions({
      claudeSessions,
      codexSessions: [],
      t3Overview: null,
      projects: [projA],
      days: 7,
    });
    const roi = buildProjectRoiRows(report, claudeSessions);
    expect(roi[0].verdict).toBe("high_burn_low_output");

    const advices = generateTokenDiagnostics({
      report,
      claudeSessions,
      crossSessions: cross,
      roiRows: roi,
      projects: [projA],
    });

    const ids = advices.map((a) => a.id);
    expect(ids).toContain("low-cache-hit");
    expect(ids).toContain("claude-bloated-session");
    expect(ids).toContain("high-burn-low-roi");
    expect(ids).toContain("hygiene-p-a");

    const md = formatDiagnosticsMarkdown({
      days: 7,
      advices,
      topSessions: cross,
      roiRows: roi,
    });
    expect(md).toContain("Token 效能诊断与省流建议");
    expect(md).toContain("Huge refactor loop");
    expect(md).toContain("高烧低收敛");
  });

  it("filters codex and T3 sessions within explicit startDate/endDate range and supports all-time", () => {
    const tsIn = Math.floor(new Date(2026, 11, 5, 12, 0, 0).getTime() / 1000);
    const tsOut = Math.floor(new Date(2026, 11, 12, 12, 0, 0).getTime() / 1000);
    const codexSessions = [
      {
        id: "cx-in",
        name: "In range codex",
        cwd: "E:\\code\\alpha",
        tokensUsed: 120_000,
        updatedTs: tsIn,
      },
      {
        id: "cx-out",
        name: "Out of range codex",
        cwd: "E:\\code\\alpha",
        tokensUsed: 500_000,
        updatedTs: tsOut,
      },
    ] as unknown as import("../types").CodexSessionEntry[];

    const ranged = buildCrossEngineTopSessions({
      claudeSessions: [],
      codexSessions,
      t3Overview: null,
      projects: [projA],
      startDate: "2026-12-01",
      endDate: "2026-12-07",
    });
    expect(ranged.map((r) => r.sessionId)).toEqual(["cx-in"]);

    const allTime = buildCrossEngineTopSessions({
      claudeSessions: [],
      codexSessions,
      t3Overview: null,
      projects: [projA],
      startDate: "all",
      endDate: "2026-12-16",
    });
    expect(allTime.map((r) => r.sessionId)).toEqual(["cx-out", "cx-in"]);
  });
});
