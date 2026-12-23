import { describe, expect, it } from "vitest";
import {
  relayArchiveKey,
  buildCrossEngineRelayPrompt,
  buildResumeContextSnapshot,
} from "./contextRelay";
import type { ChangeItem, ProgressEntry, ProjectView } from "../types";

describe("接力后归档原会话", () => {
  it("四个引擎分别选择正确的会话标识，Claude 优先使用任务 ID", () => {
    const source = { sourceSessionId: "session", sourceJobId: "job", sourceT3ThreadId: "thread" };
    for (const engine of ["t3", "claude", "agy", "codex"] as const) {
      expect(relayArchiveKey({ ...source, sourceEngine: engine })).toEqual({
        engine, id: engine === "t3" ? "thread" : engine === "claude" ? "job" : "session",
      });
      expect(relayArchiveKey({ ...source, sourceEngine: engine, isSourceRunning: true })).toBeNull();
    }
    expect(relayArchiveKey({ sourceEngine: "claude", sourceSessionId: "s" })?.id).toBe("s");
    expect(relayArchiveKey({ sourceEngine: "t3", sourceSessionId: "s" })).toBeNull();
    expect(relayArchiveKey({ sourceEngine: "agy", sourceSessionId: " " })).toBeNull();
  });
});

const mockProject = {
  id: "p-1",
  path: "E:\\code\\ai-pm",
  folderName: "ai-pm",
  displayName: "AI 项目管理器",
  currentFocus: "精简架构并打通跨引擎接力",
  health: {
    git: {
      initialized: true,
      state: "dirty",
      branch: "master",
      dirtyCount: 3,
      hasRemote: true,
      lastCommitTs: 1_700_000_000,
      lastCommitSubject: "feat: add mission blade",
    },
  },
  delivery: { aheadCount: 1 },
  claudeActivity: {
    lastActiveTs: 1_700_000_100,
    lastPromptPreview: "finish radar heartbeat",
    sessionCount: 4,
    memoryCount: 2,
  },
  nextChange: null,
} as unknown as ProjectView;

const mockProgress: ProgressEntry[] = [
  {
    id: "pr-1",
    projectId: "p-1",
    content: "已移除飞书机器人并精简 CLI 工具箱",
    createdAt: "2026-12-17T08:00:00Z",
    updatedAt: "2026-12-17T08:00:00Z",
  },
];

const mockChanges: ChangeItem[] = [
  {
    id: "c-1",
    projectId: "p-1",
    title: "实现跨引擎一键接力弹窗",
    description: "",
    kind: "feature",
    priority: "high",
    status: "in_progress",
    tags: [],
    createdAt: "2026-12-17T07:00:00Z",
    updatedAt: "2026-12-17T07:00:00Z",
    completedAt: null,
  },
];

describe("contextRelay", () => {
  it("builds a crisp 3-line resume snapshot preferring progress and in_progress todo", () => {
    const snap = buildResumeContextSnapshot({
      project: mockProject,
      progressEntries: mockProgress,
      openChanges: mockChanges,
    });
    expect(snap.lastStopped).toContain("已移除飞书机器人");
    expect(snap.lastStoppedSource).toBe("progress");
    expect(snap.workspaceState).toContain("master");
    expect(snap.workspaceState).toContain("3 处未提交改动");
    expect(snap.workspaceState).toContain("↑1 待推送");
    expect(snap.nextAction).toBe("实现跨引擎一键接力弹窗");
  });

  it("builds structured cross-engine handoff prompt with dirty files and summary", () => {
    const prompt = buildCrossEngineRelayPrompt({
      project: mockProject,
      sourceEngine: "claude",
      targetEngine: "codex",
      sourceSessionTitle: "架构瘦身",
      sourceSummary: "已完成 remote_bot 移除，下一步处理 Relay 弹窗。",
      dirtyFiles: [{ status: "M", path: "src/App.tsx" }],
      openChanges: mockChanges,
      extraNote: "请重点补齐单测",
    });
    expect(prompt).toContain("Claude Code → Codex");
    expect(prompt).toContain("已完成 remote_bot 移除");
    expect(prompt).toContain("`src/App.tsx`");
    expect(prompt).toContain("实现跨引擎一键接力弹窗");
    expect(prompt).toContain("请重点补齐单测");
  });
});
