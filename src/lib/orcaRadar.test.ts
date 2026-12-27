import { describe, expect, it } from "vitest";
import {
  buildUnifiedRadarSessions,
  computeCrossEngineAlertSummary,
  isHostedByOrca,
  mapOrcaStatus,
} from "./unifiedRadar";
import type {
  AgentStealthOverview,
  OrcaOverview,
  ProjectView,
} from "../types";

const sampleProject = {
  id: "p-1",
  path: "E:\\code\\AI项目管理器",
  folderName: "AI项目管理器",
  displayName: "AI项目管理器",
} as unknown as ProjectView;

describe("Orca radar status mapping and two-tier deduplication", () => {
  it("maps Orca official states into RadarSessionStatus", () => {
    expect(mapOrcaStatus({ state: "working", outcome: null, unread: false, isArchived: false })).toBe("running");
    expect(mapOrcaStatus({ state: "blocked", outcome: null, unread: false, isArchived: false })).toBe("blocked");
    expect(mapOrcaStatus({ state: "waiting", outcome: null, unread: false, isArchived: false })).toBe("blocked");
    expect(mapOrcaStatus({ state: "done", outcome: "success", unread: true, isArchived: false })).toBe("live");
    expect(mapOrcaStatus({ state: "done", outcome: "error", unread: false, isArchived: false })).toBe("live");
    expect(mapOrcaStatus({ state: "done", outcome: "success", unread: false, isArchived: false })).toBe("idle");
    expect(mapOrcaStatus({ state: "working", outcome: null, unread: true, isArchived: true })).toBe("archived");
  });

  it("deduplicates L1 linked worktrees strongly and L2 main worktrees conservatively", () => {
    const linked = ["C:\\Users\\baozi\\orca\\workspaces\\AI项目管理器\\orca"];
    const fps = [
      {
        orcaSessionId: "orca-main-1",
        normalizedCwd: "e:\\code\\ai项目管理器",
        subAgent: "claude",
        title: "修复 Orca 适配测试",
        prompt: "修复 Orca 适配测试",
        updatedTs: 1_700_000_100,
      },
    ];

    // L1 hit: linked worktree exact & subdirectory
    expect(
      isHostedByOrca({
        nativeEngine: "claude",
        cwd: "C:/Users/baozi/orca/workspaces/AI项目管理器/orca/src",
        title: "unrelated",
        updatedTs: 1_600_000_000,
        linkedWorktreePaths: linked,
        mainWorktreeFingerprints: fps,
      })
    ).toBe(true);

    // L2 hit: same main cwd + same subAgent + within 120s + matching title
    expect(
      isHostedByOrca({
        nativeEngine: "claude",
        cwd: "E:\\code\\AI项目管理器",
        title: "修复 Orca 适配测试",
        updatedTs: 1_700_000_150,
        linkedWorktreePaths: linked,
        mainWorktreeFingerprints: fps,
      })
    ).toBe(true);

    // L2 miss: different title in main worktree (must NOT swallow standalone terminal session!)
    expect(
      isHostedByOrca({
        nativeEngine: "claude",
        cwd: "E:\\code\\AI项目管理器",
        title: "独立终端的另一个需求",
        updatedTs: 1_700_000_110,
        linkedWorktreePaths: linked,
        mainWorktreeFingerprints: fps,
      })
    ).toBe(false);

    // L2 miss: outside 120s window
    expect(
      isHostedByOrca({
        nativeEngine: "claude",
        cwd: "E:\\code\\AI项目管理器",
        title: "修复 Orca 适配测试",
        updatedTs: 1_700_000_400,
        linkedWorktreePaths: linked,
        mainWorktreeFingerprints: fps,
      })
    ).toBe(false);
  });

  it("merges Orca sessions into UnifiedRadar and suppresses L1 duplicate Claude session", () => {
    const stealth = {
      visibleAgents: [
        {
          id: "cc-1",
          sessionId: "cc-1",
          cwd: "C:\\Users\\baozi\\orca\\workspaces\\AI项目管理器\\orca",
          name: "被 Orca 托管的 Claude",
          state: "working",
          isLive: true,
          isPinned: false,
          updatedAt: "2026-12-27T01:00:00Z",
        },
        {
          id: "cc-2",
          sessionId: "cc-2",
          cwd: "E:\\code\\AI项目管理器",
          name: "独立终端 Claude",
          state: "idle",
          isLive: false,
          isPinned: false,
          updatedAt: "2026-12-27T01:00:00Z",
        },
      ],
      hiddenAgents: [],
      agySessions: [],
      unreadCount: 0,
    } as unknown as AgentStealthOverview;

    const orcaOverview: OrcaOverview = {
      cliAvailable: true,
      resolvedCliPath: "C:\\orca.exe",
      online: true,
      fromCache: false,
      staleSinceTs: null,
      error: null,
      repos: [],
      worktrees: [],
      sessions: [
        {
          orcaSessionId: "orca-1",
          kind: "chat",
          subAgent: "antigravity",
          state: "waiting",
          outcome: null,
          unread: true,
          isPinned: false,
          isArchived: false,
          isWorktreeArchived: false,
          isLocalArchived: false,
          title: "开发适配orca",
          prompt: "适配orca",
          lastAssistantMessage: "请确认方案",
          worktreeId: "wt-1",
          worktreePath: "C:\\Users\\baozi\\orca\\workspaces\\AI项目管理器\\orca",
          worktreeName: "Feat orca",
          workspaceKind: "git",
          isMainWorktree: false,
          repoId: "repo-1",
          repoName: "AI项目管理器",
          repoPath: "E:\\code\\AI项目管理器",
          branch: "baozifei123/feat-orca-integration",
          paneKey: null,
          terminalHandle: null,
          hostId: "local",
          updatedTs: 1_798_330_667,
          lastSeenTs: 1_798_330_667,
          projectId: "p-1",
          projectName: "AI项目管理器",
          projectPath: "E:\\code\\AI项目管理器",
          cachedExcerpt: null,
        },
      ],
      linkedWorktreePaths: ["c:\\users\\baozi\\orca\\workspaces\\ai项目管理器\\orca"],
      mainWorktreeFingerprints: [],
    };

    const res = buildUnifiedRadarSessions({
      projects: [sampleProject],
      stealthOverview: stealth,
      t3Overview: null,
      codexSessions: null,
      orcaOverview,
      enabledEngines: ["claude", "orca"],
    });

    // cc-1 suppressed by L1 dedup; cc-2 + orca-1 kept
    expect(res.sessions.map((s) => s.id)).toEqual(["orca:orca-1", "claude:cc-2"]);
    expect(res.stats.orca.blocked).toBe(1);
    expect(res.stats.claude.total).toBe(1);

    const alerts = computeCrossEngineAlertSummary({
      stealthOverview: null,
      t3Overview: null,
      orcaOverview,
      enabledEngines: ["orca"],
    });
    expect(alerts.orcaBlockedCount).toBe(1);
    expect(alerts.blockedCount).toBe(1);
  });
});
