import { describe, expect, it } from "vitest";
import { buildUnifiedRadarSessions } from "./unifiedRadar";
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
});
