import { describe, expect, it } from "vitest";
import type { AgentSessionEntry, AgentStealthOverview, HiddenAgentEntry } from "../types";
import { cwdMatchesProject, getProjectStealthStats, normalizeWinPathKey } from "./stealthUtils";

const parent = "E:\\桌面\\AI测试区";
const child = `${parent}\\软件逆向\\小审同学`;

function visible(overrides: Partial<AgentSessionEntry> = {}): AgentSessionEntry {
  return {
    id: "agent-1",
    sessionId: null,
    name: null,
    cwd: child,
    state: "done",
    tempo: null,
    detail: null,
    updatedAt: null,
    createdAt: null,
    isLive: false,
    livePids: [],
    isPinned: false,
    isProtectedSession: false,
    isProtectedByProject: false,
    isProtected: false,
    ...overrides,
  };
}

function hidden(): HiddenAgentEntry {
  return {
    id: "hidden-1",
    sessionId: null,
    name: null,
    cwd: child,
    detail: null,
    originalState: "done",
    wasPinned: false,
    wasLive: false,
    hiddenAt: "2026-11-28T00:00:00Z",
    hiddenByGlobalToggle: false,
    isProtected: false,
    vaultFolderExists: true,
  };
}

function overview(): AgentStealthOverview {
  return {
    stealthActive: false,
    pinOnRestore: true,
    vaultDir: "",
    manifestPath: "",
    protectedSessionIds: [],
    protectedProjectPaths: [],
    visibleAgents: [visible(), visible({ id: "agent-2", state: "working", isLive: true })],
    hiddenAgents: [hidden()],
    liveCount: 1,
    workingLiveCount: 1,
    hiddenCount: 1,
  };
}

describe("Agent View project paths", () => {
  it("normalizes case, separators, and trailing directory separators", () => {
    expect(normalizeWinPathKey(" E:/桌面/AI测试区/ ")).toBe("e:\\桌面\\ai测试区");
    expect(normalizeWinPathKey("E:")).toBe("e:\\");
    expect(cwdMatchesProject(child, "e:/桌面/ai测试区/")).toBe(true);
  });

  it("uses directory boundaries instead of plain string prefixes", () => {
    expect(cwdMatchesProject("E:\\桌面\\AI测试区-other\\项目", parent)).toBe(false);
    expect(cwdMatchesProject(null, parent)).toBe(false);
    expect(cwdMatchesProject(child, "")).toBe(false);
  });

  it("reports both visible and hidden child sessions for the parent", () => {
    const stats = getProjectStealthStats(overview(), parent);
    expect(stats.visible).toHaveLength(2);
    expect(stats.hidden).toHaveLength(1);
    expect(stats.liveCount).toBe(1);
    expect(stats.workingLiveCount).toBe(1);
    expect(stats.presenceKind).toBe("hidden");
  });

  it("reports no agent presence when overview is unavailable", () => {
    expect(getProjectStealthStats(null, child).presenceKind).toBe("none");
  });
});
