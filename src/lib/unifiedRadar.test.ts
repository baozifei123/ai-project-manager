import { describe, expect, it } from "vitest";
import {
  buildUnifiedRadarSessions,
  computeCrossEngineAlertSummary,
  matchProjectAlertStatus,
} from "./unifiedRadar";
import type {
  AgentStealthOverview,
  CodexSessionEntry,
  ProjectView,
  T3Overview,
} from "../types";

const mockProject = {
  id: "proj-1",
  path: "E:\\code\\demo-app",
  folderName: "demo-app",
  displayName: "Demo App",
} as ProjectView;

describe("buildUnifiedRadarSessions", () => {
  it("keeps a running parent outside the recent window and hides its child", () => {
    const t3Overview = {
      threads: [
        { threadId: "child", isSubagent: true, isRunning: true, latestRunStatus: "running" },
        ...Array.from({ length: 51 }, (_, i) => ({
          threadId: String(i), latestRunStatus: "completed", idleDays: 3,
        })),
        { threadId: "parent", isRunning: true, activeSubagentCount: 1, latestRunStatus: "completed" },
      ],
    } as unknown as T3Overview;
    const result = buildUnifiedRadarSessions({
      projects: [], stealthOverview: null, t3Overview, codexSessions: [], enabledEngines: ["t3"],
    });
    expect(result.stats.t3.running).toBe(1);
    expect(result.sessions[0].t3ThreadId).toBe("parent");
    expect(result.sessions.some((s) => s.t3ThreadId === "child")).toBe(false);
  });

  it("merges enabled engines, matches projects, and sorts blocked/running first", () => {
    const stealth = {
      visibleAgents: [
        {
          id: "job-1",
          sessionId: "sess-1",
          name: "Claude Blocked",
          cwd: "E:\\code\\demo-app",
          state: "blocked",
          detail: "waiting for confirmation",
          updatedAt: "2026-12-16T10:00:00Z",
          createdAt: "2026-12-16T09:00:00Z",
          isLive: true,
          livePids: [1234],
          isPinned: false,
          isProtectedSession: false,
          isProtectedByProject: false,
          isProtected: false,
        },
      ],
      hiddenAgents: [],
      agySessions: [],
    } as unknown as AgentStealthOverview;

    const t3 = {
      threads: [
        {
          threadId: "thr-1",
          projectId: "tp-1",
          projectTitle: "Demo App",
          workspaceRoot: "E:/code/demo-app",
          title: "T3 Running Thread",
          provider: "anthropic",
          model: "claude",
          runtimeMode: "full-access",
          interactionMode: "default",
          latestRunStatus: "running",
          isRunning: true,
          isPinned: false,
          isArchived: false,
          isSettled: false,
          isSnoozed: false,
          isSubagent: false,
          branch: "main",
          worktreePath: null,
          itemCount: 8,
          idleDays: 0,
          createdAt: "2026-12-16T09:30:00Z",
          updatedAt: "2026-12-16T10:05:00Z",
          linkedPrUrl: null,
          contextUsedTokens: 265_000,
          contextMaxTokens: 1_000_000,
        },
      ],
    } as unknown as T3Overview;

    const codex: CodexSessionEntry[] = [
      {
        id: "cdx-1",
        name: "Codex Idle",
        preview: "done",
        cwd: "E:\\code\\other",
        model: "gpt-5",
        gitBranch: "main",
        archived: false,
        isPinned: false,
        tokensUsed: 1000,
        updatedAt: "2026-12-10T10:00:00Z",
        updatedTs: 1000,
        rolloutPath: null,
      },
    ];

    const res = buildUnifiedRadarSessions({
      projects: [mockProject],
      stealthOverview: stealth,
      t3Overview: t3,
      codexSessions: codex,
      enabledEngines: ["claude", "t3", "codex"],
      nowSec: Math.floor(Date.parse("2026-12-16T10:10:00Z") / 1000),
    });

    expect(res.sessions.map((s) => s.status)).toEqual([
      "blocked",
      "running",
      "idle",
    ]);
    expect(res.sessions[0].projectId).toBe("proj-1");
    expect(res.sessions[1].projectId).toBe("proj-1");
    expect(res.sessions[1].t3Provider).toBe("anthropic");
    expect(res.sessions[1].contextUsedTokens).toBe(265_000);
    expect(res.sessions[1].contextMaxTokens).toBe(1_000_000);
    expect(res.sessions[1].idleDays).toBe(0);
    expect(res.sessions[1].isSettled).toBe(false);
    expect(res.stats.claude.blocked).toBe(1);
    expect(res.stats.t3.running).toBe(1);
    expect(res.stats.codex.total).toBe(1);
  });

  it("computes cross-engine alert summary including T3 redline and matches project paths", () => {
    const stealth = {
      unreadCount: 1,
      visibleAgents: [
        {
          id: "j-1",
          cwd: "E:\\code\\demo-app",
          state: "blocked",
          isUnread: true,
        },
      ],
      hiddenAgents: [],
      agySessions: [
        {
          id: "agy-1",
          cwd: "E:\\code\\other-app",
          state: "working",
        },
      ],
    } as unknown as AgentStealthOverview;

    const t3 = {
      threads: [
        {
          threadId: "t-1",
          workspaceRoot: "E:/code/demo-app/subpkg",
          provider: "anthropic",
          latestRunStatus: "running",
          isRunning: true,
          isArchived: false,
          isSettled: false,
          idleDays: 0,
          contextUsedTokens: 450_000,
          activeSubagentCount: 1,
        },
        {
          threadId: "child",
          isSubagent: true,
          latestRunStatus: "running",
          isRunning: true,
        },
      ],
    } as unknown as T3Overview;

    const summary = computeCrossEngineAlertSummary({
      stealthOverview: stealth,
      t3Overview: t3,
      enabledEngines: ["claude", "t3", "agy"],
    });

    expect(summary.blockedCount).toBe(1);
    expect(summary.runningCount).toBe(2);
    expect(summary.redlineCount).toBe(1);
    expect(matchProjectAlertStatus("E:\\code\\demo-app", summary)).toBe("blocked");
    expect(matchProjectAlertStatus("E:\\code\\other-app", summary)).toBe("running");
    expect(matchProjectAlertStatus("E:\\code\\idle-app", summary)).toBeNull();
  });

  it("treats settled T3 threads as archived and skips them in alerts, while matching Windows subdirectories", () => {
    const t3 = {
      threads: [
        {
          threadId: "t-settled-err",
          projectId: "tp-1",
          projectTitle: "Demo App",
          workspaceRoot: "E:/code/demo-app",
          title: "Already Settled Error",
          provider: "anthropic",
          model: "claude",
          latestRunStatus: "failed",
          isRunning: false,
          isPinned: false,
          isArchived: false,
          isSettled: true,
          isSnoozed: false,
          isSubagent: false,
          itemCount: 3,
          idleDays: 2,
          createdAt: "2026-12-16T09:00:00Z",
          updatedAt: "2026-12-16T10:00:00Z",
        },
        {
          threadId: "t-sub-running",
          projectId: "tp-2",
          projectTitle: "Sub",
          workspaceRoot: "E:\\code\\sub-root\\packages\\web",
          title: "Subdir Active",
          provider: "anthropic",
          model: "claude",
          latestRunStatus: "running",
          isRunning: true,
          isPinned: false,
          isArchived: false,
          isSettled: false,
          isSnoozed: false,
          isSubagent: false,
          itemCount: 2,
          idleDays: 0,
          createdAt: "2026-12-16T09:00:00Z",
          updatedAt: "2026-12-16T10:00:00Z",
        },
      ],
    } as unknown as T3Overview;

    const radar = buildUnifiedRadarSessions({
      projects: [mockProject],
      stealthOverview: null,
      t3Overview: t3,
      codexSessions: [],
      enabledEngines: ["t3"],
    });
    const settledRow = radar.sessions.find((s) => s.rawId === "t-settled-err");
    expect(settledRow?.status).toBe("archived");

    const summary = computeCrossEngineAlertSummary({
      stealthOverview: null,
      t3Overview: t3,
      enabledEngines: ["t3"],
    });
    expect(summary.blockedCount).toBe(0);
    expect(summary.runningCount).toBe(1);
    expect(matchProjectAlertStatus("E:\\code\\demo-app", summary)).toBeNull();
    expect(matchProjectAlertStatus("E:\\code\\sub-root", summary)).toBe("running");
  });
});
